// "Getting warmer" guide for a citizen SOS beacon heard directly by the
// rescuer's phone. Raw Bluetooth signal readings jump 5-10 dBm between scans
// even when nobody moves, so the app averages recent readings and compares
// the last couple of seconds with a few seconds earlier.
//
// The strength (band) tells how far the citizen is; the trend tells whether
// the rescuer's last steps went toward or away from them. Walls, water,
// rubble and bodies weaken the signal, so a weak reading does not always
// mean far.
// No React Native imports, so it can be tested with plain `node --test`.

export interface RssiSample {
  t: number;
  rssi: number;
}

export type SignalBand = 'very_close' | 'nearby' | 'far';
export type SignalTrend = 'closer' | 'farther' | 'steady';

/** Readings older than this are dropped. */
export const SIGNAL_HISTORY_MS = 8_000;
/** Shown strength: average of the readings in this last window. */
export const SMOOTH_WINDOW_MS = 2_000;
/** Trend compares the last SMOOTH_WINDOW_MS with a window this much earlier. */
export const TREND_GAP_MS = 3_000;
/** Change (dBm) needed to call it closer or farther; smaller is noise. */
export const TREND_THRESHOLD_DB = 3;
/** Readings needed in each window before a trend is shown. */
export const TREND_MIN_SAMPLES = 3;
/** Cap on stored readings per beacon (a fast scan hears ~10 a second). */
export const SIGNAL_HISTORY_MAX = 80;

const isValidRssi = (rssi: number) => Number.isFinite(rssi) && rssi < 0 && rssi > -127;

/** Adds a reading and drops old ones. Returns a new array. */
export function addRssiSample(samples: RssiSample[], rssi: number, now: number): RssiSample[] {
  const kept = samples.filter((s) => s.t > now - SIGNAL_HISTORY_MS && s.t <= now);
  if (isValidRssi(rssi)) kept.push({ t: now, rssi });
  return kept.length > SIGNAL_HISTORY_MAX ? kept.slice(kept.length - SIGNAL_HISTORY_MAX) : kept;
}

function meanInWindow(samples: RssiSample[], from: number, to: number): { mean: number; count: number } | null {
  let sum = 0;
  let count = 0;
  for (const s of samples) {
    if (s.t > from && s.t <= to) {
      sum += s.rssi;
      count++;
    }
  }
  return count > 0 ? { mean: sum / count, count } : null;
}

/** Average of the last SMOOTH_WINDOW_MS; falls back to the newest reading. */
export function smoothRssi(samples: RssiSample[], now: number): number | null {
  const recent = meanInWindow(samples, now - SMOOTH_WINDOW_MS, now);
  if (recent) return Math.round(recent.mean);
  const last = samples[samples.length - 1];
  return last ? last.rssi : null;
}

/** Closer / farther / steady, or null while there are too few readings. */
export function rssiTrend(samples: RssiSample[], now: number): SignalTrend | null {
  const recent = meanInWindow(samples, now - SMOOTH_WINDOW_MS, now);
  const earlierEnd = now - TREND_GAP_MS;
  const earlier = meanInWindow(samples, earlierEnd - SMOOTH_WINDOW_MS, earlierEnd);
  if (!recent || !earlier) return null;
  if (recent.count < TREND_MIN_SAMPLES || earlier.count < TREND_MIN_SAMPLES) return null;
  const diff = recent.mean - earlier.mean;
  if (diff >= TREND_THRESHOLD_DB) return 'closer';
  if (diff <= -TREND_THRESHOLD_DB) return 'farther';
  return 'steady';
}

/** Rough distance band from the (smoothed) strength. */
export function signalBand(rssi: number): SignalBand {
  if (rssi >= -60) return 'very_close';
  if (rssi >= -78) return 'nearby';
  return 'far';
}

/** Vibration pulse period: faster when stronger; null means no pulse. */
export function pulseIntervalMs(rssi: number | null): number | null {
  if (rssi === null || !Number.isFinite(rssi)) return null;
  if (rssi >= -60) return 600;
  if (rssi >= -70) return 1_200;
  if (rssi >= -78) return 2_400;
  return null;
}
