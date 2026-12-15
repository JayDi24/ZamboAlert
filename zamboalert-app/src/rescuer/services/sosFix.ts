// Where an SOS citizen is, when the same SOS arrives several ways (server
// phone GPS, the beacon GPS heard by this phone, the beacon GPS relayed by a
// pod, a pod's own position, or the rescuer's own position). One map pin per
// citizen: the best kind of position wins, and between two of the citizen's
// own GPS fixes the newer one. No React Native imports, so it can be tested
// with plain `node --test`.

/** How good a pin's position is; higher wins. */
export const FIX_RANK = {
  none: 0,
  /** Pinned at the rescuer (or a pod's owner) who hears it nearby: approximate. */
  approx: 1,
  /** At the pod that hears it (the pod's GPS fix): within Bluetooth range of it. */
  podGps: 2,
  /** The citizen phone's own GPS (server SOS or beacon, direct or via a pod). */
  citizenGps: 3,
} as const;

export interface SosFix {
  lat: number | null;
  lng: number | null;
  hasLocation: boolean;
  hasGpsFix: boolean;
  /** FIX_RANK value. */
  fixRank: number;
  /** When the position was measured or last heard (ms since epoch); null when unknown. */
  fixAt: number | null;
  /** Metres; null when unknown. */
  accuracy: number | null;
  /** "heard by your phone", "via pod 1A2B3C4D"; null for a server phone fix. */
  fixSource: string | null;
  approxNote?: string;
}

/** The position fields of an entry, to copy onto another. */
export function fixFields(v: SosFix): SosFix {
  return {
    lat: v.lat,
    lng: v.lng,
    hasLocation: v.hasLocation,
    hasGpsFix: v.hasGpsFix,
    fixRank: v.fixRank,
    fixAt: v.fixAt,
    accuracy: v.accuracy,
    fixSource: v.fixSource,
    approxNote: v.approxNote,
  };
}

/**
 * True when `candidate`'s position should replace `current`'s: a better kind
 * of position, or, both being the citizen's own GPS, a newer one (a fix with
 * no time never beats one with a time). Otherwise the first one stays.
 */
export function betterFix(current: Partial<SosFix>, candidate: Partial<SosFix>): boolean {
  const a = current.fixRank ?? FIX_RANK.none;
  const b = candidate.fixRank ?? FIX_RANK.none;
  if (b !== a) return b > a;
  if (b !== FIX_RANK.citizenGps) return false;
  const ta = typeof current.fixAt === 'number' && Number.isFinite(current.fixAt) ? current.fixAt : null;
  const tb = typeof candidate.fixAt === 'number' && Number.isFinite(candidate.fixAt) ? candidate.fixAt : null;
  if (tb === null) return false;
  return ta === null || tb > ta;
}

/** ms since epoch from an ISO string or a number; null when unusable. */
export function toMs(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** A finite latitude/longitude pair (0,0 = none), or null. */
export function validFix(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

/** "8 s ago", "3 min ago", "2 h ago"; null when the time is unknown. */
export function formatFixAge(fixAt: number | null | undefined, nowMs: number): string | null {
  if (typeof fixAt !== 'number' || !Number.isFinite(fixAt)) return null;
  const s = Math.max(0, Math.round((nowMs - fixAt) / 1000));
  if (s < 60) return `${s} s ago`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ago`;
  return `${Math.floor(min / 60)} h ago`;
}

/**
 * True when two beacon sessions (0x80-0xFF, one per SOS press) allow the
 * entries to be the same SOS: equal, or either unknown (pods drop it).
 */
export function sameBeaconSession(a: number | null | undefined, b: number | null | undefined): boolean {
  return a == null || b == null || a === b;
}
