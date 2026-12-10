// Victims a rescuer logged from the field: rescuer_reports rows with
// log_type "victim_update" (GET /api/logs/rescuer), folded into one entry per
// victim. The newest report gives the status; the newest report that carried
// the phone's GPS gives the map position.

// Same colors as the rescuer app (src/rescuer/assets/displayConfig.ts). Each
// status also has its own glyph and label, so it never relies on color alone.
export const FIELD_VICTIM_STATUS = {
  trapped: { label: "Trapped", color: "#dc2626", glyph: "!", rank: 0 },
  "lost or unable to move": { label: "Lost / can't move", color: "#475569", glyph: "?", rank: 1 },
  injured: { label: "Injured", color: "#d97706", glyph: "+", rank: 2 },
  safe: { label: "Safe", color: "#15803d", glyph: "✓", rank: 3 },
};

const UNKNOWN_STATUS = { label: "Unknown", color: "#64748b", glyph: "•", rank: 4 };

export function fieldVictimStatus(status) {
  return FIELD_VICTIM_STATUS[String(status || "").trim().toLowerCase()] || UNKNOWN_STATUS;
}

// The backend stores UTC as "YYYY-MM-DD HH:MM:SS"; an ISO string also works.
export function reportTimeMs(createdAt) {
  if (!createdAt) return NaN;
  const s = String(createdAt);
  const iso = s.includes("T") ? s : `${s.replace(" ", "T")}Z`;
  return Date.parse(iso);
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * One entry per victim label (case-insensitive), most urgent first.
 * Entries without any GPS fix are kept (hasLocation: false) so a list can
 * still show them; the map skips them.
 */
export function latestFieldVictims(reports = []) {
  const byLabel = new Map();
  const ordered = reports
    .filter((r) => r && r.log_type === "victim_update" && String(r.victim_label || "").trim())
    .map((r) => ({ r, t: reportTimeMs(r.created_at) }))
    // Oldest first, so each later report overwrites the one before it.
    .sort((a, b) => (a.t || 0) - (b.t || 0) || (Number(a.r.id) || 0) - (Number(b.r.id) || 0));

  ordered.forEach(({ r, t }) => {
    const label = String(r.victim_label).trim().toUpperCase();
    const prev = byLabel.get(label);
    const lat = finiteOrNull(r.latitude);
    const lng = finiteOrNull(r.longitude);
    const hasFix = lat !== null && lng !== null && !(lat === 0 && lng === 0);
    byLabel.set(label, {
      key: label,
      label,
      status: String(r.victim_status || "").trim().toLowerCase() || prev?.status || "",
      disasterType: r.disaster_type || prev?.disasterType || "",
      notes: r.notes || "",
      rescuerName: r.rescuer_name || r.rescuer_email || prev?.rescuerName || "Unknown rescuer",
      updatedAt: r.created_at,
      updatedMs: Number.isFinite(t) ? t : prev?.updatedMs ?? NaN,
      lat: hasFix ? lat : prev?.lat ?? null,
      lng: hasFix ? lng : prev?.lng ?? null,
      hasLocation: hasFix || !!prev?.hasLocation,
      updates: (prev?.updates || 0) + 1,
    });
  });

  return [...byLabel.values()].sort(
    (a, b) =>
      fieldVictimStatus(a.status).rank - fieldVictimStatus(b.status).rank ||
      (b.updatedMs || 0) - (a.updatedMs || 0)
  );
}

/** "just now", "5 min ago", "3 h ago", or a date for older reports. */
export function timeAgo(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return "time unknown";
  const sec = Math.max(0, Math.round((now - ms) / 1000));
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
  return new Date(ms).toLocaleString();
}
