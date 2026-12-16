// The SOS a rescuer picked on the phone themselves (no dispatch from here).
//
// GET /api/rescuers/locations sends `target_sos_id` (kept as `targetSosId` on
// each rescuer) only while the rescuer is online and the phone sent it within
// 90 s. The map draws the same route line as for a dispatched rescuer to that
// SOS, unless the rescuer has a dispatch: the dispatch target wins. An id that
// is not among the SOS alerts shown (closed, or never a server SOS) draws
// nothing. Kept free of browser imports so `npm test` can run it.

const toNum = (value) => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
};

/** True when the dashboard dispatched this rescuer (to an SOS or a victim). */
export function hasDispatch(rescuer) {
  return Boolean(rescuer && (rescuer.assignedAlert || rescuer.assignedTargetType));
}

/** Popup name of an SOS alert: the citizen's name, else its id. */
export function sosLabel(alert) {
  const name = typeof alert?.name === "string" ? alert.name.trim() : "";
  return name || String(alert?.id ?? "");
}

/**
 * The SOS alert this rescuer picked on the phone, as { id, lat, lng, label },
 * or null: no pick, a dispatch (it wins), no such alert, or no position.
 * Ids are compared as strings.
 */
export function pickedSosTarget(rescuer, alerts) {
  if (!rescuer || hasDispatch(rescuer)) return null;
  const id = rescuer.targetSosId;
  if (id === null || id === undefined || id === "") return null;
  const alert = (alerts || []).find((a) => a && a.id !== null && a.id !== undefined && String(a.id) === String(id));
  if (!alert) return null;
  const lat = toNum(alert.lat ?? alert.latitude);
  const lng = toNum(alert.lng ?? alert.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { id: String(alert.id), lat, lng, label: sosLabel(alert) };
}

/** Map of rescuer key (String(dbId)) to the picked SOS (see pickedSosTarget), for rescuers that have one. */
export function pickedSosTargets(rescuers, alerts) {
  const byKey = new Map();
  (rescuers || []).forEach((r) => {
    if (r?.dbId === null || r?.dbId === undefined) return;
    const target = pickedSosTarget(r, alerts);
    if (target) byKey.set(String(r.dbId), target);
  });
  return byKey;
}
