#pragma once
#include <stdint.h>
#include <string.h>

// =====================================================================
// ZamboAlert mesh packet format
//
// The project spec targets Protocol Buffers for ~45-byte telemetry
// payloads. Implementing real protobuf on an ESP32 means adding the
// nanopb library and a .proto schema compiled to C, which is a project
// task in its own right. This header is a pragmatic stand-in: a packed
// C struct that is compact (51 bytes, same ballpark as the spec's
// target), deterministic, and easy to decode on the gateway/server
// side. Swapping it for real protobuf later only touches encodePacket()
// / decodePacket() below - nothing else in pod.cpp or gateway.cpp needs
// to change.
// =====================================================================

#define ZA_MAGIC 0xAA

#define ZA_MSG_TELEMETRY 0   // routine "I'm here" report from a pod
#define ZA_MSG_SOS       1   // a victim BLE beacon was just detected

#define ZA_STATUS_UNCLASSIFIED 0
#define ZA_STATUS_SAFE         1
#define ZA_STATUS_INJURED      2
#define ZA_STATUS_TRAPPED      3
#define ZA_STATUS_LOST         4

// SOS button the nearest phone pressed, read from its BLE beacon payload.
#define ZA_DISASTER_UNKNOWN    0
#define ZA_DISASTER_EARTHQUAKE 1
#define ZA_DISASTER_FLOOD      2
#define ZA_DISASTER_LANDSLIDE  3

#pragma pack(push, 1)
struct MeshPacket {
    uint8_t  magic;         // ZA_MAGIC - cheap frame/corruption check
    uint8_t  msgType;       // ZA_MSG_TELEMETRY or ZA_MSG_SOS
    uint32_t nodeId;        // sending pod's short node ID
    uint32_t seq;           // sender's own sequence number
    int32_t  lat_e6;        // latitude  * 1,000,000 (0 if no fix)
    int32_t  lng_e6;        // longitude * 1,000,000 (0 if no fix)
    uint8_t  sats;          // satellites in view
    uint8_t  gpsFix;        // 0/1
    uint8_t  bleVictims;    // victim beacons currently in range
    int8_t   nearestRssi;   // RSSI of the beacon named in victimId (-127 = none)
    char     victimId[8];   // short ID of ONE victim beacon. With several SOS phones in
                             // range, a pod's SOS packets take turns naming each one
                             // (receivers build the list per pod); a routine packet
                             // names the nearest. The account name
                             // from its ZamboAlert payload, else its address or the
                             // part of its advertised name after VICTIM_BLE_NAME_PREFIX
                             // (zero-filled, not guaranteed null-terminated -
                             // always copy into a 9-byte buffer before printing)
    uint8_t  victimStatus;  // ZA_STATUS_* (set by rescuer app via BLE/companion link; firmware defaults to UNCLASSIFIED)
    uint8_t  hopCount;      // relay TTL - decremented each hop, dropped at 0
    uint32_t uptimeSec;
    uint8_t  disasterType;  // ZA_DISASTER_* of the beacon named in victimId (0 = unknown / none)
    // ---- appended in v2 (41 bytes); everything above is the 37-byte v1 core ----
    uint32_t relayerId;     // nodeId of the pod that last re-broadcast this packet:
                            //   ZA_RELAYER_NONE    = origin pod's own transmission (no relay yet)
                            //   ZA_RELAYER_UNKNOWN = received as a 37-byte v1 packet (old firmware)
    // ---- appended in v3 (51 bytes) ----
    int32_t  victimLat_e6;  // GPS of the phone named in victimId, from its v2 SOS beacon
    int32_t  victimLng_e6;  //   (degrees * 1,000,000); both 0 = none / v1 or v2 packet
    uint8_t  victimAccM;    // that position's accuracy, as in the beacon: 1-254 m,
                            //   255 = 255 m or worse, 0 = unknown
    uint8_t  hdop10;        // this pod's GPS HDOP * 10: 0 = unknown / no fix, 255 = 25.5 or worse
};
#pragma pack(pop)

#define ZA_RELAYER_NONE    0x00000000UL
#define ZA_RELAYER_UNKNOWN 0xFFFFFFFFUL

// Size of the v1 packet (no relayerId). Old pods send exactly this much, and
// read only this much of a longer packet, so v1 and v2 pods still relay each
// other's packets. Also the packet part of the BLE frame.
#define ZA_PACKET_V1_SIZE 37
// Size of the v2 packet (v1 + relayerId, no victim position / HDOP). v2 pods
// read only this much of a v3 packet and relay 41 bytes, dropping the v3 part.
#define ZA_PACKET_V2_SIZE 41

static_assert(sizeof(MeshPacket) == 51, "MeshPacket layout changed size unexpectedly");

// LoRa's LoRa.write() sends raw bytes, so encode/decode is just a memcpy.
// Centralized here so both firmwares agree on the wire format.
inline void encodePacket(const MeshPacket& pkt, uint8_t* outBuf) {
    memcpy(outBuf, &pkt, sizeof(MeshPacket));
}

// Returns false if the buffer is too short or the magic byte doesn't match
// (garbage / a foreign LoRa transmission on the same frequency).
// A 37-byte v1 packet decodes with relayerId = ZA_RELAYER_UNKNOWN; v1 and
// 41-byte v2 packets decode with no victim position and HDOP unknown (all 0).
inline bool decodePacket(const uint8_t* buf, int len, MeshPacket& out) {
    if (len < ZA_PACKET_V1_SIZE) return false;
    memset(&out, 0, sizeof(MeshPacket));
    if (len >= (int)sizeof(MeshPacket)) {
        memcpy(&out, buf, sizeof(MeshPacket));
    } else if (len >= ZA_PACKET_V2_SIZE) {
        memcpy(&out, buf, ZA_PACKET_V2_SIZE);
    } else {
        memcpy(&out, buf, ZA_PACKET_V1_SIZE);
        out.relayerId = ZA_RELAYER_UNKNOWN;
    }
    return out.magic == ZA_MAGIC;
}

// ---------------------------------------------------------------------
// Duplicate suppression: a packet-ID cache, as in Meshtastic's managed
// flooding. Each node keeps its own cache (nothing is carried in the
// packet), so this is neither a Bloom filter nor in-packet routing.
// It is a ring buffer of the last SIZE (nodeId, seq) keys this node has
// handled: a packet whose key is already there is not relayed (pods) or
// not forwarded to the backend (gateway) again. Together with hopCount
// (TTL) this stops a packet looping between pods.
//
// The key mixes nodeId and seq into 32 bits, so two different packets
// can rarely share a key and the second is wrongly dropped as seen.
// Old keys are overwritten once the buffer wraps; by then the packet
// has long died out of the mesh.
// ---------------------------------------------------------------------
class SeenFilter {
public:
    static const uint8_t SIZE = 32;

    void init() {
        for (uint8_t i = 0; i < SIZE; i++) ids[i] = 0;
        idx = 0;
    }

    // Returns true if this packet was already seen (and records it either way).
    bool seenBefore(uint32_t nodeId, uint32_t seq) {
        uint32_t key = nodeId ^ (seq * 2654435761UL); // Knuth multiplicative hash mix
        for (uint8_t i = 0; i < SIZE; i++) {
            if (ids[i] == key) return true;
        }
        ids[idx] = key;
        idx = (idx + 1) % SIZE;
        return false;
    }

private:
    uint32_t ids[SIZE];
    uint8_t idx;
};
