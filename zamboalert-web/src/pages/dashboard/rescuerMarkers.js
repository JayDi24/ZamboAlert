// Rescuer markers on the Tactical Map.
//
// Each rescuer with a position is one "unit". A rescuer who carries their
// registered pod while online becomes a single combined unit (rescuer square
// with a "P" badge) in place of separate rescuer and pod markers.
//
// RescuerMarkerLayer keeps one Mapbox marker per unit across polls, keyed by
// rescuer id: it updates the icon and popup only when they change and glides
// the marker to each new position. It also draws the accuracy circles and the
// dispatch route lines, so both follow the marker as it moves.
//
// A dispatch line follows a walking route (routeService.js) from the marker's
// drawn position to the target, a direct line at close range, and a dashed
// straight line when no route could be fetched.
import mapboxgl from "mapbox-gl";
import { distanceM } from "./loraRange";
import { RouteCache, liveRouteLine, nextRouteMode } from "./routeService";

// Rescuer GPS older than this is drawn greyed out as possibly stale (used when
// the server does not say whether the rescuer is online).
export const RESCUER_LOCATION_STALE_SEC = 120;
const ACCURACY_MAX_M = 200;    // larger circles are hidden, they say little
const GLIDE_MAX_MS = 1000;
const JUMP_DISTANCE_M = 500;   // farther moves are drawn as a jump, not a glide
const POPUP_REFRESH_MS = 1000; // "last update Ns ago" ticks while nothing moves

export const ACCURACY_SOURCE_ID = "rescuer-accuracy-src";
export const ROUTES_SOURCE_ID = "rescuer-routes-src";
// Dispatch line paint. Route features keep their own `color` property for
// other readers; the line layers use these.
export const ROUTE_LINE_COLOR = "#2563eb";
export const ROUTE_CASING_COLOR = "#ffffff";

const EMPTY_COLLECTION = { type: "FeatureCollection", features: [] };

export function podHasSos(pod) {
  return pod.msgType === 1 || pod.bleVictims > 0;
}

// Mapbox GL draws 512 px tiles, so one pixel at zoom 0 covers this many meters.
export function metersPerPixelAtZoom0(lat) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / 512;
}

const finite = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

/** A hardware pod whose owner is online with a position is drawn as part of the owner's marker. */
export function podIsCombined(pod) {
  const o = pod?.owner;
  return !!o && o.online === true && o.rescuerId != null && finite(o.lat) && finite(o.lng);
}

function latestIso(a, b) {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (!Number.isFinite(tb)) return a || null;
  if (!Number.isFinite(ta)) return b || null;
  return ta >= tb ? a : b;
}

/**
 * Units to draw: one per rescuer with a position, plus one per online pod
 * owner. A rescuer carrying their online pod is a single unit with `pod` set.
 * Positions are the full-precision numbers (latNum/lngNum), never the
 * rounded display strings. `pickedSos` (rescuerTargets.js pickedSosTargets)
 * maps a rescuer key to the SOS they picked on the phone; its label goes in
 * the popup as `headingTo`.
 */
export function buildRescuerUnits(rescuers, pods, pickedSos = new Map()) {
  const podByOwner = new Map();
  pods.forEach((pod) => {
    if (podIsCombined(pod)) podByOwner.set(String(pod.owner.rescuerId), pod);
  });

  const units = [];
  const seen = new Set();
  rescuers.forEach((r) => {
    if (r.dbId === null || r.dbId === undefined) return;
    const key = String(r.dbId);
    const pod = podByOwner.get(key) || null;
    const hasOwn = Number.isFinite(r.latNum) && Number.isFinite(r.lngNum);
    if (pod) {
      const o = pod.owner;
      seen.add(key);
      units.push({
        key,
        label: r.id,
        name: r.name,
        status: r.status,
        lat: hasOwn ? r.latNum : Number(o.lat),
        lng: hasOwn ? r.lngNum : Number(o.lng),
        accuracy: (hasOwn && finite(r.accuracy) ? Number(r.accuracy) : null) ?? (finite(o.accuracy) ? Number(o.accuracy) : null),
        online: true,
        locationUpdatedAt: latestIso(r.locationUpdatedAt, o.locationUpdatedAt),
        pod,
        headingTo: pickedSos.get(key)?.label ?? null,
      });
    } else if (hasOwn) {
      units.push({
        key,
        label: r.id,
        name: r.name,
        status: r.status,
        lat: r.latNum,
        lng: r.lngNum,
        accuracy: finite(r.accuracy) ? Number(r.accuracy) : null,
        online: typeof r.online === "boolean" ? r.online : undefined,
        locationUpdatedAt: r.locationUpdatedAt || null,
        pod: null,
        headingTo: pickedSos.get(key)?.label ?? null,
      });
    }
  });

  // Owners missing from the rescuer list (not loaded yet) still get a marker.
  podByOwner.forEach((pod, key) => {
    if (seen.has(key)) return;
    const o = pod.owner;
    units.push({
      key,
      label: `R-${key}`,
      name: o.name || `Rescuer ${key}`,
      status: o.status,
      lat: Number(o.lat),
      lng: Number(o.lng),
      accuracy: finite(o.accuracy) ? Number(o.accuracy) : null,
      online: true,
      locationUpdatedAt: o.locationUpdatedAt || null,
      pod,
    });
  });
  return units;
}

