// Close-range guide on the GPS map for a citizen SOS heard only over this
// phone's Bluetooth, with no GPS in the beacon. There is no position to route
// to: the pin sits at the rescuer's own spot. So the map draws a ring around
// the rescuer whose size says roughly how near the citizen is (from the
// signal band, signalTrend.ts) and whose colour says whether the last steps
// went toward them (warmer) or away (colder).
//
// The radius is a rough guess, never a measurement: walls, water, rubble and
// bodies weaken the signal, so a weak reading does not always mean far.
// No React Native imports, so it can be tested with plain `node --test`.
import { pulseIntervalMs, signalBand, type SignalBand, type SignalTrend } from './signalTrend';

/**
 * Approximate ring radius (metres) per signal band. Phone-to-phone Bluetooth
 * at -60 dBm or stronger is usually within a few metres; -60 to -78 dBm is a
 * room or a house away; weaker is up to the ~30-50 m a phone beacon carries
 * in the open (or nearer, behind walls).
 */
export const CLOSE_RANGE_RADIUS_M: Record<SignalBand, number> = {
  very_close: 5,
  nearby: 15,
  far: 40,
};

/** Ring radius when no strength reading is known yet: the widest band. */
export const CLOSE_RANGE_UNKNOWN_RADIUS_M = CLOSE_RANGE_RADIUS_M.far;

/** Band words for the map card, with the rough radius ("~" = approximate). */
export const CLOSE_RANGE_BAND_LABEL: Record<SignalBand, string> = {
  very_close: 'very close (~5 m)',
  nearby: 'nearby (~15 m)',
  far: 'weak / far (~40 m)',
};

/** Ring colours: warmer = green, colder = amber, steady (or not known yet) = blue. */
export const CLOSE_RANGE_COLORS = {
  closer: '#16a34a',
  farther: '#d97706',
  steady: '#2563eb',
} as const;

const TREND_LABEL: Record<SignalTrend, string> = {
  closer: 'getting warmer',
  farther: 'getting colder',
  steady: 'steady',
};

/** Shown while too few readings exist to tell a trend. */
export const CLOSE_RANGE_TREND_PENDING = 'reading signal';

export interface CloseRangeGuide {
  /** null while no strength reading is known. */
  band: SignalBand | null;
  /** Approximate ring radius in metres. */
  radiusM: number;
  bandLabel: string;
  trendLabel: string;
  color: string;
  /** Ring pulse period (ms), faster when stronger; null = no pulse. */
  pulseMs: number | null;
  /** Map card line: "Close range · nearby (~15 m) · getting warmer". */
  line: string;
}

/**
 * True for a live SOS heard directly by this phone with no GPS fix: the
 * close-range guide applies (no route can be drawn). False once the citizen's
 * GPS (beacon, server or pod relay) or a pod's GPS gives it a real position.
 */
export function isCloseRangeTarget(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const { isLive, signalSource, hasGpsFix } = v as { isLive?: unknown; signalSource?: unknown; hasGpsFix?: unknown };
  return Boolean(isLive) && signalSource === 'direct' && !hasGpsFix;
}

const isReading = (rssi: unknown): rssi is number =>
  typeof rssi === 'number' && Number.isFinite(rssi) && rssi < 0;

/** Band of a strength reading; null when there is none. */
export function closeRangeBand(rssi: number | null | undefined): SignalBand | null {
  return isReading(rssi) ? signalBand(rssi) : null;
}

/** Ring radius (m) for a band; the widest when unknown. */
export function closeRangeRadiusM(band: SignalBand | null): number {
  return band ? CLOSE_RANGE_RADIUS_M[band] : CLOSE_RANGE_UNKNOWN_RADIUS_M;
}

/** Ring colour for a trend; blue while steady or not known. */
export function closeRangeColor(trend: SignalTrend | null | undefined): string {
  if (trend === 'closer') return CLOSE_RANGE_COLORS.closer;
  if (trend === 'farther') return CLOSE_RANGE_COLORS.farther;
  return CLOSE_RANGE_COLORS.steady;
}

/** "getting warmer" / "getting colder" / "steady" / "reading signal". */
export function closeRangeTrendLabel(trend: SignalTrend | null | undefined): string {
  return trend && TREND_LABEL[trend] ? TREND_LABEL[trend] : CLOSE_RANGE_TREND_PENDING;
}

/**
 * Smallest ring drawn on screen (px): the rescuer's marker (and the SOS pin
 * sitting on it) is about 20-40 px wide, so a 5 m ring at street zoom would
 * hide under it. Above this size the ring is true to the ground.
 */
export const CLOSE_RING_MIN_PX = 26;

/**
 * MapLibre circle-radius for a feature's `r0` (radiusAtZoom0) in metres, never
 * under `minPx`: one stop per zoom level, each max(r0 * 2^z, minPx).
 */
export function closeRingRadiusExpression(minPx: number = CLOSE_RING_MIN_PX): unknown[] {
  const stops: unknown[] = [];
  for (let z = 0; z <= 24; z++) stops.push(z, ['max', ['*', ['get', 'r0'], 2 ** z], minPx]);
  return ['interpolate', ['exponential', 2], ['zoom'], ...stops];
}

/** Everything the map ring and card line need, from the entry's signal fields. */
export function closeRangeGuide(
  rssi: number | null | undefined,
  trend: SignalTrend | null | undefined,
): CloseRangeGuide {
  const band = closeRangeBand(rssi);
  const bandLabel = band ? CLOSE_RANGE_BAND_LABEL[band] : 'signal not read yet';
  const trendLabel = closeRangeTrendLabel(trend);
  return {
    band,
    radiusM: closeRangeRadiusM(band),
    bandLabel,
    trendLabel,
    color: closeRangeColor(trend),
    pulseMs: isReading(rssi) ? pulseIntervalMs(rssi) : null,
    line: `Close range · ${bandLabel} · ${trendLabel}`,
  };
}
