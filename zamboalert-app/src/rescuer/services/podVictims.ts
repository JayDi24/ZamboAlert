// Every SOS phone one pod hears. Each pod packet names one phone
// (nearestVictimId); with several phones in range the pod takes turns, so the
// list is built up packet by packet. Same rules as mergePodVictims() in
// backend/src/index.js. No React Native imports, so it can be tested with
// plain `node --test`.

export interface PodVictim {
  /** Account name from the phone's beacon (or address digits for an old app). */
  name: string;
  disasterType: string | null;
  /** Bluetooth signal between the pod and this phone (dBm). */
  rssi: number;
  lastSeenAt: string;
  /** The phone's own GPS from its beacon (relayed by the pod); null when unknown. */
  lat?: number | null;
  lng?: number | null;
  /** Metres; null when unknown. */
  accuracy?: number | null;
  /** When the pod last heard that position. */
  locatedAt?: string | null;
}

/** A name the pod has not repeated for this long is out of range. */
export const POD_VICTIM_TTL_MS = 30_000;

interface VictimPacket {
  bleVictims: number;
  nearestVictimId: string;
  nearestRssi: number;
  disasterType?: string | null;
  /** The named phone's GPS from its beacon, when the packet carries one. */
  victimLat?: number | null;
  victimLng?: number | null;
  victimAccuracy?: number | null;
  receivedAt: string;
}

/**
 * The pod's list after one more packet:
 * - bleVictims 0: the pod hears nobody now, so the list empties.
 * - a named packet adds or refreshes that name, with the phone's position when
 *   the packet carries one; without one, the last known position (and its
 *   locatedAt) stays while the name is still within POD_VICTIM_TTL_MS.
 * - names older than POD_VICTIM_TTL_MS drop out, and the list never holds
 *   more names than the pod says it hears (newest kept).
 */
export function mergePodVictims(prev: PodVictim[] | null | undefined, packet: VictimPacket, nowMs: number): PodVictim[] {
  if (!packet.bleVictims) return [];
  const byName = new Map<string, PodVictim>();
  for (const v of prev ?? []) byName.set(v.name, v);
  if (packet.nearestVictimId) {
    const old = byName.get(packet.nearestVictimId);
    const oldAlive = !!old && nowMs - Date.parse(old.lastSeenAt) <= POD_VICTIM_TTL_MS;
    const hasPos = isFiniteNumber(packet.victimLat) && isFiniteNumber(packet.victimLng);
    const pos = hasPos
      ? {
          lat: packet.victimLat as number,
          lng: packet.victimLng as number,
          accuracy: isFiniteNumber(packet.victimAccuracy) ? packet.victimAccuracy : null,
          locatedAt: packet.receivedAt,
        }
      : oldAlive && old.locatedAt
      ? { lat: old.lat ?? null, lng: old.lng ?? null, accuracy: old.accuracy ?? null, locatedAt: old.locatedAt }
      : { lat: null, lng: null, accuracy: null, locatedAt: null };
    byName.set(packet.nearestVictimId, {
      name: packet.nearestVictimId,
      disasterType: packet.disasterType ?? null,
      rssi: packet.nearestRssi,
      lastSeenAt: packet.receivedAt,
      ...pos,
    });
  }
  return liveVictims(Array.from(byName.values()), nowMs)
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, packet.bleVictims);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The names still in range now (repeated within POD_VICTIM_TTL_MS). Tolerates bad input. */
export function liveVictims(victims: unknown, nowMs: number): PodVictim[] {
  if (!Array.isArray(victims)) return [];
  return victims.filter(
    (v): v is PodVictim =>
      !!v &&
      typeof v.name === 'string' &&
      typeof v.rssi === 'number' &&
      typeof v.lastSeenAt === 'string' &&
      nowMs - Date.parse(v.lastSeenAt) <= POD_VICTIM_TTL_MS,
  );
}