// ---- Popup lines -----------------------------------------------------------
// Popups are described as lines ({ text, style, strong } or { divider }) so a
// popup is only rebuilt when its text changes, and the pod popup and the
// combined popup share the SOS caller list.

export function popupLineNode(line) {
  const node = document.createElement(line.strong ? "strong" : "div");
  if (line.divider) {
    node.style.cssText = "border-top:1px solid #e2e8f0;margin:4px 0";
    return node;
  }
  // Names come from sign-up forms and phone beacons: always text, never HTML.
  node.textContent = line.text;
  if (line.style) node.style.cssText = line.style;
  if (line.strong) node.style.display = "block";
  return node;
}

export function renderPopupLines(container, lines) {
  container.replaceChildren(...lines.map(popupLineNode));
}

/** "<name> · <TYPE>" for an SOS phone a pod hears (either part may be missing). */
export function describeSosCaller(name, type) {
  return [name, type ? String(type).toUpperCase() : ""].filter(Boolean).join(" · ");
}

/**
 * Who is calling and which SOS button they pressed (from each phone's
 * beacon). The pod names one phone per packet, in turn; the backend collects
 * them in pod.victims. Older backends send only the nearest.
 */
export function podSosCallerLines(pod) {
  if (!podHasSos(pod)) return [];
  const describeCaller = describeSosCaller;
  const callers = Array.isArray(pod.victims) && pod.victims.length
    ? pod.victims.map((v) => describeCaller(v.name, v.disasterType)).filter(Boolean)
    : [describeCaller(pod.nearestVictimId, pod.disasterType)].filter(Boolean);
  if (!callers.length) return [];
  const lines = [
    {
      text: callers.length === 1 ? `SOS: ${callers[0]}` : `SOS from ${callers.length} phones:`,
      style: "color:#b91c1c;font-weight:600",
    },
  ];
  if (callers.length > 1) {
    callers.forEach((caller) => lines.push({ text: `• ${caller}`, style: "color:#b91c1c;padding-left:6px" }));
  }
  return lines;
}

// ---- Unit appearance -------------------------------------------------------

const STATUS_STYLE = {
  available: { cls: "bg-emerald-600 text-white", hex: "#059669" },
  "en-route": { cls: "bg-amber-500 text-white", hex: "#f59e0b" },
  "on-scene": { cls: "bg-teal-600 text-white", hex: "#0d9488" },
};
const OTHER_STATUS = { cls: "bg-red-600 text-white", hex: "#dc2626" };
const OFFLINE_STYLE = { cls: "bg-slate-500 text-white", hex: "#64748b" };

const STATUS_LABELS = { "en-route": "En route", "on-scene": "On scene" };
const statusLabel = (status) => STATUS_LABELS[status] || status || "unknown";

function ageSeconds(iso, nowMs) {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 1000)) : null;
}

function ageText(ageSec) {
  if (ageSec === null) return "unknown";
  return ageSec < 60 ? `${ageSec}s ago` : `${Math.floor(ageSec / 60)} min ago`;
}

/** Display state of a unit at `nowMs`. */
function unitView(unit, nowMs) {
  const ageSec = ageSeconds(unit.locationUpdatedAt, nowMs);
  // The server's online flag wins; older backends fall back to the stale rule.
  const offline =
    unit.online === false ||
    (unit.online === undefined && ageSec !== null && ageSec > RESCUER_LOCATION_STALE_SEC);
  const style = offline ? OFFLINE_STYLE : STATUS_STYLE[unit.status] || OTHER_STATUS;
  const accuracy = !offline && finite(unit.accuracy) ? Math.round(Number(unit.accuracy)) : null;
  return {
    offline,
    style,
    ageSec,
    accuracy,
    showAccuracy: accuracy !== null && Number(unit.accuracy) <= ACCURACY_MAX_M,
    sos: !!unit.pod && podHasSos(unit.pod),
  };
}

