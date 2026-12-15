// SOS phones a hardware pod hears, placed at the phone's own GPS. Newer
// phones put their position in the SOS beacon; the pod relays it over LoRa
// and GET /api/telemetry gives it on each pod.victims[] entry (lat, lng,
// accuracy in m, locatedAt). Entries without a position stay off the map.

import { metersPerPixelAtZoom0 } from "./rescuerMarkers";

// Longest SOS name a beacon carries (SOS_NAME_MAX in the app's sosBeacon.ts).
const SOS_BEACON_NAME_MAX = 8;

/** A name as a beacon carries it: no accents, letters/digits only, cut short, lowercase. */
function sosBeaconName(name) {
  if (typeof name !== "string" || !name) return "";
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, SOS_BEACON_NAME_MAX)
    .toLowerCase();
}

/**
 * Same rule as sameSosCitizen() in the backend and the app: one beacon name
 * starts the other, and the SOS types agree when both are known.
 */
export function sameSosCitizen(nameA, typeA, nameB, typeB) {
  const a = sosBeaconName(nameA);
  const b = sosBeaconName(nameB);
  if (!a || !b) return false;
  if (!a.startsWith(b) && !b.startsWith(a)) return false;
  const ta = String(typeA || "").toLowerCase();
  const tb = String(typeB || "").toLowerCase();
  return !ta || !tb || ta === tb;
}

const finiteNumber = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * One entry per located victim across all pods. A phone heard by several
 * pods keeps the freshest position.
 */
export function locatedPodVictims(pods = []) {
  const byKey = new Map();
  pods.forEach((pod) => {
    (Array.isArray(pod.victims) ? pod.victims : []).forEach((v) => {
      if (!finiteNumber(v.lat) || !finiteNumber(v.lng) || (v.lat === 0 && v.lng === 0)) return;
      const locatedMs = Date.parse(v.locatedAt || "");
      if (!Number.isFinite(locatedMs)) return;
      const key = `${sosBeaconName(v.name)}|${String(v.disasterType || "").toLowerCase()}`;
      const prev = byKey.get(key);
      if (prev && prev.locatedMs >= locatedMs) return;
      byKey.set(key, {
        key,
        name: v.name,
        disasterType: v.disasterType || null,
        lat: v.lat,
        lng: v.lng,
        accuracy: finiteNumber(v.accuracy) ? v.accuracy : null,
        locatedMs,
        nodeId: pod.nodeId,
        ownerName: pod.owner?.name || null,
      });
    });
  });
  return [...byKey.values()];
}

/**
 * Pairs located pod victims with open phone SOS alerts that are clearly the
 * same person (exactly one match each way, by sameSosCitizen). For a pair,
 * only the fresher position is shown: the alert keeps its marker and actions,
 * moved to the pod's position when that is newer (`viaPod` set). Victims
 * without a clear match come back in `victims` to get their own marker.
 */
export function mergePodVictimsWithAlerts(alerts = [], victims = []) {
  const open = alerts.filter((a) => a.status !== "resolved");
  const matchesOf = (v) => open.filter((a) => sameSosCitizen(a.name, a.disasterType, v.name, v.disasterType));
  const victimMatches = victims.map((v) => ({ v, matches: matchesOf(v) }));
  const claimCount = new Map();
  victimMatches.forEach(({ matches }) =>
    matches.forEach((a) => claimCount.set(a.id, (claimCount.get(a.id) || 0) + 1))
  );

  const moved = new Map(); // alert id -> victim with a newer position
  const unmatched = [];
  victimMatches.forEach(({ v, matches }) => {
    const alert = matches.length === 1 && claimCount.get(matches[0].id) === 1 ? matches[0] : null;
    if (!alert) {
      unmatched.push(v);
      return;
    }
    const phoneHasFix = Number.isFinite(alert.lat) && Number.isFinite(alert.lng);
    const phoneMs = Date.parse(alert.lastSeenAt || "");
    if (!phoneHasFix || !Number.isFinite(phoneMs) || v.locatedMs > phoneMs) moved.set(alert.id, v);
  });

  if (!moved.size) return { alerts, victims: unmatched };
  return {
    alerts: alerts.map((a) => {
      const v = moved.get(a.id);
      if (!v) return a;
      const hint = `position via pod ${v.nodeId}${v.accuracy !== null ? ` ±${Math.round(v.accuracy)} m` : ""}`;
      return {
        ...a,
        lat: v.lat,
        lng: v.lng,
        latitude: v.lat,
        longitude: v.lng,
        viaPod: v,
        message: a.message ? `${a.message} · ${hint}` : hint,
      };
    }),
    victims: unmatched,
  };
}

/** Accuracy circles for the victims' markers (radius in metres, drawn by a circle layer). */
export function podVictimAccuracyGeoJSON(victims = []) {
  return {
    type: "FeatureCollection",
    features: victims
      .filter((v) => v.accuracy !== null && v.accuracy > 0)
      .map((v) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [v.lng, v.lat] },
        properties: { color: "#dc2626", radiusZ0: v.accuracy / metersPerPixelAtZoom0(v.lat) },
      })),
  };
}
