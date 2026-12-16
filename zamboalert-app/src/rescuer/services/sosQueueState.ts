// Bookkeeping for the rescue queue (sosPriority.ts): when this phone first
// saw each live SOS, and the rescuer's "Rescue first" pins. Pure, no React
// Native or Expo imports, so `node --test` can load this file.
import { togglePinned } from './sosPriority';
import { sameSosCitizen } from '../../services/sosBeacon';
import { sameBeaconSession } from './sosFix';

/** An id not seen for this long is forgotten (its first-seen time and its pin). */
export const SOS_GONE_MS = 30 * 60_000;
/** A pin's `seenAt` is rewritten at most this often (so it is not saved on every render). */
export const PIN_SEEN_REFRESH_MS = 60_000;
/** Most pins kept; the oldest go first past this. */
export const MAX_PINS = 20;

/** First and last time this phone saw one live SOS id. */
export interface SeenTimes {
  first: number;
  last: number;
}

/**
 * Records the ids seen now: a new id gets `first = now`, a known one keeps
 * its first time. An id not seen for `goneMs` is dropped, so the map stays
 * small. Returns a new map; `prev` is not changed.
 */
export function trackFirstSeen(
  prev: Record<string, SeenTimes>,
  ids: string[],
  now: number,
  goneMs: number = SOS_GONE_MS,
): Record<string, SeenTimes> {
  const out: Record<string, SeenTimes> = {};
  const base = prev && typeof prev === 'object' ? prev : {};
  for (const id of Object.keys(base)) {
    const t = base[id];
    if (!t || !Number.isFinite(t.first) || !Number.isFinite(t.last)) continue;
    if (now - t.last > goneMs) continue;
    out[id] = { first: t.first, last: t.last };
  }
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !id) continue;
    const t = out[id];
    out[id] = t ? { first: t.first, last: now } : { first: now, last: now };
  }
  return out;
}

/** id -> first-seen time, the shape `rankSosQueue` takes as `firstSeenAt`. */
export function firstSeenTimes(seen: Record<string, SeenTimes>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of Object.keys(seen || {})) out[id] = seen[id].first;
  return out;
}

/** One "Rescue first" pin: the SOS id (server id when it has one), when pinned, when last seen live. */
export interface SosPin {
  id: string;
  pinnedAt: number;
  seenAt: number;
  /**
   * Who was pinned (citizen name, SOS type, beacon session), so the pin can
   * follow the citizen when their entry's id changes (carryPinsToSameCitizen).
   * Absent on pins saved before this was kept.
   */
  name?: string;
  type?: string;
  session?: number;
}

/** The fields of a live SOS entry used to match pins. */
export interface PinnableEntry {
  id: string;
  serverSosId?: string | null;
  /** Resolved or marked safe: its pin goes at once. */
  closed?: boolean;
  /** Citizen name, SOS type and beacon session (kept on the pin, to follow merges). */
  matchName?: string | null;
  matchType?: string | null;
  beaconSession?: number | null;
}

/** The id a pin keeps for an entry: the server SOS id (it survives merges), else the entry id. */
export function pinIdFor(entry: PinnableEntry): string {
  return typeof entry.serverSosId === 'string' && entry.serverSosId ? entry.serverSosId : entry.id;
}

function entryMatches(entry: PinnableEntry, id: string): boolean {
  return entry.id === id || (typeof entry.serverSosId === 'string' && entry.serverSosId === id);
}

const isSession = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The pin's who-fields from an entry; fields the entry lacks are left out. */
function pinIdentity(entry: PinnableEntry): Pick<SosPin, 'name' | 'type' | 'session'> {
  const out: Pick<SosPin, 'name' | 'type' | 'session'> = {};
  if (typeof entry.matchName === 'string' && entry.matchName) out.name = entry.matchName;
  if (typeof entry.matchType === 'string' && entry.matchType) out.type = entry.matchType;
  if (isSession(entry.beaconSession)) out.session = entry.beaconSession;
  return out;
}

/** Pins saved on the phone; anything malformed is dropped, duplicates keep the first. */
export function parsePins(raw: unknown): SosPin[] {
  if (!Array.isArray(raw)) return [];
  const out: SosPin[] = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const { id, pinnedAt, seenAt, name, type, session } = p as Record<string, unknown>;
    if (typeof id !== 'string' || !id) continue;
    if (typeof pinnedAt !== 'number' || !Number.isFinite(pinnedAt)) continue;
    if (out.some((q) => q.id === id)) continue;
    const pin: SosPin = {
      id,
      pinnedAt,
      seenAt: typeof seenAt === 'number' && Number.isFinite(seenAt) ? seenAt : pinnedAt,
    };
    if (typeof name === 'string' && name) pin.name = name;
    if (typeof type === 'string' && type) pin.type = type;
    if (isSession(session)) pin.session = session;
    out.push(pin);
  }
  return out.slice(-MAX_PINS);
}

/** Pin ids, earliest pinned first (`rankSosQueue`'s `pinnedIds`). */
export function pinnedIdList(pins: SosPin[]): string[] {
  return pins.map((p) => p.id);
}

/** True when one of the pins names this entry (by entry id or server id). */
export function isPinned(pins: SosPin[], entry: PinnableEntry): boolean {
  return pins.some((p) => entryMatches(entry, p.id));
}

/**
 * Pins or unpins an entry. Unpinning removes every pin that names it (entry
 * id or server id); pinning adds it at the end. Order of the others is kept.
 */
