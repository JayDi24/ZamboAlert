// The rescue queue: ranks the live SOS entries of the rescuer app so the
// rescuer sees who to reach first. Pure, no React Native or Expo imports, so
// `node --test` can load this file.
//
// Order (each rule only breaks ties left by the ones before it):
//   1. a silent SOS (phone not heard lately, maybe cancelled) goes last
//   2. the SOS assigned to this rescuer
//   3. SOS the rescuer pinned "Rescue first", in the order pinned
//   4. level: critical > high > normal
//   5. longer wait (whole minutes, so seconds do not reorder the list)
//   6. nearer (10 m buckets; skipped with no rescuer position)
//   7. entry id, so the order is always the same for the same input
import { distanceM } from './navigation';
import { UNCHECKED_SOS } from './sosResolution';

export type SosLevel = 'critical' | 'high' | 'normal';

/** The fields of a live SOS entry (`liveSosVictims` in MainTabNavigator) used here. */
export interface SosQueueEntry {
  id: string;
  serverSosId?: string | null;
  /** 'SOS' (unchecked) or a status: injured, trapped, lost or unable to move, safe. */
  situation?: string | null;
  /** Phone not heard lately: possibly cancelled. */
  silent?: boolean;
  /** ISO time the server SOS was made (server SOS only). */
  createdAt?: string | null;
  lat?: number | null;
  lng?: number | null;
  hasGpsFix?: boolean;
  /** 'direct' = heard by this phone over Bluetooth. */
  signalSource?: 'direct' | 'pod' | string | null;
  /** The citizen's own reported need (a later stage); raises the level. */
  needsLevel?: SosLevel | null;
  /**
   * The citizen's needs as labels ('Bleeding / injured', ...; needsToLabels in
   * src/services/sosNeeds.ts). The first NEED_REASONS_MAX go in `reasons`,
   * right after the situation.
   */
  needLabels?: string[] | null;
}

export interface SosQueueContext {
  now: number;
  rescuer: { lat: number; lng: number } | null;
  /** Matches an entry's id or serverSosId. */
  assignedId?: string | null;
  /** Ids or serverSosIds pinned "Rescue first", earliest pinned first. */
  pinnedIds?: string[];
  /** When this phone first saw each entry id (used when createdAt is absent). */
  firstSeenAt?: Record<string, number>;
}

export interface RankedSos<T extends SosQueueEntry = SosQueueEntry> {
  entry: T;
  /** 1-based place in the queue. */
  rank: number;
  level: SosLevel;
  /** Short lines for the card, e.g. 'Assigned to you', 'Trapped', 'Waiting 6 min'. */
  reasons: string[];
}

/** Most need labels put in an entry's reasons. */
export const NEED_REASONS_MAX = 2;

/** Distances are compared in buckets this wide (metres). */
export const DISTANCE_BUCKET_M = 10;

const LEVEL_ORDER: Record<SosLevel, number> = { critical: 0, high: 1, normal: 2 };

/**
 * Every situation the app can give a live SOS, and its level. 'SOS' is
 * `UNCHECKED_SOS`; the rest are the status choices of VictimStatusModal and
 * the pod's victimStatus (2 injured, 3 trapped, 4 lost or unable to move).
 * 'safe' is not here: a safe SOS is left out of the queue.
 */
const SITUATION_LEVEL: Record<string, SosLevel> = {
  [UNCHECKED_SOS.toLowerCase()]: 'normal',
  injured: 'critical',
  trapped: 'critical',
  'lost or unable to move': 'critical',
};

const SITUATION_REASON: Record<string, string> = {
  injured: 'Injured',
  trapped: 'Trapped',
  'lost or unable to move': "Lost / can't move",
};

function normSituation(situation: string | null | undefined): string {
  return typeof situation === 'string' ? situation.trim().toLowerCase() : '';
}

function isLevel(v: unknown): v is SosLevel {
  return v === 'critical' || v === 'high' || v === 'normal';
}

/** The higher of two levels. */
function higherLevel(a: SosLevel, b: SosLevel): SosLevel {
  return LEVEL_ORDER[a] <= LEVEL_ORDER[b] ? a : b;
}

/** The level of one entry: its situation, raised by the citizen's need. */
export function sosLevel(entry: SosQueueEntry): SosLevel {
  const fromSituation = SITUATION_LEVEL[normSituation(entry.situation)] ?? 'normal';
  return isLevel(entry.needsLevel) ? higherLevel(fromSituation, entry.needsLevel) : fromSituation;
}

/** Words for a level badge. */
export function levelLabel(level: SosLevel): string {
  if (level === 'critical') return 'CRITICAL';
  if (level === 'high') return 'HIGH';
  return 'NORMAL';
}

