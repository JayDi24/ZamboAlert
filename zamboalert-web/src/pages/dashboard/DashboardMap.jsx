import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import {
  Layers,
  Minus,
  Plus,
  RefreshCw,
  Signal,
  LifeBuoy,
  Compass,
  Box,
  RadioTower,
  X,
  ImageOff,
  CameraOff,
  UserRound,
} from "lucide-react";
import { FIELD_VICTIM_STATUS, fieldVictimStatus, latestFieldVictims, timeAgo } from "./fieldVictims";
import { useSosPhoto } from "./useSosPhoto";
import { CITIZEN_APP_GATEWAY_ID, TUMAGA_BUILDINGS, formatAlertLocation, parseCoordinate, signalBars } from "./dashboardData";
import {
  GATEWAY_RANGE_LABEL,
  GATEWAY_RANGE_M,
  GATEWAY_RANGE_MAX_M,
  POD_RANGE_M,
  distanceM,
  formatRange,
  radioSummary,
} from "./loraRange";
import { DRIFT_THRESHOLD_M, useSteadyPodPositions } from "./podDriftFilter";
import { MapPlaceSearch } from "./MapPlaceSearch";
import { offlineMapStyle, styleHasGlyphs } from "./offlineMapStyle";
import {
  ACCURACY_SOURCE_ID,
  ROUTES_SOURCE_ID,
  ROUTE_CASING_COLOR,
  ROUTE_LINE_COLOR,
  RescuerMarkerLayer,
  buildRescuerUnits,
  describeSosCaller,
  metersPerPixelAtZoom0,
  podHasSos,
  podIsCombined,
  podSosCallerLines,
  popupLineNode,
} from "./rescuerMarkers";
import { pickedSosTargets } from "./rescuerTargets";
import { backupTargets, picksWithoutBackup } from "./backupCalls";
import { BACKUP_COLOR, BackupMarkerLayer } from "./backupMarkers";
import { locatedPodVictims, mergePodVictimsWithAlerts, podVictimAccuracyGeoJSON } from "./podVictims";

// Pod LoRa range rings: a static dashed boundary plus two staggered "ping"
// rings that sweep from the pod out to the edge of its range.
const POD_RANGE_STATIC_LAYERS = ["pod-range-fill", "pod-range-line"];
const POD_RANGE_PULSE_LAYERS = ["pod-range-pulse-a", "pod-range-pulse-b"];
const POD_RANGE_PULSE_MS = 3200;
const POD_RANGE_FRAME_MS = 33; // ~30 fps is smooth enough for a slow ring

const podRangeLabel = `~${formatRange(POD_RANGE_M)}`;

function prefersReducedMotion() {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function podHasFix(pod) {
  return !!pod.fix && Number.isFinite(pod.lat) && Number.isFinite(pod.lng);
}

function podColor() {
  return "#2563eb";
}

// Citizen phone SOS virtual pods (CITIZEN_APP_GATEWAY_ID) are not a real
// device, so they get no gateway marker.

// One entry per LoRa gateway, built from the reports it forwarded. Telemetry
// rows expire after 90 s on the backend, so a gateway is shown only while
// it is actively forwarding.
function getGateways(pods) {
  const byId = new Map();
  pods.forEach((pod) => {
    if (!pod.gatewayId || pod.gatewayId === CITIZEN_APP_GATEWAY_ID) return;
    if (!Number.isFinite(pod.gatewayLat) || !Number.isFinite(pod.gatewayLng)) return;
    const receivedAt = Date.parse(pod.receivedAt) || 0;
    const gw = byId.get(pod.gatewayId) || {
      id: pod.gatewayId,
      lat: pod.gatewayLat,
      lng: pod.gatewayLng,
      lastHeardAt: 0,
      podIds: new Set(),
      locationSet: false,
    };
    gw.podIds.add(pod.nodeId);
    if (receivedAt >= gw.lastHeardAt) {
      gw.lastHeardAt = receivedAt;
      gw.lat = pod.gatewayLat;
      gw.lng = pod.gatewayLng;
      gw.locationSet = pod.gatewayLocationSet === true;
    }
    byId.set(pod.gatewayId, gw);
  });
  // The gateway has no GPS: until an official saves its position in
  // Settings -> Location, it sits at the GATEWAY_LAT/LNG built into its firmware.
  return [...byId.values()].map((gw) => ({ ...gw, isPlaceholder: !gw.locationSet }));
}

// Circle-layer radius for a ring at `progress` (0..1) of the pod's range. It
// doubles per zoom level, so the ring keeps its real-world size at every zoom.
function podPulseRadius(progress) {
  return [
    "interpolate", ["exponential", 2], ["zoom"],
    0, ["*", ["get", "radiusZ0"], progress],
    24, ["*", ["get", "radiusZ0"], progress * 2 ** 24],
  ];
}

// Range polygons (static boundary) and center points (animated rings) for
// every pod with a GPS fix.
function getPodRangeGeoJSON(pods) {
  const features = [];
  pods.filter(podHasFix).forEach((pod) => {
    const color = podColor(pod);
    features.push({
      ...createGeoJSONCircle([pod.lng, pod.lat], POD_RANGE_M, 96),
      properties: { color },
    });
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [pod.lng, pod.lat] },
      properties: { color, radiusZ0: POD_RANGE_M / metersPerPixelAtZoom0(pod.lat) },
    });
  });
  return { type: "FeatureCollection", features };
}

export function SignalBars({ bars, active }) {
  return (
    <span className="inline-flex items-end gap-0.5 h-3">
      {[1, 2, 3, 4].map((b) => (
        <span
          key={b}
          className="w-1 rounded-xs transition-colors"
          style={{
            height: `${b * 3}px`,
            background: b <= bars && active ? "#dc2626" : "#cbd5e1",
          }}
        />
      ))}
    </span>
  );
}

export function PingDot({ active }) {
  return (
    <span className="relative inline-flex h-2 w-2">
      {active && (
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-60" />
      )}
      <span
        className="relative inline-flex rounded-full h-2 w-2"
        style={{ background: active ? "#10b981" : "#94a3b8" }}
      />
    </span>
  );
}

const DISPATCH_LABELS = {
  assigned: "Dispatched",
  accepted: "Accepted",
  arrived: "On scene",
};

/** "Juan Dela Cruz" -> "Juan D."; ids and single words are returned as-is. */
function shortName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

/** Label for an SOS alert badge, e.g. "Accepted · Juan D." for a dispatched alert. */
export function alertStatusLabel(status, dispatchStatus, assignedTo) {
  if (status !== "assigned") return status;
  const label = DISPATCH_LABELS[dispatchStatus] || DISPATCH_LABELS.assigned;
  const who = shortName(assignedTo);
  return who ? `${label} · ${who}` : label;
}

export function StatusBadge({ status, dispatchStatus, assignedTo }) {
  const key = status === "assigned" && dispatchStatus === "arrived" ? "on-scene" : status;
  const cfg = {
    unassigned: "bg-red-50 text-red-700 border-red-200/80 font-bold",
    assigned: "bg-amber-50 text-amber-700 border-amber-200/80 font-bold",
    "on-scene": "bg-teal-50 text-teal-700 border-teal-200/80 font-bold",
    resolved: "bg-emerald-50 text-emerald-700 border-emerald-200/80 font-bold",
  }[key] || "bg-slate-100 text-slate-700 border-slate-200";

  return (
    <span
      className={`text-[10px] font-mono tracking-wider px-2.5 py-0.5 rounded-full uppercase border ${cfg}`}
    >
      {alertStatusLabel(status, dispatchStatus, assignedTo)}
    </span>
  );
}

const RESCUER_STATUS_LABELS = {
  "en-route": "En route",
  "on-scene": "On scene",
};

export const rescuerStatusLabel = (status) => RESCUER_STATUS_LABELS[status] || status;

export function RescuerBadge({ status }) {
  const cfg = {
    available: "bg-emerald-50 text-emerald-700 border-emerald-200/80",
    "en-route": "bg-amber-50 text-amber-700 border-amber-200/80",
    "on-scene": "bg-teal-50 text-teal-700 border-teal-200/80",
    offline: "bg-slate-100 text-slate-500 border-slate-200",
  }[status] || "bg-slate-100 text-slate-700 border-slate-200";

  return (
    <span
      className={`text-[10px] font-mono font-semibold tracking-wider px-2.5 py-0.5 rounded-full uppercase border ${cfg}`}
    >
      {rescuerStatusLabel(status)}
    </span>
  );
}

function getBuildingColor(type) {
  if (type === "gov") return "#0284c7";     // Sky Blue
  if (type === "medical") return "#dc2626"; // Alert Red
  if (type === "school") return "#d97706";  // Amber Gold
  if (type === "court") return "#059669";   // Emerald Green
  if (type === "chapel") return "#7c3aed";  // Violet
  if (type === "comm") return "#2563eb";    // Blue Commercial
  return "#64748b";                         // Slate
}

function getBuildingBorderColor(type) {
  if (type === "gov") return "#0284c7";
  if (type === "medical") return "#dc2626";
  if (type === "school" || type === "court") return "#d97706";
  if (type === "chapel") return "#7c3aed";
  return "#475569";
}

function getBuildingSvgIcon(type) {
  if (type === "gov") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M3 10h18M5 10v11M19 10v11M9 10v11M15 10v11M4 10l8-7 8 7"/></svg>`;
  }
  if (type === "medical") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M19 10.5h-5.5V5h-3v5.5H5v3h5.5V19h3v-5.5H19v-3z"/></svg>`;
  }
  if (type === "school") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c0 2 2 3 6 3s6-1 6-3v-5"/></svg>`;
  }
  if (type === "court") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.45 1-1 1H4v2h16v-2h-5c-.55 0-1-.45-1-1v-2.34M12 2a4 4 0 0 1 4 4v3H8V6a4 4 0 0 1 4-4z"/></svg>`;
  }
  if (type === "chapel") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M11 2h2v5h5v2h-5v12h-2V9H6V7h5V2z"/></svg>`;
  }
  if (type === "comm") {
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4zM3 6h18M16 10a4 4 0 01-8 0"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`;
}

