// Phone GPS helpers for the citizen SOS. Kept free of expo imports so they can
// be tested with node; the context passes in the expo-location calls.

/** Why the phone has (or has no) position. */
export type GpsStatus = 'searching' | 'locked' | 'denied' | 'off' | 'unavailable';

export type Fix = {
  lat: number;
  lng: number;
  accuracy?: number | null;
  fixedAt?: number;
};

export type FixSource = 'current' | 'last-known' | 'previous' | 'none';

export type QuickFixDeps<T extends Fix> = {
  /** A fresh fix; may never settle indoors. */
  current: () => Promise<T | null>;
  /** The OS's cached position; fast, may be null or old. */
  lastKnown: () => Promise<T | null>;
  /** The last position this app already has. */
  previous: T | null;
};

// A cached OS position older than this is not used as the SOS location.
export const LAST_KNOWN_MAX_AGE_MS = 30 * 60_000;

/**
 * Get a position without blocking the SOS: a fresh fix if it arrives within
 * `timeoutMs`, else the newest of the OS cache and the app's previous fix.
 * Never rejects and never waits longer than `timeoutMs` (plus the cache read).
 */
export async function quickFix<T extends Fix>(
  deps: QuickFixDeps<T>,
  timeoutMs: number,
  now: () => number = Date.now,
): Promise<{ fix: T | null; source: FixSource }> {
  const fresh = await new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    deps.current().then(
      (value) => { clearTimeout(timer); resolve(value ?? null); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
  if (fresh) return { fix: fresh, source: 'current' };

  let cached: T | null = null;
  try {
    cached = await deps.lastKnown();
  } catch {
    cached = null;
  }
  const at = (f: T | null) => (f && typeof f.fixedAt === 'number' ? f.fixedAt : 0);
  if (cached && now() - at(cached) > LAST_KNOWN_MAX_AGE_MS) cached = null;

  const prev = deps.previous;
  if (cached && (!prev || at(cached) >= at(prev))) return { fix: cached, source: 'last-known' };
  if (prev) return { fix: prev, source: 'previous' };
  return { fix: null, source: 'none' };
}

/** Text for the "GPS" status row on the citizen screens. */
export function gpsStatusLabel(status: GpsStatus): string {
  switch (status) {
    case 'locked': return 'Locked';
    case 'denied': return 'Permission denied';
    case 'off': return 'Location is off';
    case 'unavailable': return 'No fix — go near a window';
    default: return 'Searching…';
  }
}
