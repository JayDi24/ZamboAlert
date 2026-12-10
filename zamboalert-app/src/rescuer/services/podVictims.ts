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
}

/** A name the pod has not repeated for this long is out of range. */
export const POD_VICTIM_TTL_MS = 30_000;

interface VictimPacket {
  bleVictims: number;
  nearestVictimId: string;
  nearestRssi: number;
  disasterType?: string | null;
  receivedAt: string;
}

/**
 * The pod's list after one more packet:
 * - bleVictims 0: the pod hears nobody now, so the list empties.
 * - a named packet adds or refreshes that name.
 * - names older than POD_VICTIM_TTL_MS drop out, and the list never holds
 *   more names than the pod says it hears (newest kept).
 */
export function mergePodVictims(prev: PodVictim[] | null | undefined, packet: VictimPacket, nowMs: number): PodVictim[] {
  if (!packet.bleVictims) return [];
  const byName = new Map<string, PodVictim>();
  for (const v of prev ?? []) byName.set(v.name, v);
  if (packet.nearestVictimId) {
    byName.set(packet.nearestVictimId, {
      name: packet.nearestVictimId,
      disasterType: packet.disasterType ?? null,
      rssi: packet.nearestRssi,
      lastSeenAt: packet.receivedAt,
    });
  }
  return liveVictims(Array.from(byName.values()), nowMs)
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, packet.bleVictims);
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
