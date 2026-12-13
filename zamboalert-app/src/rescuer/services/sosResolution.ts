// What a rescuer has checked about each live SOS: the status they set
// (injured, trapped, ...) and the SOS they marked safe (closed). Kept on the
// phone so it works offline and survives a restart; the server learns it from
// the victim_update log. Pure, no React Native imports, so `node --test` can
// load this file.
import { isNavigableVictim } from './navigation';
import type { RescuerLogPayload } from './rescuerLogs';
import { isBeaconSession, sameSosCitizen } from '../../services/sosBeacon';

/** A closed SOS stays hidden this long (unless a newer server SOS comes). */
export const SOS_RESOLVED_TTL_MS = 6 * 60 * 60 * 1000;
/** A status set on an SOS is kept this long. */
export const SOS_STATUS_TTL_MS = 24 * 60 * 60 * 1000;
/** Most marks kept per list; the oldest go first. */
export const SOS_MARKS_MAX = 100;

/** The situation a live SOS has until a rescuer checks it. */
export const UNCHECKED_SOS = 'SOS';

/** A live SOS as the rescuer app lists it. */
export interface SosRef {
  /** Entry id on this phone (server id, `LIVE-pod-name` or `BLE-...`). */
  id: string;
  /** citizen_sos id when the SOS came from the server list (merged entries keep it). */
  serverSosId?: string | null;
  matchName?: string | null;
  matchType?: string | null;
  /** Server SOS only: when the citizen sent it (ISO). */
  createdAt?: string | null;
  /** Beacon session byte, when this phone heard the citizen's beacon itself. */
  beaconSession?: number | null;
}

/** An SOS the rescuer marked safe. */
export interface ResolvedSos {
  entryId: string;
  sosId: string | null;
  matchName: string | null;
  matchType: string | null;
  /** When it was marked (ms). */
  at: number;
  /** Beacon session byte of the SOS marked, when this phone heard it. */
  beaconSession?: number;
}