function iconHtml(unit, view) {
  // Mapbox writes opacity on the marker element itself, so dim the children instead.
  const dim = view.offline ? ' style="opacity: 0.5;"' : "";
  // Same red ring the unassigned SOS pins pulse with; centered on the 24 px square.
  const sosRing = view.sos
    ? '<span class="absolute w-9 h-9 rounded-full border-2 border-red-600 animate-ping opacity-75" style="left:-6px;top:-6px;"></span>'
    : "";
  const podBadge = unit.pod
    ? `<span style="position:absolute;top:-7px;right:-7px;width:16px;height:16px;border-radius:9999px;background:#2563eb;border:2px solid #fff;color:#fff;font:bold 8px/12px monospace;text-align:center;box-sizing:border-box;">P</span>`
    : "";
  // The dark ring sets the rescuer apart from the white-bordered pod and SOS pins.
  return `
    ${sosRing}
    <div${dim} class="relative flex items-center justify-center w-6 h-6 rounded-lg border-2 border-white ring-2 ring-slate-900 text-[9px] font-bold font-mono shadow-md ${view.style.cls}">
      R
      ${podBadge}
    </div>
    <span data-rescuer-id${dim} class="absolute top-7 bg-slate-900/90 text-slate-100 text-[8px] px-1.5 py-px rounded border border-slate-700 font-mono whitespace-nowrap shadow-xs">
    </span>
  `;
}

function popupLines(unit, view) {
  const small = "font-size:9px;opacity:0.8";
  const lines = [
    { text: unit.name || unit.label, strong: true },
    { text: `Status: ${statusLabel(unit.status)}`, style: `${small};text-transform:uppercase` },
    view.offline
      ? { text: `Offline · last update ${ageText(view.ageSec)}`, style: small }
      : {
          text: `Last update: ${ageText(view.ageSec)}${view.accuracy !== null ? ` · ± ${view.accuracy} m` : ""}`,
          style: small,
        },
  ];
  // The SOS the rescuer picked on the phone (shown only while the map knows it).
  if (unit.headingTo) lines.push({ text: `Heading to SOS ${unit.headingTo}`, style: small });
  const pod = unit.pod;
  if (pod) {
    const sats = Number.isFinite(pod.sats) ? ` · ${pod.sats} satellites` : "";
    lines.push(
      { divider: true },
      { text: `POD ${pod.nodeId}`, strong: true },
      { text: `${pod.fix ? "GPS fix" : "No GPS fix"}${sats}`, style: "color:#64748b" },
      ...podSosCallerLines(pod),
    );
  }
  return lines;
}

function ariaLabel(unit, view) {
  const parts = [`Rescuer ${unit.name || unit.label}`];
  if (unit.pod) parts.push(`carrying pod ${unit.pod.nodeId}`);
  if (view.sos) parts.push("SOS detected");
  if (view.offline) parts.push("offline");
  return parts.join(", ");
}

const easeOutCubic = (t) => 1 - (1 - t) ** 3;

