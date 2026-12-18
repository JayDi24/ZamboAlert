// Backup calls: a rescuer asking other rescuers to come and help
// (GET /api/backup-calls). A call of kind "sos" is a rescuer SOS: the rescuer
// is trapped or hurt; it has no people count, never fills up and comes first.
// Everything the dashboard decides about them that
// needs no browser: merging poll results, labels, the order of the "Send
// rescuer" picker, and where a responder's route line goes.
//
// Kept free of browser imports so `npm test` can run it.
import { reportTimeMs } from "./fieldVictims.js";
import { distanceM, formatRange } from "./loraRange.js";
import { hasDispatch } from "./rescuerTargets.js";

export const BACKUP_REASONS = {
  people: "More people",
  medical: "Medical help",
  equipment: "Equipment",
  transport: "Transport",
};

// The caller's own rescuer marker this close to the call counts as the same
// spot: the backup marker then rings it instead of sitting on top of it. Wide
// enough for the two positions coming from polls up to 3 s apart.
export const SAME_SPOT_M = 50;

// Number(null) is 0, so a missing coordinate must not go through Number().
function toNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** { lat, lng } as numbers, or null unless both are there. */
export function positionOf(source, latKey = "lat", lngKey = "lng") {
  const lat = toNum(source?.[latKey]);
  const lng = toNum(source?.[lngKey]);
  return lat === null || lng === null ? null : { lat, lng };
}

// ---- Poll results ----------------------------------------------------------

const isOpenCall = (call) => Boolean(call && call.id && call.caller && call.status !== "closed");

/** A rescuer SOS (trapped or hurt), not a call for backup. */
export const isRescuerSos = (call) => call?.kind === "sos";

/** Open calls of a server answer, rescuer SOS first, then newest first; anything malformed is left out. */
export function openCalls(calls) {
  return (Array.isArray(calls) ? calls : [])
    .filter(isOpenCall)
    .map((call) => ({ ...call, responders: Array.isArray(call.responders) ? call.responders : [] }))
    .sort(
      (a, b) =>
        Number(isRescuerSos(b)) - Number(isRescuerSos(a)) ||
        (reportTimeMs(b.createdAt) || 0) - (reportTimeMs(a.createdAt) || 0),
    );
}

const keepIfSame = (previous, next) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next);

/**
 * The list after one poll. `result` is { status, body }, or null when the
 * server could not be reached. A 404 means a backend without backup calls: no
 * calls known. Any other failure keeps the last list. The same array comes
 * back when nothing changed, so the map is not redrawn every 3 s.
 */
export function callsAfterPoll(previous, result) {
  if (result?.status === 404) return previous.length ? [] : previous;
  if (!result || result.status !== 200 || !Array.isArray(result.body?.calls)) return previous;
  return keepIfSame(previous, openCalls(result.body.calls));
}

/** The list after the server answered an action (send, close) with the updated call. */
export function callsAfterAction(previous, call) {
  if (!call?.id) return previous;
  const others = previous.filter((c) => c.id !== call.id);
  return keepIfSame(previous, openCalls([...others, call]));
}

const REFUSALS = {
  own_call: "This rescuer made the call.",
  closed: "This backup call is already closed.",
  has_open_call: "This rescuer has an open backup call of their own.",
  not_approved: "This rescuer is not approved yet.",
};

/** Why the server refused an action: its own words when it sent any. */
export function backupErrorText(status, body, fallback) {
  return body?.message || REFUSALS[body?.code] || `${fallback} (${status}).`;
}

// ---- Labels ----------------------------------------------------------------

export function callerName(call) {
  return String(call?.caller?.name ?? "").trim() || `Rescuer ${call?.caller?.rescuerId ?? "?"}`;
}

export function responderName(responder) {
  return String(responder?.name ?? "").trim() || `Rescuer ${responder?.rescuerId ?? "?"}`;
}

export function reasonLabel(reason) {
  if (reason === "sos") return "Rescuer SOS: trapped or hurt";
  return BACKUP_REASONS[reason] || String(reason || "Reason not given");
}

/**
 * "1 of 2 coming": everyone who answered, also those who have already arrived.
 * A rescuer SOS has no count: "Nobody coming yet", "2 coming".
 */
export function comingLabel(call) {
  const coming = call?.responders?.length ?? 0;
  if (isRescuerSos(call)) return coming ? `${coming} coming` : "Nobody coming yet";
  return `${coming} of ${call?.peopleNeeded ?? 1} coming`;
}