function getTumagaBuildingsGeoJSON() {
  const features = TUMAGA_BUILDINGS.map((b) => {
    const dLat = (b.d / 2) / 110540;
    const dLng = (b.w / 2) / (111320 * Math.cos((b.lat * Math.PI) / 180));

    const polygon = [
      [b.lng - dLng, b.lat - dLat],
      [b.lng + dLng, b.lat - dLat],
      [b.lng + dLng, b.lat + dLat],
      [b.lng - dLng, b.lat + dLat],
      [b.lng - dLng, b.lat - dLat],
    ];

    return {
      type: "Feature",
      id: b.id,
      geometry: {
        type: "Polygon",
        coordinates: [polygon],
      },
      properties: {
        id: b.id,
        name: b.name,
        type: b.type,
        height: Math.max((b.h || 20) * 1.6, 24),
        base_height: 0,
        color: getBuildingColor(b.type),
        width: b.w,
        depth: b.d,
        orig_h: b.h,
        lat: b.lat,
        lng: b.lng,
      },
    };
  });

  return {
    type: "FeatureCollection",
    features,
  };
}

function createGeoJSONCircle(centerLngLat, radiusInMeters, points = 64) {
  const [lng, lat] = centerLngLat;
  const coords = [];
  const distanceX = radiusInMeters / (111320 * Math.cos((lat * Math.PI) / 180));
  const distanceY = radiusInMeters / 110540;

  for (let i = 0; i <= points; i++) {
    const theta = (i / points) * (2 * Math.PI);
    const x = distanceX * Math.cos(theta);
    const y = distanceY * Math.sin(theta);
    coords.push([lng + x, lat + y]);
  }
  return {
    type: "Feature",
    geometry: {
      type: "Polygon",
      coordinates: [coords],
    },
    properties: { radius: radiusInMeters },
  };
}

// Gateway coverage radar: one range ring around each online gateway, plus a
// label point on the ring's north edge.
const RADAR_COLOR = "#dc2626";
const RADAR_LAYERS = ["radar-fill", "radar-lines", "radar-labels"];

function getGatewayRadarGeoJSON(gateways) {
  const features = [];
  gateways.forEach((gw) => {
    features.push({
      ...createGeoJSONCircle([gw.lng, gw.lat], GATEWAY_RANGE_M, 128),
      properties: { color: RADAR_COLOR },
    });
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [gw.lng, gw.lat + GATEWAY_RANGE_M / 110540] },
      properties: { color: RADAR_COLOR, label: `Gateway range ~${GATEWAY_RANGE_LABEL}` },
    });
  });
  return { type: "FeatureCollection", features };
}

// [[west, south], [east, north]] around a gateway's range ring.
function getGatewayRadarBounds(gw) {
  const edgeM = GATEWAY_RANGE_M;
  const dLat = edgeM / 110540;
  const dLng = edgeM / (111320 * Math.cos((gw.lat * Math.PI) / 180));
  return [
    [gw.lng - dLng, gw.lat - dLat],
    [gw.lng + dLng, gw.lat + dLat],
  ];
}

// Gateway popup: what it hears, and for each pod how far away it is, whether
// it is inside the range ring and the measured signal. Carrying a pod away while this is open
// works as a live range walk test.
function fillGatewayPopup(container, gw, pods) {
  const line = (text, style = "") => {
    const div = document.createElement("div");
    div.textContent = text;
    if (style) div.style.cssText = style;
    return div;
  };
  const title = document.createElement("strong");
  title.textContent = `Gateway ${gw.id}`;
  const ageSec = Math.max(0, Math.round((Date.now() - gw.lastHeardAt) / 1000));
  const rows = [
    title,
    line(`Range ~${GATEWAY_RANGE_LABEL} (pods at ${radioSummary()})`, "color:#64748b;margin-top:2px"),
  ];

  const heard = pods
    .filter((p) => p.gatewayId === gw.id)
    .sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId)));
  rows.push(line(`Hearing ${heard.length} pod${heard.length === 1 ? "" : "s"}:`, "color:#64748b;margin-top:2px"));
  heard.forEach((p) => {
    const rssi = Number.isFinite(p.loraRssi) ? `RSSI ${p.loraRssi} dBm` : "RSSI ?";
    if (!podHasFix(p)) {
      rows.push(line(`${p.nodeId} · no GPS fix · ${rssi}`));
      return;
    }
    const meters = distanceM(gw.lat, gw.lng, p.lat, p.lng);
    const where = meters <= GATEWAY_RANGE_MAX_M ? "In range" : "Beyond range";
    rows.push(line(`${p.nodeId} · ${formatRange(meters)} · ${where} · ${rssi}`));
  });
  rows.push(line(`Last packet ${ageSec}s ago`, "color:#64748b"));

  if (gw.isPlaceholder) {
    rows.push(
      line(
        "Position built into the gateway firmware, not its real spot. Set it in Settings → Location.",
        "color:#b45309;font-weight:600;margin-top:2px"
      )
    );
  }
  container.replaceChildren(...rows);
}

// Small grey notice used in place of a photo that is missing or failed to load.
function PhotoNotice({ icon: Icon, children, className = "" }) {
  return (
    <div className={`h-10 bg-slate-100 text-slate-500 text-[11px] flex items-center justify-center gap-1.5 ${className}`}>
      <Icon size={14} aria-hidden="true" />
      {children}
    </div>
  );
}

// Preview shown while the pointer is over an SOS marker. It ignores the
// pointer (see the hover popup below), so it carries no actions.
function SosHoverCard({ alert }) {
  const photo = useSosPhoto(alert.id, alert.hasPhoto, alert.photoAt);
  return (
    <div className="w-60 font-sans text-xs text-slate-700 overflow-hidden">
      {photo.state === "loading" && <div className="w-full h-40 rounded-t bg-slate-100 animate-pulse" />}
      {photo.state === "ready" && (
        <img src={photo.url} alt={`Photo sent by ${alert.name}`} className="block w-full h-40 object-cover rounded-t" />
      )}
      {photo.state === "error" && (
        <PhotoNotice icon={ImageOff} className="rounded-t">Photo unavailable</PhotoNotice>
      )}
      {photo.state === "none" && (
        <PhotoNotice icon={CameraOff} className="rounded-t">No photo sent</PhotoNotice>
      )}
      <div className="p-3">
        <div className="font-mono font-bold text-red-700 break-all">{alert.id}</div>
        <div className="text-sm font-bold text-slate-900 break-words">{alert.name}</div>
        <div className="text-[11px] text-slate-500">
          {alert.zone} · {alert.time}
        </div>
        <div className="mt-2">
          <StatusBadge status={alert.status} dispatchStatus={alert.dispatchStatus} assignedTo={alert.assignedTo} />
        </div>
        <div className="text-[10px] text-slate-400 mt-2">Click the marker for actions</div>
      </div>
    </div>
  );
}

// Photo block for the click popup (touch screens can't hover). Nothing when
// the citizen sent no photo; the loaded photo opens full size in a new tab.
function SosCardPhoto({ alert }) {
  const photo = useSosPhoto(alert.id, alert.hasPhoto, alert.photoAt);
  if (photo.state === "none") return null;
  if (photo.state === "loading") return <div className="w-full h-36 rounded-lg mb-2 bg-slate-100 animate-pulse" />;
  if (photo.state === "error") {
    return <PhotoNotice icon={ImageOff} className="rounded-lg mb-2">Photo unavailable</PhotoNotice>;
  }
  return (
    <button
      type="button"
      onClick={() => window.open(photo.url, "_blank", "noopener")}
      aria-label="Open full photo"
      className="block w-full mb-2 cursor-pointer"
    >
      <img src={photo.url} alt={`Photo sent by ${alert.name}`} className="block w-full h-36 object-cover rounded-lg" />
    </button>
  );
}

// Popup body for the selected SOS marker: details plus the next action.
function SosCard({ alert, onDispatch, onResolve, onClose }) {
  return (
    <div className="w-60 p-3 font-sans text-xs text-slate-700">
      <SosCardPhoto alert={alert} />
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono font-bold text-red-700 break-all">{alert.id}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close SOS details"
          className="-mt-2 -mr-2 min-h-[48px] min-w-[48px] flex items-center justify-center text-slate-500 hover:text-slate-900 cursor-pointer shrink-0"
        >
          <X size={16} />
        </button>
      </div>
      <div className="text-sm font-bold text-slate-900 break-words">{alert.name}</div>
      <div className="text-[11px] text-slate-500 mt-0.5">
        {alert.zone} · {alert.time}
      </div>
      <div className="text-[11px] text-slate-500 font-mono">{formatAlertLocation(alert)}</div>
      {alert.message && <div className="text-[11px] text-slate-600 italic mt-1.5">“{alert.message}”</div>}
      <div className="mt-2">
        <StatusBadge status={alert.status} dispatchStatus={alert.dispatchStatus} assignedTo={alert.assignedTo} />
      </div>
      {alert.status === "unassigned" ? (
        <button
          type="button"
          onClick={() => onDispatch?.(alert)}
          className="mt-3 w-full min-h-[48px] bg-red-700 hover:bg-red-800 text-white font-bold text-xs uppercase tracking-wider rounded-lg transition-colors cursor-pointer"
        >
          Dispatch Unit
        </button>
      ) : (
        <button
          type="button"
          onClick={() => onResolve?.(alert.id)}
          className="mt-3 w-full min-h-[48px] bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs uppercase tracking-wider rounded-lg transition-colors cursor-pointer"
        >
          Mark Resolved
        </button>
      )}
    </div>
  );
}