function prefersReducedMotion() {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export class RescuerMarkerLayer {
  constructor(map) {
    this.map = map;
    this.entries = new Map(); // unit key -> entry
    this.units = [];
    this.routes = [];
    this.followers = new Map(); // unit key -> marker drawn around that rescuer (backup call ring)
    // Road route per dispatched rescuer, and whether each is on the direct
    // (close range) or road line; a new route redraws the lines.
    this.routeCache = new RouteCache({ onChange: () => this.pushSources() });
    this.routeModes = new Map();
    this.frame = null;
    // Bumped whenever the tab is hidden: the next update after that jumps
    // instead of gliding across everything that happened meanwhile.
    this.hiddenEpoch = 0;
    this.onVisibility = () => {
      if (!document.hidden) return;
      this.hiddenEpoch += 1;
      this.finishAnimations();
    };
    document.addEventListener("visibilitychange", this.onVisibility);
    this.timer = setInterval(() => this.sync(this.units), POPUP_REFRESH_MS);
    this.tick = this.tick.bind(this);
  }

  destroy() {
    document.removeEventListener("visibilitychange", this.onVisibility);
    clearInterval(this.timer);
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.entries.forEach((entry) => entry.marker.remove());
    this.entries.clear();
    this.units = [];
    this.routes = [];
    this.followers = new Map();
    this.routeCache.destroy();
    this.routeModes.clear();
  }

  /** Bring the markers in line with `units` (see buildRescuerUnits). Cheap when nothing changed. */
  sync(units) {
    this.units = units;
    const nowMs = Date.now();
    const live = new Set(units.map((u) => u.key));
    this.entries.forEach((entry, key) => {
      if (!live.has(key)) {
        entry.marker.remove();
        this.entries.delete(key);
      }
    });

    units.forEach((unit) => {
      const view = unitView(unit, nowMs);
      let entry = this.entries.get(unit.key);
      if (!entry) entry = this.createEntry(unit);

      const iconKey = JSON.stringify([!!unit.pod, view.offline, view.style.cls, view.sos, unit.label]);
      if (iconKey !== entry.iconKey) {
        entry.iconKey = iconKey;
        entry.el.innerHTML = iconHtml(unit, view);
        // Rescuer details come from sign-up forms, so they are set as text, never as HTML.
        entry.el.querySelector("[data-rescuer-id]").textContent = unit.label;
        entry.el.setAttribute("aria-label", ariaLabel(unit, view));
      }

      const lines = popupLines(unit, view);
      const popupKey = JSON.stringify(lines);
      if (popupKey !== entry.popupKey) {
        entry.popupKey = popupKey;
        renderPopupLines(entry.popupContent, lines);
      }

      entry.accuracy = view.showAccuracy ? Number(unit.accuracy) : null;
      entry.color = view.style.hex;
      entry.offline = view.offline;
      this.moveTo(entry, unit.lat, unit.lng);
    });

    this.refreshRoutes();
    this.pushSources();
  }

  /** Dispatch lines: [{ key: rescuer unit key, lat, lng, color }] from the rescuer to its target. */
  setRoutes(routes) {
    this.routes = routes;
    this.refreshRoutes();
    this.pushSources();
  }

  /**
   * Picks direct or road line per dispatch (from the rescuer's latest fix)
   * and asks the route cache for stale road routes. Runs on every sync
   * (each poll and once a second), so the 30 s refresh needs no timer of its own.
   */
  refreshRoutes() {
    const requests = [];
    const live = new Set();
    this.routes.forEach((route) => {
      const entry = this.entries.get(route.key);
      if (!entry) return;
      live.add(route.key);
      const to = { lat: route.lat, lng: route.lng };
      const mode = nextRouteMode(
        this.routeModes.get(route.key),
        distanceM(entry.target.lat, entry.target.lng, to.lat, to.lng)
      );
      this.routeModes.set(route.key, mode);
      requests.push({
        key: route.key,
        from: { ...entry.target },
        to,
        // Never for an offline rescuer (old position) or at close range.
        fetch: mode === "road" && !entry.offline,
      });
    });
    [...this.routeModes.keys()].forEach((key) => {
      if (!live.has(key)) this.routeModes.delete(key);
    });
    this.routeCache.update(requests);
  }

  /** Markers that go where a rescuer's marker goes: Map of unit key to Mapbox marker. */
  setFollowers(followers) {
    this.followers = followers;
    followers.forEach((marker, key) => {
      const entry = this.entries.get(key);
      if (entry) marker.setLngLat([entry.shown.lng, entry.shown.lat]);
    });
  }

  createEntry(unit) {
    const el = document.createElement("div");
    el.className = "relative flex flex-col items-center justify-center cursor-pointer";
    // Markers have no z-index, so the one added last is drawn on top. Pod
    // markers are rebuilt on every 3 s telemetry poll and would cover a
    // rescuer standing at a pod. Stay above all pins, below open popups (1020).
    el.style.zIndex = "10";

    const popupContent = document.createElement("div");
    popupContent.style.cssText = "font-family:sans-serif;font-size:11px;padding:2px;line-height:1.5";
    const popup = new mapboxgl.Popup({ offset: [0, -14], closeButton: false }).setDOMContent(popupContent);
    const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
      .setLngLat([unit.lng, unit.lat])
      .setPopup(popup)
      .addTo(this.map);
    el.addEventListener("mouseenter", () => {
      if (!popup.isOpen()) marker.togglePopup();
    });
    el.addEventListener("mouseleave", () => {
      if (popup.isOpen()) marker.togglePopup();
    });

    const entry = {
      key: unit.key,
      marker,
      el,
      popupContent,
      iconKey: null,
      popupKey: null,
      shown: { lat: unit.lat, lng: unit.lng },
      target: { lat: unit.lat, lng: unit.lng },
      lastTargetAt: performance.now(),
      epoch: this.hiddenEpoch,
      anim: null,
      accuracy: null,
      color: OTHER_STATUS.hex,
    };
    this.entries.set(unit.key, entry);
    return entry;
  }

  moveTo(entry, lat, lng) {
    if (entry.target.lat === lat && entry.target.lng === lng) return;
    const now = performance.now();
    const sinceLast = now - entry.lastTargetAt;
    entry.lastTargetAt = now;
    entry.target = { lat, lng };

    const from = entry.shown;
    const duration = Math.min(GLIDE_MAX_MS, sinceLast);
    const jump =
      document.hidden ||
      entry.epoch !== this.hiddenEpoch ||
      prefersReducedMotion() ||
      duration < 50 ||
      distanceM(from.lat, from.lng, lat, lng) > JUMP_DISTANCE_M;
    entry.epoch = this.hiddenEpoch;

    if (jump) {
      entry.anim = null;
      this.place(entry, lat, lng);
      return;
    }
    // Starts from where the marker is drawn now, so a new fix mid-glide bends smoothly.
    entry.anim = { from: { ...from }, to: { lat, lng }, start: now, duration };
    if (this.frame === null) this.frame = requestAnimationFrame(this.tick);
  }

  place(entry, lat, lng) {
    entry.shown = { lat, lng };
    entry.marker.setLngLat([lng, lat]);
    this.followers.get(entry.key)?.setLngLat([lng, lat]);
  }

  tick(now) {
    this.frame = null;
    let running = false;
    this.entries.forEach((entry) => {
      const anim = entry.anim;
      if (!anim) return;
      const t = Math.min(1, Math.max(0, (now - anim.start) / anim.duration));
      const k = easeOutCubic(t);
      this.place(entry, anim.from.lat + (anim.to.lat - anim.from.lat) * k, anim.from.lng + (anim.to.lng - anim.from.lng) * k);
      if (t >= 1) entry.anim = null;
      else running = true;
    });
    this.pushSources();
    if (running) this.frame = requestAnimationFrame(this.tick);
  }

  finishAnimations() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.entries.forEach((entry) => {
      if (!entry.anim) return;
      entry.anim = null;
      this.place(entry, entry.target.lat, entry.target.lng);
    });
    this.pushSources();
  }

  /** Accuracy circles at the markers' drawn positions (circle layer, radius in meters). */
  accuracyData() {
    const features = [];
    this.entries.forEach((entry) => {
      if (entry.accuracy === null) return;
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [entry.shown.lng, entry.shown.lat] },
        properties: { color: entry.color, radiusZ0: entry.accuracy / metersPerPixelAtZoom0(entry.shown.lat) },
      });
    });
    return { type: "FeatureCollection", features };
  }

  /**
   * Dispatch lines starting at each rescuer marker's drawn position, so they
   * follow the glide. `kind`: "road" (along the fetched route, the part
   * already walked dropped), "direct" (close range) or "straight" (no route
   * yet or none could be fetched; drawn dashed).
   */
  routeData() {
    const features = [];
    this.routes.forEach((route) => {
      const entry = this.entries.get(route.key);
      if (!entry) return;
      const pos = entry.shown;
      const target = { lat: route.lat, lng: route.lng };
      const mode =
        this.routeModes.get(route.key) ??
        nextRouteMode(undefined, distanceM(entry.target.lat, entry.target.lng, target.lat, target.lng));
      const cached = mode === "road" ? this.routeCache.get(route.key) : null;
      const coordinates = cached
        ? liveRouteLine(pos, cached.coords, target)
        : [
            [pos.lng, pos.lat],
            [route.lng, route.lat],
          ];
      const kind = cached ? "road" : mode === "direct" ? "direct" : "straight";
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates },
        properties: { color: route.color, kind },
      });
    });
    return features.length ? { type: "FeatureCollection", features } : EMPTY_COLLECTION;
  }

  pushSources() {
    // Sources are missing while the style (re)loads; setup adds them with the current data.
    this.map.getSource?.(ACCURACY_SOURCE_ID)?.setData(this.accuracyData());
    this.map.getSource?.(ROUTES_SOURCE_ID)?.setData(this.routeData());
  }
}