/** "open 6 min", "open 1 h 5 min". */
export function openForLabel(createdAt, nowMs) {
  const ms = reportTimeMs(createdAt);
  if (!Number.isFinite(ms)) return "open, time unknown";
  const minutes = Math.floor(Math.max(0, nowMs - ms) / 60000);
  if (minutes < 1) return "open less than 1 min";
  if (minutes < 60) return `open ${minutes} min`;
  const rest = minutes % 60;
  return `open ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

const clock = (iso) => {
  const ms = reportTimeMs(iso);
  if (!Number.isFinite(ms)) return "unknown time";
  return new Date(ms).toLocaleTimeString("en-PH", { hour: "2-digit", minute: "2-digit", hour12: false });
};

/** Map popup of a call, as the text lines of rescuerMarkers.js (names and notes are never HTML). */
export function backupPopupLines(call) {
  const small = "font-size:9px;opacity:0.8";
  const lines = [
    isRescuerSos(call)
      ? { text: `Rescuer SOS: ${callerName(call)}`, strong: true, style: "color:#b91c1c" }
      : { text: `Backup: ${callerName(call)}`, strong: true, style: "color:#166534" },
    { text: reasonLabel(call.reason) },
  ];
  if (call.note) lines.push({ text: `“${call.note}”`, style: "font-style:italic;max-width:220px;overflow-wrap:anywhere" });
  lines.push({ text: comingLabel(call), style: "font-weight:600" });
  if (!call.caller.online) {
    lines.push({ text: `Caller offline · position from ${clock(call.caller.locatedAt)}`, style: small });
  }
  return lines;
}

// ---- Send rescuer ----------------------------------------------------------

/** What a rescuer is assigned to, for the picker and its confirm text; null when free. */
export function assignmentName(rescuer) {
  if (!hasDispatch(rescuer)) return null;
  return String(rescuer.assignedTargetName || rescuer.assignedTargetId || rescuer.assignedAlert || "another task");
}

/** The other open call this rescuer is on, as { callerName, arrived }, or null. */
function otherCallOf(rescuer, call, calls) {
  for (const other of calls || []) {
    if (other.id === call.id) continue;
    const entry = other.responders.find((r) => String(r.rescuerId) === String(rescuer.dbId));
    if (entry) return { callerName: callerName(other), arrived: entry.state === "arrived" };
  }
  return null;
}

/** What sending this rescuer would take them away from, as a line for the picker; null when free. */
function taskLabel(rescuer, call, calls) {
  const target = assignmentName(rescuer);
  if (target !== null) return `Assigned to ${target}`;
  const other = otherCallOf(rescuer, call, calls);
  if (!other) return null;
  return `${other.arrived ? "Backing up" : "Going to back up"} ${other.callerName}`;
}

/**
 * Text to confirm before a rescuer who is assigned, or on another open call,
 * is sent to `call`; null when nothing needs confirming. `calls` is every
 * open call. The server never has a rescuer on both; the assignment wins.
 */
export function sendConfirmText(rescuer, call, calls) {
  const target = assignmentName(rescuer);
  if (target !== null) {
    // A logged victim has no SOS to put back in the queue.
    const effect = rescuer.assignedTargetType === "victim"
      ? "Sending them as backup releases them from that victim."
      : "Sending them as backup puts that SOS back in the queue.";
    return `${rescuer.name} is assigned to ${target}. ${effect}`;
  }
  const other = otherCallOf(rescuer, call, calls);
  if (!other) return null;
  const doing = other.arrived ? "is backing up" : "is going to back up";
  return `${rescuer.name} ${doing} ${other.callerName}. Sending them here takes them off that call.`;
}

/**
 * Rescuers an official can send to `call`: approved, not on it yet, and
 * without an open call of their own (the server refuses those). `calls` is
 * every open call. Online and free first, then nearest; those without a
 * position last. Each is { rescuer, distanceM, distanceLabel, online, task }.
 */
export function backupCandidates(call, rescuers, calls) {
  const taken = new Set(
    [call, ...(calls || [])].map((c) => c.caller?.rescuerId).concat(call.responders.map((r) => r.rescuerId)).map(String),
  );
  const from = positionOf(call.caller);
  return (rescuers || [])
    .filter((r) => r && r.dbId !== null && r.dbId !== undefined && r.isVerified && !taken.has(String(r.dbId)))
    .map((rescuer) => {
      const at = positionOf(rescuer, "latNum", "lngNum");
      const meters = at && from ? distanceM(from.lat, from.lng, at.lat, at.lng) : null;
      const online = rescuer.online === true;
      const task = taskLabel(rescuer, call, calls);
      return {
        rescuer,
        online,
        task,
        distanceM: meters,
        distanceLabel: !at ? "position unknown" : meters === null ? "distance unknown" : `${formatRange(meters)} away`,
        rank: !at ? 1 : 0,
        ready: online && task === null ? 0 : 1,
      };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.ready - b.ready ||
        (a.distanceM ?? 0) - (b.distanceM ?? 0) ||
        String(a.rescuer.name).localeCompare(String(b.rescuer.name)),
    )
    .map(({ rank, ready, ...candidate }) => candidate);
}

// ---- Map -------------------------------------------------------------------

/**
 * Where each online responder who is on their way is going: Map of rescuer
 * key (String(rescuerId)) to { callId, lat, lng }, lat/lng null when the
 * caller has no position. A dashboard dispatch wins, so dispatched rescuers
 * are left out.
 */
export function backupTargets(calls, rescuers) {
  const dispatched = new Set((rescuers || []).filter(hasDispatch).map((r) => String(r.dbId)));
  const byKey = new Map();
  (calls || []).forEach((call) => {
    const at = positionOf(call.caller);
    call.responders.forEach((r) => {
      const key = String(r.rescuerId);
      if (r.state !== "coming" || !r.online || dispatched.has(key) || byKey.has(key)) return;
      byKey.set(key, { callId: call.id, lat: at?.lat ?? null, lng: at?.lng ?? null });
    });
  });
  return byKey;
}

/** The SOS picks that still count: going to a backup call wins over the SOS picked on the phone. */
export function picksWithoutBackup(pickedSos, targets) {
  if (![...pickedSos.keys()].some((key) => targets.has(key))) return pickedSos;
  return new Map([...pickedSos].filter(([key]) => !targets.has(key)));
}

/** The caller's own marker (a unit of buildRescuerUnits) when it stands at the call's position, else null. */
export function callerUnitAtSpot(call, units) {
  const at = positionOf(call.caller);
  const unit = at && (units || []).find((u) => u.key === String(call.caller.rescuerId));
  return unit && distanceM(at.lat, at.lng, unit.lat, unit.lng) <= SAME_SPOT_M ? unit : null;
}
