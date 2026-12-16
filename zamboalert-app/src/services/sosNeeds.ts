// What a citizen pressing SOS says they need, so rescuers can rank who to reach
// first. Pure, no React Native imports, so `node --test` can load this file.
//
// The needs travel as ONE byte, a bitmask (`needs`, 0-255), plus an optional
// free-text description (at most 140 characters). The backend keeps the same
// rules (sanitizeNeeds / sanitizeDescription in backend/src/index.js) and
// stores them on the SOS row (`citizen_sos.needs` / `citizen_sos.description`).
//
//   bit  id                level     label
//   0    injured_bleeding  critical  Bleeding / injured
//   1    trapped           critical  Trapped / buried
//   2    cant_move         high      Can't move
//   3    medicine          high      Medicine / medical help
//   4    evacuation        normal    Needs evacuation
//   5    food_water        normal    Food / water
//   6    danger_rising     high      Danger getting worse
//   7    other             normal    Other
//
// The citizen form shows chips per disaster (needChipsFor). Several chips share
// a bit ("Children / elderly" and "Can't move" are both cant_move); the free
// text carries the detail.

export type SosNeedId =
  | 'injured_bleeding'
  | 'trapped'
  | 'cant_move'
  | 'medicine'
  | 'evacuation'
  | 'food_water'
  | 'danger_rising'
  | 'other';

export type SosNeedLevel = 'critical' | 'high' | 'normal';

export interface SosNeed {
  id: SosNeedId;
  /** Bit number in the mask, 0-7. */
  bit: number;
  /** 1 << bit. */
  mask: number;
  level: SosNeedLevel;
  label: string;
}

const need = (id: SosNeedId, bit: number, level: SosNeedLevel, label: string): SosNeed =>
  ({ id, bit, mask: 1 << bit, level, label });

/** Every need, in bit order. */
export const SOS_NEEDS: readonly SosNeed[] = [
  need('injured_bleeding', 0, 'critical', 'Bleeding / injured'),
  need('trapped', 1, 'critical', 'Trapped / buried'),
  need('cant_move', 2, 'high', "Can't move"),
  need('medicine', 3, 'high', 'Medicine / medical help'),
  need('evacuation', 4, 'normal', 'Needs evacuation'),
  need('food_water', 5, 'normal', 'Food / water'),
  need('danger_rising', 6, 'high', 'Danger getting worse'),
  need('other', 7, 'normal', 'Other'),
];

/** Largest valid mask (all 8 bits). */
export const SOS_NEEDS_MAX = 0xff;
/** Longest description, in characters. */
export const SOS_DESCRIPTION_MAX = 140;

/** The mask bit of a need id. */
export function needMask(id: SosNeedId): number {
  return SOS_NEEDS.find((n) => n.id === id)?.mask ?? 0;
}

/** The mask as an integer 0-255; anything else (string, float, NaN, out of range) is 0. */
export function sanitizeNeeds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 0;
  return value >= 0 && value <= SOS_NEEDS_MAX ? value : 0;
}

/** The needs in the mask, in bit order. An invalid mask has none. */
export function needsInMask(mask: unknown): SosNeed[] {
  const m = sanitizeNeeds(mask);
  return SOS_NEEDS.filter((n) => (m & n.mask) !== 0);
}

/** The need ids in the mask, in bit order. */
export function needsToIds(mask: unknown): SosNeedId[] {
  return needsInMask(mask).map((n) => n.id);
}

/** The labels of the needs in the mask, in bit order ("Bleeding / injured", ...). */
export function needsToLabels(mask: unknown): string[] {
  return needsInMask(mask).map((n) => n.label);
}

/**
 * The labels most urgent first (critical, then high, then normal; bit order
 * within a level), so a card that shows only the first two never hides a
 * critical need behind a normal one.
 */
export function needsToLabelsByUrgency(mask: unknown): string[] {
  return needsInMask(mask)
    .map((n, i) => ({ n, i }))
    .sort((a, b) => LEVEL_RANK[b.n.level] - LEVEL_RANK[a.n.level] || a.i - b.i)
    .map(({ n }) => n.label);
}