/** A wait in minutes: '<1 min', '6 min', '1 h', '1 h 5 min' (formatEta's style). */
export function formatWait(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return '<1 min';
  const totalMin = Math.round(minutes);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** Pins `id` at the end, or unpins it if already pinned. No duplicates. */
export function togglePinned(pinnedIds: string[], id: string): string[] {
  const list = Array.isArray(pinnedIds) ? pinnedIds : [];
  if (list.includes(id)) return list.filter((p) => p !== id);
  const out: string[] = [];
  for (const p of list) if (!out.includes(p)) out.push(p);
  out.push(id);
  return out;
}

function matchesId(entry: SosQueueEntry, id: string | null | undefined): boolean {
  if (typeof id !== 'string' || !id) return false;
  return entry.id === id || (typeof entry.serverSosId === 'string' && entry.serverSosId === id);
}

/** Wait in whole minutes, or 0 when the start time is unknown. */
function waitMinutes(entry: SosQueueEntry, ctx: SosQueueContext): number {
  let start = NaN;
  if (typeof entry.createdAt === 'string' && entry.createdAt) start = Date.parse(entry.createdAt);
  if (!Number.isFinite(start)) {
    const seen = ctx.firstSeenAt?.[entry.id];
    if (typeof seen === 'number' && Number.isFinite(seen)) start = seen;
  }
  if (!Number.isFinite(start) || !Number.isFinite(ctx.now)) return 0;
  return Math.max(0, Math.floor((ctx.now - start) / 60000));
}

function validLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' && typeof lng === 'number' &&
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  );
}

/**
 * Metres from the rescuer, null when unknown. With no GPS fix an SOS heard
 * by this phone over Bluetooth counts as 0 m (it is within range).
 */
function distanceFromRescuer(entry: SosQueueEntry, ctx: SosQueueContext): number | null {
  const r = ctx.rescuer;
  if (!r || !validLatLng(r.lat, r.lng)) return null;
  if (entry.hasGpsFix && validLatLng(entry.lat, entry.lng)) {
    return distanceM(r, { lat: entry.lat as number, lng: entry.lng as number });
  }
  if (entry.signalSource === 'direct') return 0;
  return null;
}

function formatDistance(m: number): string {
  if (m < 1000) return `${Math.round(m / DISTANCE_BUCKET_M) * DISTANCE_BUCKET_M} m away`;
  return `${(m / 1000).toFixed(1)} km away`;
}

interface Keyed<T extends SosQueueEntry> {
  entry: T;
  silent: boolean;
  assigned: boolean;
  /** Pin order (0 = earliest), or -1 when not pinned. */
  pin: number;
  level: SosLevel;
  waitMin: number;
  /** Distance bucket, or null when unknown. */
  bucket: number | null;
  meters: number | null;
}

function compare<T extends SosQueueEntry>(a: Keyed<T>, b: Keyed<T>, useDistance: boolean): number {
  if (a.silent !== b.silent) return a.silent ? 1 : -1;
  if (a.assigned !== b.assigned) return a.assigned ? -1 : 1;
  if ((a.pin >= 0) !== (b.pin >= 0)) return a.pin >= 0 ? -1 : 1;
  if (a.pin !== b.pin) return a.pin - b.pin;
  if (a.level !== b.level) return LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level];
  if (a.waitMin !== b.waitMin) return b.waitMin - a.waitMin;
  if (useDistance) {
    if ((a.bucket === null) !== (b.bucket === null)) return a.bucket === null ? 1 : -1;
    if (a.bucket !== null && b.bucket !== null && a.bucket !== b.bucket) return a.bucket - b.bucket;
  }
  return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
}

/** Ranks the live SOS entries, best first. A safe SOS is left out. */
export function rankSosQueue<T extends SosQueueEntry>(entries: T[], ctx: SosQueueContext): RankedSos<T>[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const pinned = Array.isArray(ctx.pinnedIds) ? ctx.pinnedIds : [];
  const useDistance = !!ctx.rescuer && validLatLng(ctx.rescuer.lat, ctx.rescuer.lng);

  const keyed: Keyed<T>[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string') continue;
    if (normSituation(entry.situation) === 'safe') continue;
    let pin = -1;
    for (let i = 0; i < pinned.length; i++) {
      if (matchesId(entry, pinned[i])) { pin = i; break; }
    }
    const meters = useDistance ? distanceFromRescuer(entry, ctx) : null;
    keyed.push({
      entry,
      silent: entry.silent === true,
      assigned: matchesId(entry, ctx.assignedId),
      pin,
      level: sosLevel(entry),
      waitMin: waitMinutes(entry, ctx),
      bucket: meters === null ? null : Math.round(meters / DISTANCE_BUCKET_M),
      meters,
    });
  }

  keyed.sort((a, b) => compare(a, b, useDistance));

  return keyed.map((k, i) => {
    const reasons: string[] = [];
    if (k.assigned) reasons.push('Assigned to you');
    if (k.pin >= 0) reasons.push('Rescue first');
    const sit = SITUATION_REASON[normSituation(k.entry.situation)];
    if (sit) reasons.push(sit);
    if (Array.isArray(k.entry.needLabels)) {
      const needs = k.entry.needLabels.filter((l): l is string => typeof l === 'string' && l.trim() !== '');
      reasons.push(...needs.slice(0, NEED_REASONS_MAX));
    }
    if (k.waitMin >= 1) reasons.push(`Waiting ${formatWait(k.waitMin)}`);
    if (k.meters !== null) {
      const viaBluetooth = !(k.entry.hasGpsFix && validLatLng(k.entry.lat, k.entry.lng));
      reasons.push(viaBluetooth ? 'In Bluetooth range' : formatDistance(k.meters));
    }
    if (k.silent) reasons.push('Not heard lately');
    return { entry: k.entry, rank: i + 1, level: k.level, reasons };
  });
}