export function togglePin(pins: SosPin[], entry: PinnableEntry, now: number): SosPin[] {
  const list = Array.isArray(pins) ? pins : [];
  if (isPinned(list, entry)) return list.filter((p) => !entryMatches(entry, p.id));
  const id = pinIdFor(entry);
  const ids = togglePinned(pinnedIdList(list), id);
  const byId = new Map(list.map((p) => [p.id, p] as const));
  const out = ids.map((i) => byId.get(i) ?? { id: i, pinnedAt: now, seenAt: now, ...pinIdentity(entry) });
  return out.slice(-MAX_PINS);
}

/**
 * Moves a pin whose entry is gone to the entry that now stands for the same
 * citizen: a Bluetooth-only SOS pinned as `BLE-xxx` becomes the server SOS
 * once that arrives and merges it in (the BLE id disappears). Same citizen =
 * the app's `sameSosCitizen` rule (name and SOS type) with a compatible
 * beacon session (`sameBeaconSession`). Moved only when exactly ONE entry
 * matches and no other pin already names it; with several matches, or a pin
 * with no name kept, the pin is left as it is (and ages out as before). The
 * moved pin keeps its place in the list, `pinnedAt` and `seenAt`; it takes the
 * new entry's name/type/session where the entry has them.
 * Returns `pins` itself when nothing moved.
 */
export function carryPinsToSameCitizen(pins: SosPin[], entries: PinnableEntry[]): SosPin[] {
  if (!Array.isArray(pins) || pins.length === 0) return pins;
  const list = Array.isArray(entries) ? entries : [];
  let changed = false;
  const out = pins.slice();
  for (let i = 0; i < out.length; i++) {
    const pin = out[i];
    if (!pin.name) continue;
    if (list.some((e) => entryMatches(e, pin.id))) continue;
    const same = list.filter(
      (e) =>
        sameSosCitizen(pin.name, pin.type ?? null, e.matchName ?? null, e.matchType ?? null) &&
        sameBeaconSession(pin.session ?? null, e.beaconSession ?? null),
    );
    if (same.length !== 1) continue;
    const target = same[0];
    if (out.some((p, j) => j !== i && entryMatches(target, p.id))) continue;
    out[i] = { ...pin, ...pinIdentity(target), id: pinIdFor(target) };
    changed = true;
  }
  return changed ? out : pins;
}

/** Who the selected SOS entry was, remembered so the selection can follow a merge. */
export interface SelectedSosWho {
  id: string;
  matchName?: string | null;
  matchType?: string | null;
  beaconSession?: number | null;
}

/** Entry ids that exist only until a merge: a Bluetooth beacon (BLE-) or a pod relay (LIVE-). */
const MERGEABLE_ID = /^(BLE|LIVE)-/;

/**
 * The entry the rescuer's selection should move to when the selected entry
 * vanished because it merged into another entry for the same citizen: a
 * Bluetooth (`BLE-xxx`) or pod (`LIVE-...`) entry folded into the citizen's
 * server SOS (or a pod entry) gets that entry's id. Same citizen = the app's
 * `sameSosCitizen` rule with a compatible beacon session (`sameBeaconSession`),
 * as in carryPinsToSameCitizen. Returns the new id only when exactly ONE live
 * entry matches; null otherwise (no previous selection, the selected id is
 * still there, it was not a BLE-/LIVE- entry, no name kept, none or several
 * matches), and the caller then leaves the selection as it is. It only keeps
 * an existing selection: it never picks an SOS the rescuer did not tap.
 */
export function carrySelectionToSameCitizen(
  prev: SelectedSosWho | null | undefined,
  entries: PinnableEntry[],
): string | null {
  if (!prev || typeof prev.id !== 'string' || !MERGEABLE_ID.test(prev.id)) return null;
  if (typeof prev.matchName !== 'string' || !prev.matchName) return null;
  const list = Array.isArray(entries) ? entries : [];
  if (list.some((e) => e && e.id === prev.id)) return null;
  const same = list.filter(
    (e) =>
      !!e &&
      typeof e.id === 'string' &&
      sameSosCitizen(prev.matchName, prev.matchType ?? null, e.matchName ?? null, e.matchType ?? null) &&
      sameBeaconSession(prev.beaconSession ?? null, e.beaconSession ?? null),
  );
  return same.length === 1 ? same[0].id : null;
}

/**
 * Keeps the pin list small and true:
 * - a pin whose SOS is closed (resolved or safe) goes at once;
 * - a pin whose SOS is live gets its `seenAt` refreshed (at most every
 *   PIN_SEEN_REFRESH_MS);
 * - a pin whose SOS is not seen goes after `goneMs`, counted from the later
 *   of its last sighting and `runStart` (this app run's start), so pins
 *   loaded before the SOS lists arrive are not dropped.
 * Returns `pins` itself when nothing changed (no needless save).
 */
export function prunePins(
  pins: SosPin[],
  entries: PinnableEntry[],
  now: number,
  runStart: number,
  goneMs: number = SOS_GONE_MS,
): SosPin[] {
  if (!Array.isArray(pins) || pins.length === 0) return pins;
  const list = Array.isArray(entries) ? entries : [];
  let changed = false;
  const out: SosPin[] = [];
  for (const pin of pins) {
    const matches = list.filter((e) => entryMatches(e, pin.id));
    if (matches.some((e) => e.closed === true)) {
      changed = true;
      continue;
    }
    if (matches.length > 0) {
      if (now - pin.seenAt >= PIN_SEEN_REFRESH_MS) {
        out.push({ ...pin, seenAt: now });
        changed = true;
      } else {
        out.push(pin);
      }
      continue;
    }
    if (now - Math.max(pin.seenAt, runStart) > goneMs) {
      changed = true;
      continue;
    }
    out.push(pin);
  }
  return changed ? out : pins;
}