const LEVEL_RANK: Record<SosNeedLevel, number> = { normal: 1, high: 2, critical: 3 };

/** The highest level among the needs in the mask; null when there are none. */
export function needsLevel(mask: unknown): SosNeedLevel | null {
  let best: SosNeedLevel | null = null;
  for (const n of needsInMask(mask)) {
    if (best === null || LEVEL_RANK[n.level] > LEVEL_RANK[best]) best = n.level;
  }
  return best;
}

// C0 and C1 control characters, plus the Unicode line and paragraph separators.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * The description as stored and shown: plain text on one line. Control
 * characters and line breaks become spaces, runs of spaces collapse to one,
 * the ends are trimmed, and it is cut to 140 characters (whole characters, so
 * an emoji is never split). Anything but a string gives ''.
 */
export function sanitizeDescription(text: unknown): string {
  if (typeof text !== 'string') return '';
  const flat = text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= SOS_DESCRIPTION_MAX) return flat;
  return chars.slice(0, SOS_DESCRIPTION_MAX).join('').trim();
}

// ─── Chips on the citizen SOS form ──────────────────────────────────────────

export type SosNeedsDisaster = 'earthquake' | 'flood' | 'landslide';

export interface SosNeedChip {
  /** Stable chip id, unique across all chips. */
  id: string;
  label: string;
  /** The need this chip sets. */
  need: SosNeedId;
  /** The mask bit it sets (needMask(need)). */
  mask: number;
}

const chip = (id: string, label: string, needId: SosNeedId): SosNeedChip =>
  ({ id, label, need: needId, mask: needMask(needId) });

/** Chips shown for every disaster. */
export const COMMON_NEED_CHIPS: readonly SosNeedChip[] = [
  chip('bleeding_injured', 'Bleeding / injured', 'injured_bleeding'),
  chip('cant_move', "Can't move", 'cant_move'),
  chip('children_elderly', 'Children / elderly', 'cant_move'),
  chip('medicine', 'Medicine', 'medicine'),
  chip('food_water', 'Food / water', 'food_water'),
  chip('other', 'Other', 'other'),
];

/** Extra chips for each disaster. */
export const DISASTER_NEED_CHIPS: Readonly<Record<SosNeedsDisaster, readonly SosNeedChip[]>> = {
  flood: [
    chip('rooftop_high_ground', 'Rooftop / high ground', 'evacuation'),
    chip('boat', 'Boat', 'evacuation'),
    chip('water_rising_fast', 'Water rising fast', 'danger_rising'),
  ],
  earthquake: [
    chip('trapped_under_debris', 'Trapped under debris', 'trapped'),
    chip('building_damaged', 'Building damaged', 'evacuation'),
    chip('gas_smell_fire', 'Gas smell / fire', 'danger_rising'),
  ],
  landslide: [
    chip('buried_trapped', 'Buried / trapped', 'trapped'),
    chip('road_blocked', 'Road blocked', 'evacuation'),
    chip('more_slides_coming', 'More slides coming', 'danger_rising'),
  ],
};

function needsDisaster(type: string | null | undefined): SosNeedsDisaster | null {
  const k = (type || '').trim().toLowerCase();
  return k === 'earthquake' || k === 'flood' || k === 'landslide' ? k : null;
}

/**
 * The chips for a disaster type ("FLOOD", "flood"): the common chips, then the
 * disaster's own. An unknown type gets the common chips only.
 */
export function needChipsFor(type: string | null | undefined): SosNeedChip[] {
  const key = needsDisaster(type);
  return [...COMMON_NEED_CHIPS, ...(key ? DISASTER_NEED_CHIPS[key] : [])];
}

/** The mask for a set of selected chip ids (unknown ids are ignored). */
export function chipsToNeeds(chipIds: Iterable<string>, type?: string | null): number {
  const chips = type === undefined
    ? [...COMMON_NEED_CHIPS, ...Object.values(DISASTER_NEED_CHIPS).flat()]
    : needChipsFor(type);
  let mask = 0;
  for (const id of chipIds) {
    const found = chips.find((c) => c.id === id);
    if (found) mask |= found.mask;
  }
  return mask;
}
