import type { PodTelemetry } from './telemetry';
import { disasterFromCode } from '../../services/sosBeacon';

export const SOS_SERVICE_UUID = 'fef10001-7b82-4b93-b2c2-0f81ea3300a1';
export const POD_GATT_SERVICE_UUID = 'fef10002-7b82-4b93-b2c2-0f81ea3300a1';
export const POD_GATT_CHAR_UUID = 'fef10003-7b82-4b93-b2c2-0f81ea3300a1';

const ZA_MAGIC = 0xaa;
// 37-byte MeshPacket (with disasterType) + loraRssi + loraSnr + isLocal.
const BLE_FRAME_SIZE = 41;
// Pods flashed before disasterType was added send 40 bytes (36-byte packet).
const OLD_BLE_FRAME_SIZE = 40;
// The 41 bytes + the named phone's GPS from its beacon (int32 LE lat_e6,
// int32 LE lng_e6, uint8 accuracy m) + the pod's HDOP x10 (uint8).
const GPS_BLE_FRAME_SIZE = 51;
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * True when manufacturer data bytes (company ID first, as scanners report
 * them) look like a citizen SOS beacon: company 0xFFFF and payload version 1
 * or 2 in the high nibble of the meta byte. Lets the scan recognise a beacon
 * whose service UUID is only in the scan response (not always reported).
 */
export function isSosBeaconData(data: Uint8Array | number[] | null | undefined): boolean {
  if (!data || data.length < 3) return false;
  if (data[0] !== 0xff || data[1] !== 0xff) return false;
  const version = data[2] >> 4;
  return version === 1 || version === 2;
}

/** Decodes a base64 string into bytes without relying on Node's Buffer or browser atob. */
export function decodeBase64Bytes(base64: string): Uint8Array {
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((len * 3) / 4 - padding);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i]);
    const c1 = B64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return new Uint8Array(0);

    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < out.length) out[outIdx++] = (n >> 16) & 0xff;
    if (outIdx < out.length) out[outIdx++] = (n >> 8) & 0xff;
    if (outIdx < out.length) out[outIdx++] = n & 0xff;
  }
  return out;
}

/** The named phone's position in a 51-byte frame, or nulls (0,0 = none). */
function victimPosition(view: DataView): { lat: number | null; lng: number | null; accuracy: number | null } {
  const latE6 = view.getInt32(41, true);
  const lngE6 = view.getInt32(45, true);
  const lat = latE6 / 1e6;
  const lng = lngE6 / 1e6;
  if ((latE6 === 0 && lngE6 === 0) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { lat: null, lng: null, accuracy: null };
  }
  // 1-254 m; 255 means 255 m or worse; 0 = unknown.
  const acc = view.getUint8(49);
  return { lat, lng, accuracy: acc === 0 ? null : acc };
}

/**
 * Decodes the BleTelemetryFrame emitted by the pod firmware's GATT
 * characteristic into a PodTelemetry record usable by the rescuer UI: the
 * 51-byte one (with the named phone's GPS and the pod's HDOP), the 41-byte
 * one, or the older 40-byte one.
 */
export function decodeBleTelemetryFrame(
  base64Value: string,
  nowIso: string = new Date().toISOString(),
): PodTelemetry | null {
  const bytes = decodeBase64Bytes(base64Value);
  if (bytes.length < OLD_BLE_FRAME_SIZE) return null;
  const hasDisaster = bytes.length >= BLE_FRAME_SIZE;
  const tail = hasDisaster ? 37 : 36; // where loraRssi starts

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== ZA_MAGIC) return null;

  const msgType = view.getUint8(1);
  const nodeIdNum = view.getUint32(2, true);
  const seq = view.getUint32(6, true);
  const latE6 = view.getInt32(10, true);
  const lngE6 = view.getInt32(14, true);
  const sats = view.getUint8(18);
  const fix = view.getUint8(19) !== 0;
  const bleVictims = view.getUint8(20);
  const nearestRssi = view.getInt8(21);

  let nearestVictimId = '';
  for (let i = 22; i < 30; i++) {
    const ch = view.getUint8(i);
    if (ch === 0) break;
    if (ch >= 32 && ch <= 126) nearestVictimId += String.fromCharCode(ch);
  }

  const victimStatus = view.getUint8(30);
  const hopCount = view.getUint8(31);
  const disasterType = hasDisaster ? disasterFromCode(view.getUint8(36)) : null;
  const loraRssi = view.getInt16(tail, true);
  const loraSnr = view.getInt8(tail + 2);
  const isLocal = view.getUint8(tail + 3) !== 0;
  const hasGps = bytes.length >= GPS_BLE_FRAME_SIZE && hasDisaster;
  const victim = hasGps && nearestVictimId ? victimPosition(view) : { lat: null, lng: null, accuracy: null };
  const hdop10 = hasGps ? view.getUint8(50) : 0;

  return {
    nodeId: nodeIdNum.toString(16).toUpperCase().padStart(8, '0'),
    gatewayId: isLocal ? 'BLE-POD-LOCAL' : 'BLE-POD-LORA',
    seq,
    msgType,
    fix,
    lat: fix ? latE6 / 1e6 : null,
    lng: fix ? lngE6 / 1e6 : null,
    gatewayLat: 0,
    gatewayLng: 0,
    sats,
    bleVictims,
    nearestRssi,
    nearestVictimId,
    victimStatus,
    hopCount,
    loraRssi,
    loraSnr,
    disasterType,
    hdop: hdop10 === 0 ? null : hdop10 / 10,
    victimLat: victim.lat,
    victimLng: victim.lng,
    victimAccuracy: victim.accuracy,
    receivedAt: nowIso,
  };
}