// Popup body for the selected victim marker: details plus rescuer dispatch.
function VictimCard({ victim, rescuers, onDispatch, onClose }) {
  const assigned = rescuers.find(
    (r) =>
      (r.status === "en-route" || r.status === "on-scene") &&
      r.assignedTargetType === "victim" &&
      String(r.assignedTargetId) === String(victim.id)
  );
  const available = rescuers.filter((r) => r.isVerified && r.status === "available");
  const [choice, setChoice] = useState(() => available[0]?.id ?? "");
  // If the chosen rescuer stops being available, ask again rather than switching silently.
  const rescuerId = available.some((r) => r.id === choice) ? choice : "";

  return (
    <div className="w-64 max-h-[60vh] overflow-y-auto custom-scrollbar p-3 font-sans text-xs text-slate-800">
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5 mb-2">
        <span className="font-bold text-slate-900">VICTIM LOG</span>
        <span className="ml-auto text-[10px] font-mono bg-slate-100 px-1.5 py-0.5 rounded text-slate-600">
          VIC-{victim.id}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close victim details"
          className="-my-2 -mr-2 min-h-[48px] min-w-[48px] flex items-center justify-center text-slate-500 hover:text-slate-900 cursor-pointer shrink-0"
        >
          <X size={16} />
        </button>
      </div>
      <div className="space-y-1 mb-3 text-[11px] break-words">
        <div><strong>Name:</strong> {victim.victim_name}</div>
        <div><strong>Status:</strong> <span className="font-bold text-red-700 uppercase">{victim.status}</span></div>
        <div><strong>Disaster:</strong> <span className="font-semibold text-slate-700">{victim.disaster_type || "Unknown"}</span></div>
        <div><strong>Age / Gender:</strong> {victim.age || "--"} / {victim.gender || "--"}</div>
        <div><strong>Injury:</strong> <span className="italic text-slate-600">{victim.injury_details || "None listed"}</span></div>
      </div>
      <div className="border-t border-slate-100 pt-2 flex flex-col gap-1.5">
        {assigned ? (
          <div className="text-[10px] text-emerald-700 font-bold bg-emerald-50 p-1.5 border border-emerald-200 rounded-lg text-center">
            Dispatched: {assigned.name}
          </div>
        ) : (
          <>
            <label htmlFor={`popup-select-${victim.id}`} className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              Assign Rescuer Unit
            </label>
            <select
              id={`popup-select-${victim.id}`}
              value={rescuerId}
              onChange={(event) => setChoice(event.target.value)}
              className="w-full min-h-[48px] text-xs p-2 border border-slate-200 rounded-lg bg-slate-50 text-slate-800 outline-none"
            >
              {rescuerId === "" && (
                <option value="">{available.length === 0 ? "No rescuers available" : "Select a rescuer"}</option>
              )}
              {available.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
            <button
              type="button"
              disabled={rescuerId === ""}
              onClick={() => onDispatch(rescuerId)}
              className="w-full min-h-[48px] mt-1 bg-red-700 hover:bg-red-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-bold text-xs rounded-lg transition-colors uppercase tracking-wider cursor-pointer"
            >
              Dispatch Unit
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// Status chip for a rescuer-logged victim: color plus glyph and words.
export function FieldVictimStatusChip({ status, className = "" }) {
  const cfg = fieldVictimStatus(status);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white ${className}`}
      style={{ background: cfg.color }}
    >
      <span aria-hidden="true" className="font-black">{cfg.glyph}</span>
      {cfg.label}
    </span>
  );
}

// Popup body for a victim a rescuer logged from the field (Log tab in the app).
function FieldVictimCard({ victim, onClose }) {
  const cfg = fieldVictimStatus(victim.status);
  return (
    <div className="w-64 font-sans text-xs text-slate-700 overflow-hidden rounded-lg">
      <div className="h-1.5" style={{ background: cfg.color }} />
      <div className="p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Field victim report</div>
            <div className="text-sm font-extrabold text-slate-900 break-words">{victim.label}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close victim report"
            className="-mt-2 -mr-2 min-h-[48px] min-w-[48px] flex items-center justify-center text-slate-500 hover:text-slate-900 cursor-pointer shrink-0"
          >
            <X size={16} />
          </button>
        </div>
        <FieldVictimStatusChip status={victim.status} className="mt-1" />
        <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
          <dt className="text-slate-400">Logged by</dt>
          <dd className="font-semibold text-slate-800 break-words">{victim.rescuerName}</dd>
          <dt className="text-slate-400">Updated</dt>
          <dd className="text-slate-800">
            {timeAgo(victim.updatedMs)}
            {victim.updates > 1 && <span className="text-slate-400"> · {victim.updates} updates</span>}
          </dd>
          <dt className="text-slate-400">Disaster</dt>
          <dd className="text-slate-800">{victim.disasterType || "Not given"}</dd>
          <dt className="text-slate-400">Position</dt>
          <dd className="font-mono text-slate-600">
            {victim.lat.toFixed(5)}, {victim.lng.toFixed(5)}
          </dd>
        </dl>
        {victim.notes && (
          <p className="mt-2 rounded-md bg-slate-50 border border-slate-100 p-2 text-[11px] italic text-slate-600 break-words">
            “{victim.notes}”
          </p>
        )}
        <p className="mt-2 text-[10px] text-slate-400">Position is the rescuer's phone GPS when the report was logged.</p>
      </div>
    </div>
  );
}

// A popup for the selected item, kept apart from the markers (which are rebuilt
// on every refresh) so it stays open while the data updates. Open while `id`,
// `lat` and `lng` are all set; render its content into the returned node.
// Options: `className` is added to the popup element; `passThrough` makes the
// whole popup ignore the pointer (used by the hover preview, so it never
// steals the hover from the marker beneath it).
function useSelectionPopup(mapRef, id, lat, lng, { className, passThrough = false } = {}) {
  const [node] = useState(() => document.createElement("div"));
  const popupRef = useRef(null);
  const openId = id !== null && lat !== null && lng !== null ? id : null;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || openId === null) return undefined;
    const popup = new mapboxgl.Popup({
      offset: 22,
      anchor: "bottom",
      closeButton: false,
      closeOnClick: false,
      focusAfterOpen: false,
      maxWidth: "none",
      ...(className ? { className } : {}),
    })
      .setLngLat([lng, lat])
      .setDOMContent(node)
      .addTo(map);
    if (passThrough) {
      // mapbox-gl.css sets pointer-events: auto on the content box, so the
      // override goes inline on both the popup and its content.
      const element = popup.getElement();
      element.style.pointerEvents = "none";
      element.querySelector(".mapboxgl-popup-content")?.style.setProperty("pointer-events", "none");
    }
    popupRef.current = popup;
    return () => {
      popup.remove();
      popupRef.current = null;
    };
  }, [openId, node, className, passThrough]);

  useEffect(() => {
    if (openId !== null) popupRef.current?.setLngLat([lng, lat]);
  }, [openId, lat, lng]);

  return openId === null ? null : node;
}

export function TacticalMap({
  alerts: rawAlerts = [],
  rescuers = [],
  casualties = [],
  fieldReports = [],
  pods: rawPods = [],
  selected,
  onSelect,
  selectedCasualtyId,
  onSelectCasualty,
  onDispatchToTarget,
  onRequestDispatch,
  onResolve,
  backupCalls = [],
  backupFocus = null,
  onBackupFocused,
  statusSlot,
  actionSlot,
  backupSlot,
}) {
  // Everything on the map (markers, range rings, gateway distances) uses the
  // steadied positions so indoor GPS wobble doesn't make pods wander.
  const pods = useSteadyPodPositions(rawPods);
  // SOS phones that pods hear, at the GPS their beacon carries. One that is
  // clearly a phone SOS already on the map shows only the fresher position:
  // the SOS marker moves there when the pod's is newer (see podVictims.js).
  const { alerts, victims: podVictims } = useMemo(
    () => mergePodVictimsWithAlerts(rawAlerts, locatedPodVictims(pods)),
    [rawAlerts, pods]
  );
  const podVictimMarkersRef = useRef(new Map()); // victim key -> { marker, el, popupContent }
  const podVictimAccuracyRef = useRef(podVictimAccuracyGeoJSON(podVictims));
  const [is3D, setIs3D] = useState(true);
  // True when the street style could not be downloaded and the built-in
  // offline grid is shown instead (laptop backend with no internet).
  const [offlineMap, setOfflineMap] = useState(false);
  const [pitchAngle, setPitchAngle] = useState(58);
  const [showDetectionWeb, setShowDetectionWeb] = useState(false);
  // Closed by default on smaller screens so it does not cover the map.
  const [isLegendOpen, setIsLegendOpen] = useState(() => window.innerWidth >= 1280);
  const [showPodRange, setShowPodRange] = useState(true);
  const lastFocusRef = useRef(null);

  // Victims rescuers logged from the field, one pin per victim label.
  const fieldVictims = useMemo(
    () => latestFieldVictims(fieldReports).filter((v) => v.hasLocation),
    [fieldReports]
  );
  const [showFieldVictims, setShowFieldVictims] = useState(true);
  const [selectedFieldKey, setSelectedFieldKey] = useState(null);
  const fieldMarkersRef = useRef([]);

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const podMarkersRef = useRef([]);
  // Rescuer (and rescuer + pod) markers, kept across polls; see rescuerMarkers.js.
  const rescuerLayerRef = useRef(null);
  const backupLayerRef = useRef(null); // backup call rings; see backupMarkers.js
  const backupSlotRef = useRef(null);
  const gatewayMarkersRef = useRef(new Map()); // gatewayId -> { marker, popupContent }
  // Read by setup3DLayers, which runs once on style load, after the pods may
  // already have arrived.
  const podRangeDataRef = useRef(getPodRangeGeoJSON(pods));
  const showPodRangeRef = useRef(showPodRange);
  const hasRangePods = pods.some(podHasFix);
  const gateways = getGateways(pods);
  const radarDataRef = useRef(getGatewayRadarGeoJSON(gateways));
  const showDetectionWebRef = useRef(showDetectionWeb);

  const mapboxToken =
    mapboxgl.accessToken = import.meta.env.VITE_MAPBOX_TOKEN;

  const setup3DLayers = useCallback((map) => {
    // 1. Standard Mapbox OSM 3D Buildings
    if (map.getSource("composite") && !map.getLayer("3d-buildings-osm")) {
      const layers = map.getStyle().layers;
      const labelLayerId = layers.find(
        (layer) => layer.type === "symbol" && layer.layout && layer.layout["text-field"]
      )?.id;

      map.addLayer(
        {
          id: "3d-buildings-osm",
          source: "composite",
          "source-layer": "building",
          filter: ["==", "extrude", "true"],
          type: "fill-extrusion",
          minzoom: 14,
          paint: {
            "fill-extrusion-color": "#cbd5e1",
            "fill-extrusion-height": [
              "interpolate",
              ["linear"],
              ["zoom"],
              14,
              0,
              15.05,
              ["get", "height"],
            ],
            "fill-extrusion-base": [
              "interpolate",
              ["linear"],
              ["zoom"],
              14,
              0,
              15.05,
              ["get", "min_height"],
            ],
            "fill-extrusion-opacity": 0.72,
            "fill-extrusion-vertical-gradient": true,
          },
        },
        labelLayerId
      );
    }

    // 2. Custom Tumaga 3D Building Models
    if (!map.getSource("tumaga-buildings-src")) {
      map.addSource("tumaga-buildings-src", {
        type: "geojson",
        data: getTumagaBuildingsGeoJSON(),
      });
    }

    if (!map.getLayer("tumaga-3d-buildings")) {
      map.addLayer({
        id: "tumaga-3d-buildings",
        type: "fill-extrusion",
        source: "tumaga-buildings-src",
        paint: {
          "fill-extrusion-color": ["get", "color"],
          "fill-extrusion-height": ["get", "height"],
          "fill-extrusion-base": ["get", "base_height"],
          "fill-extrusion-opacity": 0.92,
          "fill-extrusion-vertical-gradient": true,
        },
      });

      map.on("click", "tumaga-3d-buildings", (e) => {
        if (!e.features || !e.features[0]) return;
        const p = e.features[0].properties;
        new mapboxgl.Popup({ offset: [0, -10], closeButton: true })
          .setLngLat(e.lngLat)
          .setHTML(`
            <div style="font-family: sans-serif; font-size: 11px; padding: 6px; min-width: 170px;">
              <div style="font-weight: 800; font-size: 12px; color: #0f172a; margin-bottom: 2px;">${p.name}</div>
              <div style="font-size: 9.5px; text-transform: uppercase; font-weight: 700; color: ${p.color}; margin-bottom: 6px;">
                Type: ${p.type} · Tactical 3D Model
              </div>
              <div style="font-size: 10px; color: #475569; border-top: 1px solid #f1f5f9; padding-top: 5px; display: flex; flex-direction: column; gap: 2px;">
                <div>Footprint: <strong>${p.width}m × ${p.depth}m</strong></div>
                <div>Extrusion Height: <strong>${Math.round(p.height)}m</strong></div>
                <div>Coordinates: <strong>${Number(p.lat).toFixed(4)}°N, ${Number(p.lng).toFixed(4)}°E</strong></div>
              </div>
            </div>
          `)
          .addTo(map);
      });

      map.on("mouseenter", "tumaga-3d-buildings", () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", "tumaga-3d-buildings", () => {
        map.getCanvas().style.cursor = "";
      });
    }

    // 3. Gateway coverage radar (data is kept current by the pods effect)
    if (!map.getSource("radar-src")) {
      map.addSource("radar-src", {
        type: "geojson",
        data: radarDataRef.current,
      });
    }

    const radarVisibility = showDetectionWebRef.current ? "visible" : "none";

    if (!map.getLayer("radar-fill")) {
      map.addLayer({
        id: "radar-fill",
        type: "fill",
        source: "radar-src",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": ["get", "color"],
          "fill-opacity": 0.04,
        },
        layout: { visibility: radarVisibility },
      });
    }

    if (!map.getLayer("radar-lines")) {
      map.addLayer({
        id: "radar-lines",
        type: "line",
        source: "radar-src",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "line-color": ["get", "color"],
          "line-width": 1.75,
          "line-dasharray": [3, 3],
          "line-opacity": 0.75,
        },
        layout: { visibility: radarVisibility },
      });
    }

    // The offline style has no glyphs, so it cannot draw these labels.
    if (!map.getLayer("radar-labels") && styleHasGlyphs(map)) {
      map.addLayer({
        id: "radar-labels",
        type: "symbol",
        source: "radar-src",
        filter: ["==", ["geometry-type"], "Point"],
        layout: {
          visibility: radarVisibility,
          "text-field": ["get", "label"],
          "text-font": ["DIN Pro Medium", "Arial Unicode MS Regular"],
          "text-size": 11,
          "text-anchor": "bottom",
          "text-offset": [0, -0.3],
          "text-allow-overlap": true,
          "text-pitch-alignment": "viewport",
        },
        paint: {
          "text-color": ["get", "color"],
          "text-halo-color": "#ffffff",
          "text-halo-width": 1.5,
        },
      });
    }

    // 4. Pod LoRa range rings (data is kept current by the pods effect)
    if (!map.getSource("pod-range-src")) {
      map.addSource("pod-range-src", {
        type: "geojson",
        data: podRangeDataRef.current,
      });
    }

    const rangeVisibility = showPodRangeRef.current ? "visible" : "none";
    const pulseVisibility =
      showPodRangeRef.current && !prefersReducedMotion() ? "visible" : "none";

    if (!map.getLayer("pod-range-fill")) {
      map.addLayer({
        id: "pod-range-fill",
        type: "fill",
        source: "pod-range-src",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": ["get", "color"],
          "fill-opacity": 0.07,
        },
        layout: { visibility: rangeVisibility },
      });
    }

    if (!map.getLayer("pod-range-line")) {
      map.addLayer({
        id: "pod-range-line",
        type: "line",
        source: "pod-range-src",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "line-color": ["get", "color"],
          "line-width": 1.5,
          "line-dasharray": [2, 2],
          "line-opacity": 0.65,
        },
        layout: { visibility: rangeVisibility },
      });
    }

    POD_RANGE_PULSE_LAYERS.forEach((id) => {
      if (map.getLayer(id)) return;
      map.addLayer({
        id,
        type: "circle",
        source: "pod-range-src",
        filter: ["==", ["geometry-type"], "Point"],
        paint: {
          "circle-radius": podPulseRadius(0),
          "circle-color": ["get", "color"],
          "circle-opacity": 0,
          "circle-stroke-color": ["get", "color"],
          "circle-stroke-width": 2,
          "circle-stroke-opacity": 0,
          // Lie flat on the ground and shrink with distance in 3D view.
          "circle-pitch-alignment": "map",
          "circle-pitch-scale": "map",
        },
        layout: { visibility: pulseVisibility },
      });
    });

    // 5. Rescuer GPS accuracy circles (data is kept current by the rescuer marker layer)
    if (!map.getSource(ACCURACY_SOURCE_ID)) {
      map.addSource(ACCURACY_SOURCE_ID, {
        type: "geojson",
        data: rescuerLayerRef.current?.accuracyData() ?? { type: "FeatureCollection", features: [] },
      });
    }

    if (!map.getLayer("rescuer-accuracy")) {
      map.addLayer({
        id: "rescuer-accuracy",
        type: "circle",
        source: ACCURACY_SOURCE_ID,
        paint: {
          // Radius in meters at every zoom (same expression as a full pod range ring).
          "circle-radius": podPulseRadius(1),
          "circle-color": ["get", "color"],
          "circle-opacity": 0.12,
          "circle-stroke-color": ["get", "color"],
          "circle-stroke-width": 1,
          "circle-stroke-opacity": 0.6,
          "circle-pitch-alignment": "map",
          "circle-pitch-scale": "map",
        },
      });
    }

    // 5b. GPS accuracy circles of SOS phones placed by a pod (data kept current by the pod victim effect)
    if (!map.getSource("pod-victim-accuracy-src")) {
      map.addSource("pod-victim-accuracy-src", {
        type: "geojson",
        data: podVictimAccuracyRef.current,
      });
    }

    if (!map.getLayer("pod-victim-accuracy")) {
      map.addLayer({
        id: "pod-victim-accuracy",
        type: "circle",
        source: "pod-victim-accuracy-src",
        paint: {
          "circle-radius": podPulseRadius(1),
          "circle-color": ["get", "color"],
          "circle-opacity": 0.12,
          "circle-stroke-color": ["get", "color"],
          "circle-stroke-width": 1,
          "circle-stroke-opacity": 0.6,
          "circle-pitch-alignment": "map",
          "circle-pitch-scale": "map",
        },
      });
    }

    // 6. Rescuer Dispatch Routes Layer
    if (!map.getSource(ROUTES_SOURCE_ID)) {
      map.addSource(ROUTES_SOURCE_ID, {
        type: "geojson",
        data: rescuerLayerRef.current?.routeData() ?? { type: "FeatureCollection", features: [] },
      });
    }

    // Blue line on a white casing: solid along a walking/road route and for
    // the close-range direct line, dashed only for the straight fallback
    // (kind "straight", see RescuerMarkerLayer.routeData).
    if (!map.getLayer("rescuer-routes-casing")) {
      map.addLayer({
        id: "rescuer-routes-casing",
        type: "line",
        source: ROUTES_SOURCE_ID,
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": ROUTE_CASING_COLOR,
          "line-width": 7,
          "line-opacity": 0.9,
        },
      });
    }

    if (!map.getLayer("rescuer-routes-lines")) {
      map.addLayer({
        id: "rescuer-routes-lines",
        type: "line",
        source: ROUTES_SOURCE_ID,
        filter: ["!=", ["get", "kind"], "straight"],
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": ROUTE_LINE_COLOR,
          "line-width": 4,
          "line-opacity": 0.95,
        },
      });
    }

    if (!map.getLayer("rescuer-routes-dashed")) {
      map.addLayer({
        id: "rescuer-routes-dashed",
        type: "line",
        source: ROUTES_SOURCE_ID,
        filter: ["==", ["get", "kind"], "straight"],
        layout: { "line-join": "round" },
        paint: {
          "line-color": ROUTE_LINE_COLOR,
          "line-width": 4,
          "line-dasharray": [2, 2],
          "line-opacity": 0.95,
        },
      });
    }
  }, []); // runs once on style load; current toggle state comes from refs

  // Initialize Mapbox map with clean vector style (no satellite raster photo)
  useEffect(() => {
    if (!mapContainerRef.current) return;
    mapboxgl.accessToken = mapboxToken;

    const initialPitch = is3D ? 58 : 0;
    const initialBearing = is3D ? -22 : 0;

    // No internet: the street style cannot be downloaded, so start on the
    // built-in grid style. If the browser thinks it is online but the style
    // still fails or hangs, switch to the grid as well.
    const startOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (startOffline) setOfflineMap(true);

    const map = new mapboxgl.Map({
      container: mapContainerRef.current,
      style: startOffline ? offlineMapStyle() : "mapbox://styles/mapbox/streets-v12",
      center: [122.0790, 6.9214],
      zoom: 15.3,
      pitch: initialPitch,
      bearing: initialBearing,
      antialias: true,
      pitchWithRotate: true,
      dragRotate: true,
    });

    mapRef.current = map;

    map.on("pitch", () => {
      setPitchAngle(Math.round(map.getPitch()));
    });

    map.on("style.load", () => {
      setup3DLayers(map);
    });

    let switchedOffline = startOffline;
    const switchToOffline = () => {
      if (switchedOffline || map.isStyleLoaded()) return;
      switchedOffline = true;
      setOfflineMap(true);
      map.setStyle(offlineMapStyle());
    };
    // Errors before the first style load are the style download failing;
    // later ones (a missing tile) are left to Mapbox.
    map.on("error", switchToOffline);
    const styleTimer = setTimeout(switchToOffline, 10000);
    map.once("style.load", () => clearTimeout(styleTimer));

    // Keep the canvas aligned when the container resizes (e.g. sidebar collapse/expand)
    const resizeObserver = new ResizeObserver(() => map.resize());
    resizeObserver.observe(mapContainerRef.current);

    return () => {
      clearTimeout(styleTimer);
      resizeObserver.disconnect();
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, []);

  // Update camera smoothly between 2D Top-Down and 3D Model Perspective
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    map.easeTo({
      pitch: is3D ? 58 : 0,
      bearing: is3D ? -22 : 0,
      duration: 1000,
    });
  }, [is3D]);

  // Update Radar Layer Visibility
  useEffect(() => {
    showDetectionWebRef.current = showDetectionWeb;
    const map = mapRef.current;
    if (!map) return;

    const vis = showDetectionWeb ? "visible" : "none";
    RADAR_LAYERS.forEach((id) => {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", vis);
    });
  }, [showDetectionWeb]);

  // Turning the radar on frames the gateway's whole coverage area, since the
  // default view (Tumaga) may be kilometers away from it.
  const handleToggleRadar = () => {
    const next = !showDetectionWeb;
    setShowDetectionWeb(next);
    const gw = gateways[0];
    if (next && gw && mapRef.current) {
      mapRef.current.fitBounds(getGatewayRadarBounds(gw), {
        padding: 60,
        pitch: is3D ? 45 : 0,
        bearing: is3D ? -22 : 0,
        duration: 1200,
      });
    }
  };

  // Target Focus / Selection
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    let targetCoords = null;

    if (selected) {
      // A resolved SOS has no pin, so there is nothing to fly to.
      const a = alerts.find((x) => x.id === selected && x.status !== "resolved");
      if (a) {
        const lat = parseCoordinate(a.lat || a.latitude);
        const lng = parseCoordinate(a.lng || a.longitude);
        if (lat && lng) targetCoords = [lng, lat];
      }
    } else if (selectedCasualtyId) {
      const c = casualties.find((x) => x.id === selectedCasualtyId);
      if (c) {
        const lat = parseCoordinate(c.latitude || c.lat);
        const lng = parseCoordinate(c.longitude || c.lng);
        if (lat && lng) targetCoords = [lng, lat];
      }
    }

    // The lists refresh every few seconds; fly only when the target itself
    // changes, so the map can still be panned while something is selected.
    const focusKey = targetCoords ? `${selected || selectedCasualtyId}:${targetCoords.join(",")}` : null;
    if (focusKey === lastFocusRef.current) return;
    lastFocusRef.current = focusKey;

    if (targetCoords) {
      map.flyTo({
        center: targetCoords,
        zoom: 16.5,
        pitch: is3D ? 60 : 0,
        speed: 1.2,
        curve: 1.42,
        // Sit the marker below center, leaving room for the popup above it.
        offset: [0, selected ? 90 : 150],
        essential: true,
      });
    }
  }, [selected, selectedCasualtyId, alerts, casualties, is3D]);

  // "Show on map" for a backup call: fly to the caller once, then let go, so
  // the same call can be shown again after the map was panned.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !backupFocus) return;
    // On a narrow map the stacked bars and the backup panel cover the middle:
    // aim for the free part between the panel and the bottom bar instead.
    const area = map.getContainer().getBoundingClientRect();
    const panelBottom = backupSlotRef.current?.getBoundingClientRect().bottom ?? 0;
    const freeMiddle = (panelBottom + area.bottom - 90) / 2;
    const offsetY = area.width < 900 && panelBottom ? freeMiddle - (area.top + area.bottom) / 2 : 0;
    map.flyTo({
      center: [backupFocus.lng, backupFocus.lat],
      zoom: 16.5,
      pitch: is3D ? 60 : 0,
      speed: 1.2,
      curve: 1.42,
      offset: [0, offsetY],
      essential: true,
    });
    onBackupFocused?.();
  }, [backupFocus]);

  const selectedSos = alerts.find((a) => a.id === selected && a.status !== "resolved");
  const sosPopupNode = useSelectionPopup(
    mapRef,
    selectedSos?.id ?? null,
    parseCoordinate(selectedSos?.lat),
    parseCoordinate(selectedSos?.lng),
  );

  // Hover preview for SOS markers. The marker listeners only call the stable
  // setter, so hoveredSosId stays out of the markers effect's dependencies and
  // hovering never rebuilds the markers. Hidden while that alert's click
  // popup is open, and once the alert is gone, resolved, or has no position.
  const [hoveredSosId, setHoveredSosId] = useState(null);
  const hoveredSos =
    hoveredSosId !== null && hoveredSosId !== selected
      ? alerts.find((a) => a.id === hoveredSosId && a.status !== "resolved")
      : undefined;
  const hoverPopupNode = useSelectionPopup(
    mapRef,
    hoveredSos?.id ?? null,
    parseCoordinate(hoveredSos?.lat || hoveredSos?.latitude),
    parseCoordinate(hoveredSos?.lng || hoveredSos?.longitude),
    { className: "sos-hover-popup", passThrough: true },
  );

  const selectedVictim = casualties.find((c) => c.id === selectedCasualtyId);
  const victimPopupNode = useSelectionPopup(
    mapRef,
    selectedVictim?.id ?? null,
    parseCoordinate(selectedVictim?.latitude || selectedVictim?.lat),
    parseCoordinate(selectedVictim?.longitude || selectedVictim?.lng),
  );

  const selectedField = showFieldVictims ? fieldVictims.find((v) => v.key === selectedFieldKey) : undefined;
  const fieldPopupNode = useSelectionPopup(
    mapRef,
    selectedField ? `field:${selectedField.key}` : null,
    selectedField?.lat ?? null,
    selectedField?.lng ?? null,
  );

  // Selecting an SOS or casualty closes the field victim popup (one popup at a time).
  useEffect(() => {
    if (selected || selectedCasualtyId) setSelectedFieldKey(null);
  }, [selected, selectedCasualtyId]);

  // Field victim pins: a teardrop in the status color with the status glyph,
  // plus the victim's label and status in words beneath it.
  useEffect(() => {
    const map = mapRef.current;
    fieldMarkersRef.current.forEach((m) => m.remove());
    fieldMarkersRef.current = [];
    if (!map || !showFieldVictims) return undefined;

    fieldVictims.forEach((v) => {
      const cfg = fieldVictimStatus(v.status);
      const isSel = v.key === selectedFieldKey;
      const el = document.createElement("div");
      el.className = "relative cursor-pointer";
      el.style.cssText = "width:30px;height:30px;";
      el.innerHTML = `
        ${v.status === "trapped" ? `<span class="absolute inset-0 rounded-full motion-safe:animate-ping opacity-60" style="background:${cfg.color}"></span>` : ""}
        <div style="
          position:relative;width:30px;height:30px;
          border-radius:50% 50% 50% 0;transform:rotate(-45deg) ${isSel ? "scale(1.2)" : ""};
          background:${cfg.color};border:2.5px solid #fff;
          box-shadow:0 4px 12px rgba(15,23,42,.35)${isSel ? `,0 0 0 3px ${cfg.color}55` : ""};
          display:flex;align-items:center;justify-content:center;transition:transform .15s;
        ">
          <span style="transform:rotate(45deg);color:#fff;font:900 14px/1 system-ui,sans-serif;">${cfg.glyph}</span>
        </div>
        <span class="absolute left-1/2 -translate-x-1/2 top-[38px] flex flex-col items-center whitespace-nowrap rounded-md bg-white/95 px-1.5 py-0.5 shadow-md border border-slate-200 leading-tight">
          <span data-field-label class="text-[9px] font-extrabold text-slate-900"></span>
          <span class="text-[8px] font-bold uppercase tracking-wider" style="color:${cfg.color}">${cfg.label}</span>
        </span>
      `;
      // The label is typed by a rescuer, so it is set as text, never as HTML.
      el.querySelector("[data-field-label]").textContent = v.label;
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.setAttribute("aria-label", `Victim ${v.label}, ${cfg.label}, logged by ${v.rescuerName}`);

      const open = () => {
        if (selected) onSelect(selected);
        if (selectedCasualtyId) onSelectCasualty?.(selectedCasualtyId);
        setSelectedFieldKey((current) => (current === v.key ? null : v.key));
      };
      el.addEventListener("click", open);
      el.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });

      // The tip of the rotated pin sits ~6 px below the box: lift it onto the spot.
      const marker = new mapboxgl.Marker({ element: el, anchor: "bottom", offset: [0, -6] })
        .setLngLat([v.lng, v.lat])
        .addTo(map);
      fieldMarkersRef.current.push(marker);
    });

    return () => {
      fieldMarkersRef.current.forEach((m) => m.remove());
      fieldMarkersRef.current = [];
    };
  }, [fieldVictims, showFieldVictims, selectedFieldKey, selected, selectedCasualtyId, onSelect, onSelectCasualty]);

  // Render Markers (Buildings, Alerts, Rescuers, Victims) & Dispatch Routes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // Clear existing DOM markers
    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    // 1. Tumaga Building Landmark Badges
    TUMAGA_BUILDINGS.forEach((b) => {
      const el = document.createElement("div");
      el.className = "custom-building-marker cursor-pointer group";
      el.innerHTML = `
        <div style="
          display: flex;
          align-items: center;
          justify-content: center;
          width: 24px;
          height: 24px;
          background-color: ${getBuildingColor(b.type)}25;
          border: 2px solid ${getBuildingBorderColor(b.type)};
          border-radius: 8px;
          box-shadow: 0 4px 10px rgba(0,0,0,0.15);
          color: ${getBuildingBorderColor(b.type)};
          backdrop-filter: blur(4px);
        " class="hover:scale-125 transition-transform bg-white/90">
          ${getBuildingSvgIcon(b.type)}
        </div>
      `;

      const popup = new mapboxgl.Popup({ offset: [0, -14], closeButton: false }).setHTML(`
        <div style="font-family: sans-serif; font-size: 11px; padding: 3px;">
          <strong>${b.name}</strong><br/>
          <span style="font-size: 9px; opacity: 0.8; text-transform: uppercase;">3D Model · ${b.type} (${b.h}m)</span>
        </div>
      `);

      const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
        .setLngLat([b.lng, b.lat])
        .setPopup(popup)
        .addTo(map);

      el.addEventListener("mouseenter", () => marker.togglePopup());
      el.addEventListener("mouseleave", () => marker.togglePopup());
      el.addEventListener("click", () => {
        map.flyTo({ center: [b.lng, b.lat], zoom: 17, pitch: 62, duration: 1000 });
      });

      markersRef.current.push(marker);
    });

    // 2. SOS Distress Alerts. A resolved SOS (citizen safe / rescued) leaves
    // the map; it stays in the alert list.
    alerts.forEach((a) => {
      if (a.status === "resolved") return;
      const lat = parseCoordinate(a.lat || a.latitude);
      const lng = parseCoordinate(a.lng || a.longitude);
      if (lat && lng) {
        const isSel = selected === a.id;
        const isUnassigned = a.status === "unassigned";
        let sosClass;
        if (a.status === "assigned") {
          sosClass = isSel
            ? "scale-125 border-white bg-amber-600 text-white shadow-xl ring-2 ring-amber-400"
            : "bg-amber-500 border-white text-white";
        } else {
          sosClass = isSel
            ? "scale-125 border-white bg-red-900 text-white shadow-xl ring-2 ring-red-500"
            : "bg-red-600 border-white text-white";
        }

        const el = document.createElement("div");
        el.className = "relative flex flex-col items-center justify-center cursor-pointer";
        el.innerHTML = `
          ${isUnassigned ? '<span class="absolute w-9 h-9 rounded-full border-2 border-red-600 animate-ping opacity-75" style="margin-top:-6px;"></span>' : ""}
          <div class="relative flex items-center justify-center w-7 h-7 rounded-full border-2 text-[9px] font-bold font-mono transition-transform shadow-lg ${sosClass}">
            SOS
          </div>
          <span data-sos-name class="absolute top-8 bg-slate-900/90 backdrop-blur-xs text-white text-[9px] px-2 py-0.5 rounded-md border border-slate-700 font-semibold whitespace-nowrap shadow-lg z-50"></span>
        `;
        // The name is typed by a citizen, so it is set as text, never as HTML.
        el.querySelector("[data-sos-name]").textContent = a.name;

        el.addEventListener("click", () => {
          onSelect(a.id);
        });
        // Hover preview: only the stable state setter is used here, so this
        // effect does not depend on (or re-run for) the hovered id.
        el.addEventListener("mouseenter", () => setHoveredSosId(a.id));
        el.addEventListener("mouseleave", () =>
          setHoveredSosId((current) => (current === a.id ? null : current)),
        );

        const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
          .setLngLat([lng, lat])
          .addTo(map);

        markersRef.current.push(marker);
      }
    });

    // 4. Victims / Casualties with Interactive Dispatch Popup
    casualties.forEach((c) => {
      const lat = parseCoordinate(c.latitude || c.lat);
      const lng = parseCoordinate(c.longitude || c.lng);
      if (lat && lng) {
        const isSel = selectedCasualtyId === c.id;
        const statusColors = {
          Injured: "bg-amber-500 border-white text-white",
          Deceased: "bg-purple-800 border-white text-white",
          Missing: "bg-red-600 border-white text-white animate-pulse",
          Rescued: "bg-emerald-600 border-white text-white",
        }[c.status] || "bg-slate-500 border-white text-white";

        const disasterEmoji = {
          Flood: "🌊",
          Landslide: "🪨",
          Earthquake: "🫨",
          "Storm Surge": "💨",
        }[c.disaster_type] || "🪨";

        const el = document.createElement("div");
        el.className = "relative flex flex-col items-center justify-center cursor-pointer";
        el.innerHTML = `
          ${isSel ? '<span class="absolute w-9 h-9 rounded-full border-2 border-dashed border-red-600 animate-spin" style="margin-top:-2px;"></span>' : ""}
          <div data-victim-icon class="relative flex items-center justify-center w-7 h-7 rounded-full border-2 text-[12px] ${statusColors} shadow-md" >
            ${disasterEmoji}
          </div>
          <span data-victim-name class="absolute top-8 bg-white/95 text-slate-900 text-[8.5px] font-bold px-1.5 py-0.5 rounded border border-slate-200 whitespace-nowrap shadow-md z-[1000]"></span>
        `;
        // Field reports are typed by people, so they are set as text, never as HTML.
        el.querySelector("[data-victim-name]").textContent = c.victim_name;
        el.querySelector("[data-victim-icon]").title = `${c.disaster_type || "Unknown"} Area`;

        const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
          .setLngLat([lng, lat])
          .addTo(map);

        el.addEventListener("click", () => {
          if (onSelectCasualty) onSelectCasualty(c.id);
        });

        markersRef.current.push(marker);
      }
    });

  }, [alerts, casualties, selected, selectedCasualtyId, onSelect, onSelectCasualty]);

  // Rescuer markers. A rescuer carrying their registered pod while online is
  // one combined marker (the pod effect below skips that pod). Markers persist
  // per rescuer and glide between fixes, so they are synced, not rebuilt.
  // SOS each rescuer picked on the phone (no dispatch): route line and popup line.
  // A rescuer on the way to a backup call is going there instead.
  const backupRoutes = useMemo(() => backupTargets(backupCalls, rescuers), [backupCalls, rescuers]);
  const pickedSos = useMemo(
    () => picksWithoutBackup(pickedSosTargets(rescuers, alerts), backupRoutes),
    [rescuers, alerts, backupRoutes]
  );
  const rescuerUnits = useMemo(() => buildRescuerUnits(rescuers, pods, pickedSos), [rescuers, pods, pickedSos]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let layer = rescuerLayerRef.current;
    if (layer && layer.map !== map) {
      layer.destroy();
      layer = null;
    }
    if (!layer) {
      layer = new RescuerMarkerLayer(map);
      rescuerLayerRef.current = layer;
    }
    layer.sync(rescuerUnits);
  }, [rescuerUnits]);

  // Backup call rings. Runs after the rescuer markers above, so a caller's
  // ring can attach to their marker.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    let layer = backupLayerRef.current;
    if (layer && layer.map !== map) {
      layer.destroy();
      layer = null;
    }
    if (!layer) {
      layer = new BackupMarkerLayer(map);
      backupLayerRef.current = layer;
    }
    layer.sync(backupCalls, rescuerUnits, rescuerLayerRef.current);
  }, [backupCalls, rescuerUnits]);

  // Dispatch route lines, from the rescuer's marker to its SOS or victim.
  useEffect(() => {
    const routes = [];
    rescuers
      .filter((r) => r.assignedAlert || r.assignedTargetType)
      .forEach((r) => {
        let tLat = null;
        let tLng = null;
        let color = "#dc2626";

        if (r.assignedAlert) {
          const alert = alerts.find((a) => a.id === r.assignedAlert);
          if (alert) {
            tLat = parseCoordinate(alert.lat ?? alert.latitude);
            tLng = parseCoordinate(alert.lng ?? alert.longitude);
          }
        } else if (r.assignedTargetType === "victim") {
          const victim = casualties.find((c) => String(c.id) === String(r.assignedTargetId));
          if (victim) {
            tLat = parseCoordinate(victim.latitude ?? victim.lat);
            tLng = parseCoordinate(victim.longitude ?? victim.lng);
            color = "#f59e0b";
          }
        }

        if (r.dbId != null && Number.isFinite(tLat) && Number.isFinite(tLng)) {
          routes.push({ key: String(r.dbId), lat: tLat, lng: tLng, color });
        }
      });
    // A rescuer with no dispatch who picked an SOS on the phone gets the same
    // line (pickedSosTargets skips dispatched rescuers; the server sends no
    // pick for an offline rescuer).
    pickedSos.forEach((target, key) => {
      routes.push({ key, lat: target.lat, lng: target.lng, color: "#dc2626" });
    });
    // Responders on their way to a backup call, to the caller.
    backupRoutes.forEach((target, key) => {
      if (target.lat === null) return;
      routes.push({ key, lat: target.lat, lng: target.lng, color: BACKUP_COLOR });
    });
    rescuerLayerRef.current?.setRoutes(routes);
  }, [rescuers, alerts, casualties, rescuerUnits, pickedSos, backupRoutes]);

  useEffect(
    () => () => {
      rescuerLayerRef.current?.destroy();
      rescuerLayerRef.current = null;
      backupLayerRef.current?.destroy();
      backupLayerRef.current = null;
    },
    []
  );

  useEffect(() => {
    const map = mapRef.current;
    podMarkersRef.current.forEach((marker) => marker.remove());
    podMarkersRef.current = [];
    if (!map) return;

    pods.forEach((pod) => {
      // Carried by its online owner: drawn as part of the rescuer's marker.
      if (!podHasFix(pod) || podIsCombined(pod)) return;

      const activeSos = podHasSos(pod);
      const color = podColor(pod);
      const el = document.createElement("div");
      el.className = "relative flex flex-col items-center justify-center";
      el.innerHTML = `
        <div style="
          display:flex;align-items:center;justify-content:center;
          width:28px;height:28px;border-radius:9px;
          background:${color};border:2px solid white;color:white;
          font:bold 10px monospace;box-shadow:0 3px 10px rgba(15,23,42,.35)
        ">POD</div>
      `;
      el.setAttribute("aria-label", `${activeSos ? "SOS " : ""}Pod ${pod.nodeId}`);

      const popupContent = document.createElement("div");
      popupContent.style.cssText = "font:11px sans-serif;line-height:1.6;padding:3px";
      const title = document.createElement("strong");
      title.textContent = `Pod ${pod.nodeId}`;
      const details = document.createElement("div");
      details.textContent = `${activeSos ? "SOS detected" : "Telemetry"} · ${pod.bleVictims} BLE victim(s)`;
      const signal = document.createElement("div");
      signal.textContent =
        `LoRa RSSI ${pod.loraRssi} dBm · ${pod.sats} satellites` +
        (Number.isFinite(pod.hdop) ? ` · GPS HDOP ${pod.hdop}` : "");
      const range = document.createElement("div");
      range.textContent = `LoRa range ${podRangeLabel} (${radioSummary()})`;
      range.style.color = "#64748b";
      popupContent.append(title, details);
      if (pod.owner) {
        const owner = document.createElement("div");
        // The name comes from a sign-up form, so it is set as text, never as HTML.
        owner.textContent = `Registered to ${pod.owner.name || "a rescuer"}${pod.owner.online ? "" : " (offline)"}`;
        owner.style.color = "#64748b";
        popupContent.append(owner);
      }
      popupContent.append(...podSosCallerLines(pod).map(popupLineNode));
      popupContent.append(signal, range);
      if (Number.isFinite(pod.gpsJitterM)) {
        const drift = document.createElement("div");
        drift.textContent =
          `GPS wobble ±${pod.gpsJitterM} m over last ${pod.gpsSamples} fix${pod.gpsSamples === 1 ? "" : "es"}` +
          ` · marker holds still under ${DRIFT_THRESHOLD_M} m`;
        drift.style.color = "#64748b";
        popupContent.append(drift);
      }

      const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
        .setLngLat([pod.lng, pod.lat])
        .setPopup(new mapboxgl.Popup({ offset: 16, closeButton: false }).setDOMContent(popupContent))
        .addTo(map);
      podMarkersRef.current.push(marker);
    });

    return () => {
      podMarkersRef.current.forEach((marker) => marker.remove());
      podMarkersRef.current = [];
    };
  }, [pods]);

  // SOS phones placed by a pod at their own GPS (not matched to a phone SOS
  // above). Drawn like a phone SOS, with a "via pod" hint and an accuracy
  // circle. Markers are updated in place so an open popup survives the 3 s
  // telemetry refresh; the pod marker itself stays where the pod is.
  useEffect(() => {
    podVictimAccuracyRef.current = podVictimAccuracyGeoJSON(podVictims);
    const map = mapRef.current;
    if (!map) return;
    map.getSource("pod-victim-accuracy-src")?.setData(podVictimAccuracyRef.current);

    const live = new Set(podVictims.map((v) => v.key));
    podVictimMarkersRef.current.forEach((entry, key) => {
      if (!live.has(key)) {
        entry.marker.remove();
        podVictimMarkersRef.current.delete(key);
      }
    });

    const nowMs = Date.now();
    podVictims.forEach((v) => {
      let entry = podVictimMarkersRef.current.get(v.key);
      if (!entry) {
        const el = document.createElement("div");
        el.className = "relative flex flex-col items-center justify-center cursor-pointer";
        el.innerHTML = `
          <div class="relative flex items-center justify-center w-7 h-7 rounded-full border-2 text-[9px] font-bold font-mono shadow-lg bg-red-600 border-white text-white">
            SOS
          </div>
          <span class="absolute top-8 flex flex-col items-center bg-slate-900/90 backdrop-blur-xs text-white text-[9px] px-2 py-0.5 rounded-md border border-slate-700 font-semibold whitespace-nowrap shadow-lg z-50">
            <span data-pod-victim-name></span>
            <span data-pod-victim-via class="text-[8px] font-normal text-slate-300"></span>
          </span>
        `;
        const popupContent = document.createElement("div");
        popupContent.style.cssText = "font:11px sans-serif;line-height:1.6;padding:3px";
        const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
          .setLngLat([v.lng, v.lat])
          .setPopup(new mapboxgl.Popup({ offset: 16, closeButton: false }).setDOMContent(popupContent))
          .addTo(map);
        entry = { marker, el, popupContent };
        podVictimMarkersRef.current.set(v.key, entry);
      }
      const label = describeSosCaller(v.name, v.disasterType) || "SOS phone";
      // Names come from phone beacons, so they are set as text, never as HTML.
      entry.el.querySelector("[data-pod-victim-name]").textContent = label;
      entry.el.querySelector("[data-pod-victim-via]").textContent = "via pod";
      entry.el.setAttribute("aria-label", `SOS ${label}, located via pod ${v.nodeId}`);
      entry.marker.setLngLat([v.lng, v.lat]);

      const title = document.createElement("strong");
      title.textContent = `SOS: ${label}`;
      title.style.cssText = "display:block;color:#b91c1c";
      const where = document.createElement("div");
      where.textContent = [
        v.accuracy !== null ? `±${Math.round(v.accuracy)} m` : "accuracy unknown",
        `via pod ${v.nodeId}`,
        timeAgo(v.locatedMs, nowMs),
      ].join(" · ");
      const podLine = document.createElement("div");
      podLine.textContent = `Pod ${v.nodeId}${v.ownerName ? ` · registered to ${v.ownerName}` : ""}`;
      podLine.style.color = "#64748b";
      const source = document.createElement("div");
      source.textContent = "Phone GPS from its SOS beacon, relayed over LoRa";
      source.style.color = "#64748b";
      entry.popupContent.replaceChildren(title, where, podLine, source);
    });
  }, [podVictims]);

  useEffect(
    () => () => {
      podVictimMarkersRef.current.forEach((entry) => entry.marker.remove());
      podVictimMarkersRef.current.clear();
    },
    []
  );

  // LoRa gateway markers (fixed position from the gateway's firmware config),
  // plus the coverage radar around them. Markers are updated in place so an
  // open popup survives the 3 s telemetry refresh.
  useEffect(() => {
    radarDataRef.current = getGatewayRadarGeoJSON(gateways);
    const map = mapRef.current;
    if (!map) return;
    map.getSource("radar-src")?.setData(radarDataRef.current);

    const live = new Set(gateways.map((gw) => gw.id));
    gatewayMarkersRef.current.forEach((entry, id) => {
      if (!live.has(id)) {
        entry.marker.remove();
        gatewayMarkersRef.current.delete(id);
      }
    });

    gateways.forEach((gw) => {
      let entry = gatewayMarkersRef.current.get(gw.id);
      if (!entry) {
        const el = document.createElement("div");
        el.innerHTML = `
          <div style="
            display:flex;align-items:center;justify-content:center;
            width:32px;height:32px;border-radius:10px;
            background:#000000;border:2px solid #000000;color:#ffffff;
            font:bold 10px monospace;box-shadow:0 3px 10px rgba(15,23,42,.45)
          ">GW</div>
        `;
        el.setAttribute("aria-label", `LoRa gateway ${gw.id}`);
        const popupContent = document.createElement("div");
        popupContent.style.cssText = "font:11px sans-serif;line-height:1.6;padding:3px;max-width:250px";
        const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
          .setLngLat([gw.lng, gw.lat])
          .setPopup(new mapboxgl.Popup({ offset: 18, closeButton: false }).setDOMContent(popupContent))
          .addTo(map);
        entry = { marker, popupContent };
        gatewayMarkersRef.current.set(gw.id, entry);
      }
      entry.marker.setLngLat([gw.lng, gw.lat]);
      fillGatewayPopup(entry.popupContent, gw, pods);
    });
  }, [pods]); // `gateways` is derived from `pods`

  useEffect(
    () => () => {
      gatewayMarkersRef.current.forEach((entry) => entry.marker.remove());
      gatewayMarkersRef.current.clear();
    },
    []
  );

  // Keep the range rings on the pods' latest positions.
  useEffect(() => {
    podRangeDataRef.current = getPodRangeGeoJSON(pods);
    mapRef.current?.getSource("pod-range-src")?.setData(podRangeDataRef.current);
  }, [pods]);

  // Range ring visibility and the ping animation. The animation only runs
  // while rings are shown and at least one pod has a fix; with reduced motion
  // turned on, only the static boundary is drawn.
  useEffect(() => {
    showPodRangeRef.current = showPodRange;
    const map = mapRef.current;
    if (!map) return undefined;

    const animate = showPodRange && hasRangePods && !prefersReducedMotion();
    const setVisibility = (ids, visible) =>
      ids.forEach((id) => {
        if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", visible ? "visible" : "none");
      });
    setVisibility(POD_RANGE_STATIC_LAYERS, showPodRange);
    setVisibility(POD_RANGE_PULSE_LAYERS, animate);
    if (!animate) return undefined;

    let frameId;
    let lastFrame = 0;
    const tick = (now) => {
      frameId = requestAnimationFrame(tick);
      if (now - lastFrame < POD_RANGE_FRAME_MS) return;
      lastFrame = now;
      POD_RANGE_PULSE_LAYERS.forEach((id, i) => {
        // The layers may not exist yet if the style is still loading.
        if (!map.getLayer(id)) return;
        const progress = (now / POD_RANGE_PULSE_MS + i / POD_RANGE_PULSE_LAYERS.length) % 1;
        const fade = 1 - progress;
        map.setPaintProperty(id, "circle-radius", podPulseRadius(progress));
        map.setPaintProperty(id, "circle-opacity", 0.12 * fade);
        map.setPaintProperty(id, "circle-stroke-opacity", 0.75 * fade);
      });
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [showPodRange, hasRangePods]);

  // Controls Handlers
  const handleZoomIn = () => mapRef.current?.zoomIn();
  const handleZoomOut = () => mapRef.current?.zoomOut();
  const handleResetZoom = () => {
    mapRef.current?.flyTo({
      center: [122.0790, 6.9214],
      zoom: 15.3,
      pitch: is3D ? 58 : 0,
      bearing: is3D ? -22 : 0,
      duration: 1000,
    });
  };

  const handleToggle3DTilt = () => {
    const map = mapRef.current;
    if (!map) return;
    const currentPitch = map.getPitch();
    const nextPitch = currentPitch > 20 ? 0 : 60;
    map.easeTo({
      pitch: nextPitch,
      bearing: nextPitch > 20 ? -22 : 0,
      duration: 1000,
    });
  };

  return (
    <div className="@container isolate relative w-full h-full overflow-hidden select-none bg-slate-100">
      <div ref={mapContainerRef} className="w-full h-full" />

      {/* Top bar: view toggles, live status and place search. Stacks on a narrow map.
          It ends above the zoom buttons, so the backup panel scrolls instead of covering them. */}
      <div className="pointer-events-none absolute top-3 bottom-[200px] inset-x-3 z-[1010] flex flex-col items-start gap-2 @min-[900px]:flex-row @min-[900px]:justify-between">
        <div className="pointer-events-auto order-3 flex flex-col items-start gap-2 @min-[900px]:order-1">
          <div className="flex bg-white/95 backdrop-blur-md p-1 rounded-xl shadow-md border border-slate-200/80 gap-1">
            <button
              onClick={() => setIs3D(false)}
              className={`min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-lg transition-all cursor-pointer ${
                !is3D ? "bg-red-700 text-white shadow-sm" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              2D<span className="hidden @min-[900px]:inline">&nbsp;PLAN</span>
            </button>
            <button
              onClick={() => setIs3D(true)}
              className={`min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-lg transition-all cursor-pointer flex items-center gap-1.5 ${
                is3D ? "bg-slate-900 text-white shadow-sm" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Box size={13} className={is3D ? "text-amber-400" : ""} />
              3D<span className="hidden @min-[900px]:inline">&nbsp;MODEL</span>
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              onClick={handleToggleRadar}
              aria-pressed={showDetectionWeb}
              aria-label={`Gateway radar ${showDetectionWeb ? "on" : "off"}`}
              title={
                gateways.length > 0
                  ? `Show the gateway's LoRa range (~${GATEWAY_RANGE_LABEL})`
                  : "Gateway coverage appears once a gateway is forwarding pod reports"
              }
              className={`min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-md border ${
                showDetectionWeb
                  ? "bg-white/95 backdrop-blur-md text-red-700 border-red-200"
                  : "bg-white/95 backdrop-blur-md text-slate-500 border-slate-200 hover:text-slate-800"
              }`}
            >
              <Signal size={13} className={showDetectionWeb ? "text-red-600 animate-pulse" : "text-slate-400"} />
              <span>RADAR: {showDetectionWeb ? "ON" : "OFF"}</span>
            </button>

            <button
              onClick={() => setShowPodRange(!showPodRange)}
              aria-pressed={showPodRange}
              aria-label={`Pod range ${showPodRange ? "on" : "off"}`}
              title={`Show each pod's LoRa range, ${podRangeLabel} (${radioSummary()})`}
              className={`min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-md border ${
                showPodRange
                  ? "bg-white/95 backdrop-blur-md text-blue-700 border-blue-200"
                  : "bg-white/95 backdrop-blur-md text-slate-500 border-slate-200 hover:text-slate-800"
              }`}
            >
              <RadioTower size={13} className={showPodRange ? "text-blue-600" : "text-slate-400"} />
              <span><span className="hidden @min-[900px]:inline">POD </span>RANGE: {showPodRange ? "ON" : "OFF"}</span>
            </button>

            <button
              onClick={() => setShowFieldVictims(!showFieldVictims)}
              aria-pressed={showFieldVictims}
              aria-label={`Field victim pins ${showFieldVictims ? "on" : "off"}, ${fieldVictims.length} logged`}
              title="Show victims that rescuers logged from the field (safe, injured, trapped, lost)"
              className={`min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-md border ${
                showFieldVictims
                  ? "bg-white/95 backdrop-blur-md text-red-700 border-red-200"
                  : "bg-white/95 backdrop-blur-md text-slate-500 border-slate-200 hover:text-slate-800"
              }`}
            >
              <UserRound size={13} className={showFieldVictims ? "text-red-600" : "text-slate-400"} />
              <span>VICTIMS: {showFieldVictims ? "ON" : "OFF"}</span>
              {fieldVictims.length > 0 && (
                <span className="rounded-full bg-slate-100 px-1.5 text-[10px] text-slate-600">{fieldVictims.length}</span>
              )}
            </button>

            {is3D && (
              <button
                onClick={handleToggle3DTilt}
                className="min-h-[48px] @min-[900px]:min-h-0 px-3 py-1.5 text-xs font-bold font-mono rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-md border bg-white/95 backdrop-blur-md text-slate-700 border-slate-200 hover:text-slate-900"
                title="Toggle 3D View Angle"
              >
                <Compass size={13} className="text-red-600" />
                <span>TILT: {pitchAngle > 20 ? "3D" : "FLAT"}</span>
              </button>
            )}
          </div>
        </div>

        <div className="order-2 flex flex-wrap items-center gap-2 @min-[900px]:flex-1 @min-[900px]:justify-center">
          {statusSlot}
          {offlineMap && (
            <span
              className="px-3 py-1.5 text-xs font-bold font-mono rounded-xl shadow-md border bg-amber-50/95 text-amber-800 border-amber-300"
              title="The street map needs internet. Pods, gateways and range rings are drawn on a coordinate grid (lines every 0.005 degrees, about 550 m)."
            >
              OFFLINE MAP: GRID ONLY
            </span>
          )}
        </div>

        {/* z-10: its result list opens over the items below it. */}
        <div className="pointer-events-auto relative z-10 order-1 w-full @min-[900px]:order-3 @min-[900px]:w-72 @min-[900px]:shrink-0">
          <MapPlaceSearch mapRef={mapRef} token={mapboxToken} is3D={is3D} />
        </div>

        {/* Open backup calls: last in the stack on a narrow map (hidden while the
            legend is open there, which needs the same space), under the search on a wide one. */}
        {backupSlot && (
          <div
            ref={backupSlotRef}
            className={`order-4 min-h-0 w-full max-w-sm flex-col @min-[900px]:flex @min-[900px]:absolute @min-[900px]:right-0 @min-[900px]:top-[42px] @min-[900px]:w-72 @min-[900px]:max-h-[calc(100%-42px)] ${
              isLegendOpen ? "hidden" : "flex"
            }`}
          >
            {backupSlot}
          </div>
        )}
      </div>

      {sosPopupNode &&
        createPortal(
          <SosCard
            alert={selectedSos}
            onDispatch={onRequestDispatch}
            onResolve={onResolve}
            onClose={() => onSelect(selectedSos.id)}
          />,
          sosPopupNode,
        )}

      {hoverPopupNode && createPortal(<SosHoverCard alert={hoveredSos} />, hoverPopupNode)}

      {victimPopupNode &&
        createPortal(
          <VictimCard
            key={selectedVictim.id}
            victim={selectedVictim}
            rescuers={rescuers}
            onDispatch={(rescuerId) => {
              onDispatchToTarget?.(rescuerId, "victim", selectedVictim.id, selectedVictim.victim_name);
              onSelectCasualty(selectedVictim.id);
            }}
            onClose={() => onSelectCasualty(selectedVictim.id)}
          />,
          victimPopupNode,
        )}

      {fieldPopupNode &&
        createPortal(
          <FieldVictimCard victim={selectedField} onClose={() => setSelectedFieldKey(null)} />,
          fieldPopupNode,
        )}

      {/* Bottom bar: legend, quick operations, zoom. Raised to keep the Mapbox attribution visible. */}
      <div className="pointer-events-none absolute bottom-8 inset-x-3 z-[1000] flex items-end justify-between gap-2">
        <div className="pointer-events-auto relative">
          <button
            type="button"
            onClick={() => setIsLegendOpen(!isLegendOpen)}
            aria-expanded={isLegendOpen}
            aria-label="Map legend"
            className="min-h-[48px] min-w-[48px] px-3 flex items-center justify-center gap-1.5 bg-white/95 backdrop-blur-md rounded-xl border border-slate-200/80 shadow-md font-bold text-slate-900 cursor-pointer"
          >
            <Layers size={16} className="text-slate-600" />
            <span className="hidden @min-[900px]:inline text-[11px] uppercase tracking-wider font-mono">Map Legend</span>
            <span className="hidden @min-[900px]:inline text-[10px] text-slate-400 font-mono">{isLegendOpen ? "▼" : "▲"}</span>
          </button>

          {isLegendOpen && (
            <div className="absolute bottom-full left-0 mb-2 w-60 max-h-[45vh] overflow-y-auto custom-scrollbar bg-white/95 backdrop-blur-md rounded-xl border border-slate-200/80 shadow-md p-3 flex flex-col gap-2 font-medium text-slate-700 text-[11px]">
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center text-[8px] font-bold">
                  SOS
                </span>
                <span>Distress Alert</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-lg bg-emerald-600 text-white flex items-center justify-center text-[8px] font-bold">
                  R
                </span>
                <span>Rescuer Unit</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-lg bg-blue-600 text-white flex items-center justify-center text-[7px] font-bold">
                  POD
                </span>
                <span>LoRa Rescuer Pod</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-full bg-amber-500 text-slate-900 flex items-center justify-center">
                  <LifeBuoy size={11} />
                </span>
                <span>Backup Call</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="relative w-4 h-4 rounded-lg bg-emerald-600 text-white flex items-center justify-center text-[8px] font-bold">
                  R
                  <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-blue-600 border border-white text-[5px] leading-none flex items-center justify-center">
                    P
                  </span>
                </span>
                <span>Rescuer carrying their pod</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-md bg-black text-white flex items-center justify-center text-[7px] font-bold">
                  GW
                </span>
                <span>LoRa Gateway</span>
              </div>
              {showDetectionWeb && (
                <div className="flex items-center gap-2">
                  <span
                    className="w-4 h-4 rounded-full border-[1.5px] border-dashed"
                    style={{ borderColor: RADAR_COLOR }}
                  />
                  <span>Gateway range ~{GATEWAY_RANGE_LABEL}</span>
                </div>
              )}
              {showPodRange && (
                <div className="flex items-center gap-2">
                  <span className="w-4 h-4 rounded-full border-[1.5px] border-dashed border-blue-600 bg-blue-600/10" />
                  <span>
                    Pod LoRa range {podRangeLabel}
                  </span>
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-full bg-amber-500 text-white flex items-center justify-center text-[8px] font-bold">
                  V
                </span>
                <span>Reported Victim</span>
              </div>
              {showFieldVictims && (
                <div className="flex flex-col gap-1 pl-0.5">
                  <span className="text-[10px] uppercase tracking-wider font-mono text-slate-500">
                    Rescuer-logged victims
                  </span>
                  {Object.entries(FIELD_VICTIM_STATUS).map(([key, cfg]) => (
                    <div key={key} className="flex items-center gap-2">
                      <span
                        className="w-4 h-4 flex items-center justify-center border-2 border-white shadow-sm"
                        style={{ background: cfg.color, borderRadius: "50% 50% 50% 0", transform: "rotate(-45deg)" }}
                      >
                        <span className="text-[8px] font-black text-white" style={{ transform: "rotate(45deg)" }}>
                          {cfg.glyph}
                        </span>
                      </span>
                      <span>{cfg.label}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="w-4 h-4 rounded-lg bg-sky-100 border border-sky-600 text-sky-700 flex items-center justify-center text-[8px] font-bold">
                  🏛️
                </span>
                <span>Barangay Key Facility (3D Model)</span>
              </div>
              {is3D && (
                <div className="flex items-center gap-2 text-[10px] text-slate-500 border-t border-slate-100 pt-1.5 font-mono">
                  <Box size={12} className="text-amber-500" />
                  <span>Right click + drag to pitch/rotate</span>
                </div>
              )}
            </div>
          )}
        </div>

        {actionSlot}

        {/* Tactical Map Controls */}
        <div className="pointer-events-auto flex flex-col gap-1.5">
          <button
            onClick={handleZoomIn}
            className="w-12 h-12 min-w-[48px] min-h-[48px] rounded-xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-md flex items-center justify-center text-slate-700 hover:text-slate-900 hover:bg-slate-50 transition-all cursor-pointer font-bold"
            title="Zoom In"
          >
            <Plus size={15} />
          </button>
          <button
            onClick={handleZoomOut}
            className="w-12 h-12 min-w-[48px] min-h-[48px] rounded-xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-md flex items-center justify-center text-slate-700 hover:text-slate-900 hover:bg-slate-50 transition-all cursor-pointer font-bold"
            title="Zoom Out"
          >
            <Minus size={15} />
          </button>
          <button
            onClick={handleResetZoom}
            className="w-12 h-12 min-w-[48px] min-h-[48px] rounded-xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-md flex items-center justify-center text-slate-700 hover:text-slate-900 hover:bg-slate-50 transition-all cursor-pointer"
            title="Reset View"
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

export { signalBars };