/** A status the rescuer set on an SOS (anything but safe). */
export interface SosStatusMark extends ResolvedSos {
  status: string;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The mark that records this SOS now. */
export function markFor(sos: SosRef, now: number): ResolvedSos {
  return {
    entryId: sos.id,
    sosId: str(sos.serverSosId),
    matchName: str(sos.matchName),
    matchType: str(sos.matchType),
    at: now,
    ...(isBeaconSession(sos.beaconSession) ? { beaconSession: sos.beaconSession } : {}),
  };
}

/**
 * True when the mark is about this SOS: same id, or the same citizen by name
 * and SOS type. A server SOS sent after the mark is a new SOS, so no.
 */
export function markMatches(mark: ResolvedSos, sos: SosRef): boolean {
  // Same id first: the server's createdAt and this phone's clock may disagree.
  if (mark.entryId === sos.id) return true;
  const serverId = str(sos.serverSosId);
  if (mark.sosId && (mark.sosId === sos.id || mark.sosId === serverId)) return true;
  // Two different server SOS are two citizens, even with the same name.
  if (mark.sosId && serverId) return false;
  const createdMs = sos.createdAt ? Date.parse(sos.createdAt) : Number.NaN;
  if (Number.isFinite(createdMs) && createdMs > mark.at) return false;
  return sameSosCitizen(mark.matchName, mark.matchType, sos.matchName, sos.matchType);
}

const fresh = (mark: ResolvedSos, now: number, ttl: number) => now - mark.at < ttl;

/** True while this SOS was marked safe less than 6 h ago. */
export function isSosResolved(sos: SosRef, resolved: ResolvedSos[], now: number): boolean {
  return resolved.some((m) => fresh(m, now, SOS_RESOLVED_TTL_MS) && markMatches(m, sos));
}

/** A beacon gone this long and then heard again is a new SOS. */
export const BEACON_GAP_MS = 30_000;

/** Identifies one "safe" mark. */
export function markKey(mark: ResolvedSos): string {
  return `${mark.entryId}|${mark.at}`;
}

/** What this app run knows about the beacon of one "safe" mark. */
export interface BeaconWatch {
  /** When the beacon was last heard (ms). */
  at: number;
  /** Its session byte, once this phone heard the beacon itself; null before. */
  session: number | null;
}

/**
 * The "safe" marks a new SOS sent with no internet has ended. Such an SOS is
 * only a Bluetooth beacon (heard by a pod or this phone, no server id), with
 * the same name as the citizen marked safe, so the mark would hide it.
 *
 * The beacon carries a session byte, new for each SOS press. When this phone
 * hears the beacon itself and the mark's session is known (the mark was made
 * from this phone's own reading, or this run heard it since):
 * - another session is a new SOS: the mark ends at once, even if the citizen
 *   cancelled and pressed SOS again within seconds;
 * - the same session is the SOS marked safe: it stays hidden, however long it
 *   was out of range (rescuer walked away, app in the background).
 *
 * Otherwise (heard only through a pod, which does not pass the session on, or
 * from a citizen app too old to send one): the citizen's phone stops its beacon
 * once it learns the SOS was closed, so a beacon gone for BEACON_GAP_MS and
 * then heard again is a new SOS. A mark not heard yet counts from when it was
 * made, or from `since` (when this app run started) if later: before then
 * nobody was listening.
 *
 * `watch` (mark key to BeaconWatch) is updated in place for the beacons heard
 * now, not for marks that end, so calling twice gives the same answer.
 */
export function marksEndedByBeacon(
  resolved: ResolvedSos[],
  heard: SosRef[],
  watch: Map<string, BeaconWatch>,
  since: number,
  now: number,
): ResolvedSos[] {
  const beaconOnly = heard.filter((sos) => !str(sos.serverSosId));
  const ended: ResolvedSos[] = [];
  for (const mark of resolved) {
    if (!fresh(mark, now, SOS_RESOLVED_TTL_MS)) continue;
    const matching = beaconOnly.filter((sos) => markMatches(mark, sos));
    if (!matching.length) continue;
    const key = markKey(mark);
    const seen = watch.get(key);
    const sessions = matching.map((sos) => sos.beaconSession).filter(isBeaconSession);
    const known = mark.beaconSession ?? seen?.session ?? null;
    if (known !== null && sessions.length) {
      if (sessions.some((session) => session !== known)) ended.push(mark);
      else watch.set(key, { at: now, session: known });
      continue;
    }
    const prev = seen?.at ?? Math.max(mark.at, since);
    // An ended mark keeps its old time, so a second look gives the same answer.
    if (now - prev >= BEACON_GAP_MS) ended.push(mark);
    else watch.set(key, { at: now, session: known ?? sessions[0] ?? null });
  }
  return ended;
}

/** The newest status the rescuer set on this SOS, or null. */
export function findSosStatus(sos: SosRef, marks: SosStatusMark[], now: number): string | null {
  let best: SosStatusMark | null = null;
  for (const m of marks) {
    if (!fresh(m, now, SOS_STATUS_TTL_MS) || !markMatches(m, sos)) continue;
    if (!best || m.at >= best.at) best = m;
  }
  return best ? best.status : null;
}

/** Drops marks past their age (and keeps the newest `SOS_MARKS_MAX`). */
export function pruneMarks<T extends ResolvedSos>(list: T[], now: number, ttl: number): T[] {
  const kept = list.filter((m) => fresh(m, now, ttl));
  return kept.length > SOS_MARKS_MAX ? kept.slice(kept.length - SOS_MARKS_MAX) : kept;
}

/** Records an SOS as closed; any status set on it is no longer needed. */
export function addResolved(list: ResolvedSos[], sos: SosRef, now: number): ResolvedSos[] {
  return pruneMarks([...list, markFor(sos, now)], now, SOS_RESOLVED_TTL_MS);
}

/** Which "safe" mark a log was about: its entry id and when it was made. */
export interface MarkRef {
  entryId: string;
  at: number;
}

/**
 * Applies the server's answer to a Safe log (`sos_resolved`) to the mark the
 * log made. Ids closed: the mark now names the first one, so it hides that SOS
 * and no namesake. None closed (no single match, or already closed): the mark
 * goes, so an SOS still open shows again. No answer (an older server): no change.
 */
export function applySosAnswer(
  list: ResolvedSos[],
  ref: MarkRef,
  resolvedIds: string[] | null,
): ResolvedSos[] {
  if (!resolvedIds) return list;
  const isRef = (m: ResolvedSos) => m.entryId === ref.entryId && m.at === ref.at;
  if (!list.some(isRef)) return list;
  if (resolvedIds.length === 0) return list.filter((m) => !isRef(m));
  return list.map((m) => (isRef(m) ? { ...m, sosId: resolvedIds[0] } : m));
}

/** Sets the status of an SOS, replacing an earlier one for the same entry. */
export function setSosStatus(list: SosStatusMark[], sos: SosRef, status: string, now: number): SosStatusMark[] {
  const mark = markFor(sos, now);
  const rest = list.filter((m) => !(m.entryId === mark.entryId || (mark.sosId !== null && m.sosId === mark.sosId)));
  return pruneMarks([...rest, { ...mark, status }], now, SOS_STATUS_TTL_MS);
}

/** Removes every status mark about this SOS. */
export function clearSosStatus(list: SosStatusMark[], sos: SosRef): SosStatusMark[] {
  return list.filter((m) => !markMatches(m, sos));
}

function parseMark(raw: unknown): ResolvedSos | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.entryId !== 'string' || !m.entryId) return null;
  if (typeof m.at !== 'number' || !Number.isFinite(m.at)) return null;
  return {
    entryId: m.entryId,
    sosId: str(m.sosId),
    matchName: str(m.matchName),
    matchType: str(m.matchType),
    at: m.at,
    ...(isBeaconSession(m.beaconSession) ? { beaconSession: m.beaconSession } : {}),
  };
}

/** The stored closed-SOS list, skipping anything damaged. */
export function parseResolved(raw: unknown): ResolvedSos[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(parseMark).filter((m): m is ResolvedSos => m !== null);
}

/** The stored status list, skipping anything damaged. */
export function parseStatusMarks(raw: unknown): SosStatusMark[] {
  if (!Array.isArray(raw)) return [];
  const out: SosStatusMark[] = [];
  for (const item of raw) {
    const mark = parseMark(item);
    const status = item && typeof item === 'object' ? (item as Record<string, unknown>).status : null;
    if (mark && typeof status === 'string' && status && status !== 'safe') out.push({ ...mark, status });
  }
  return out;
}

/** Words for a situation: an unchecked SOS reads "SOS · NOT CHECKED". */
export function situationLabel(situation: string | null | undefined): string {
  if (!situation) return '';
  return situation === UNCHECKED_SOS ? 'SOS · NOT CHECKED' : situation.toUpperCase();
}

/** A victim the status is recorded for: a live SOS or a victim logged on this phone. */
export interface StatusVictim extends SosRef {
  label: string;
  isLive?: boolean;
  disasterType?: string | null;
  lat?: number | null;
  lng?: number | null;
  hasGpsFix?: boolean;
}

/**
 * The victim_update log for a status the rescuer set. A server SOS carries
 * `sos_id`; a pod or Bluetooth-only SOS carries its name and type so the
 * server can find the open SOS; a victim logged on this phone carries neither.
 * Position: the SOS pin when it has a GPS fix, else the rescuer's GPS.
 */
export function buildVictimStatusPayload(
  victim: StatusVictim,
  status: string,
  rescuer: { lat: number; lng: number } | null,
  extra: { notes?: string; disasterType?: string } = {},
): RescuerLogPayload {
  const name = victim.matchName || victim.label;
  const disaster = extra.disasterType || victim.disasterType || '';
  const notes = extra.notes?.trim() || '';
  const pin = isNavigableVictim(victim) ? { lat: victim.lat as number, lng: victim.lng as number } : null;
  const at = pin ?? (rescuer && Number.isFinite(rescuer.lat) && Number.isFinite(rescuer.lng) ? rescuer : null);

  let message = `Victim status update for ${name} · Status: ${status.toUpperCase()}`;
  if (disaster) message += ` · Disaster Area: ${disaster.toUpperCase()}`;
  if (notes) message += ` · Note: ${notes}`;

  const payload: RescuerLogPayload = {
    log_type: 'victim_update',
    victim_label: name,
    victim_status: status,
    message,
  };
  if (disaster) payload.disaster_type = disaster;
  if (notes) payload.notes = notes;
  if (at) {
    payload.latitude = at.lat;
    payload.longitude = at.lng;
  }
  if (victim.isLive) {
    if (victim.serverSosId) {
      payload.sos_id = victim.serverSosId;
    } else if (victim.matchName) {
      payload.sos_match_name = victim.matchName;
      if (victim.matchType) payload.sos_match_type = victim.matchType;
    }
  }
  return payload;
}
