// Backup call markers on the Tactical Map: a green ring with a "BACKUP" tag,
// or for a rescuer SOS (trapped or hurt) a red, pulsing ring with a
// "RESCUER SOS" tag, drawn above the other calls.
//
// When the caller's own rescuer marker stands at the call, the ring goes
// around it and glides with it, so both stay readable. Otherwise the ring has
// a filled lifebuoy disc in the middle and the caller's name below.
//
// Markers are kept per call across polls, so an open popup survives them.
import mapboxgl from "mapbox-gl";
import { backupPopupLines, callerName, callerUnitAtSpot, comingLabel, isRescuerSos, positionOf, reasonLabel } from "./backupCalls";
import { renderPopupLines } from "./rescuerMarkers";

export const BACKUP_COLOR = "#15803d";
export const RESCUER_SOS_COLOR = "#dc2626";
const RING_R = 25; // clears the 36 px SOS ring of a rescuer marker

const LIFEBUOY_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.93 4.93 4.24 4.24"/><path d="m14.83 9.17 4.24-4.24"/><path d="m14.83 14.83 4.24 4.24"/><path d="m9.17 14.83-4.24 4.24"/><circle cx="12" cy="12" r="4"/></svg>`;
const SIREN_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18v-6a5 5 0 1 1 10 0v6"/><path d="M5 21a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-1a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2z"/><path d="M21 12h1"/><path d="M18.5 4.5 18 5"/><path d="M2 12h1"/><path d="M12 2v1"/><path d="m4.929 4.929.707.707"/><path d="M12 12v6"/></svg>`;

// The marker element itself has no size: only the ring's stroke, the disc and
// the tag take clicks, so an SOS pin or rescuer inside the ring stays clickable.
// A rescuer SOS pulses (none when the browser asks for reduced motion).
function markerHtml(sos) {
  const color = sos ? RESCUER_SOS_COLOR : BACKUP_COLOR;
  const pulse = sos
    ? `<circle r="${RING_R}" fill="none" stroke="${color}" stroke-width="3" class="motion-safe:animate-ping" style="transform-origin:center;transform-box:fill-box"></circle>`
    : "";
  return `
  <svg width="64" height="64" viewBox="-32 -32 64 64" aria-hidden="true" style="position:absolute;left:-32px;top:-32px;overflow:visible;pointer-events:none;filter:drop-shadow(0 2px 4px rgba(15,23,42,.35))">
    ${pulse}
    <circle r="${RING_R}" fill="${color}" fill-opacity="0.18" stroke="#fff" stroke-width="8"></circle>
    <circle r="${RING_R}" fill="none" stroke="${color}" stroke-width="5" style="pointer-events:stroke;cursor:pointer"></circle>
  </svg>
  <div data-backup-disc style="position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:9999px;background:${color};border:2px solid #fff;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;box-sizing:border-box">
    ${sos ? SIREN_ICON : LIFEBUOY_ICON}
  </div>
  <span style="position:absolute;left:0;bottom:24px;transform:translateX(-50%);background:${color};color:#fff;border:2px solid #fff;border-radius:6px;padding:1px 6px;font:800 9px/12px 'JetBrains Mono',monospace;letter-spacing:.05em;white-space:nowrap;cursor:pointer;box-shadow:0 2px 6px rgba(15,23,42,.35)">${sos ? "RESCUER SOS" : "BACKUP"}</span>
  <span data-backup-name style="position:absolute;left:0;top:32px;transform:translateX(-50%);pointer-events:none" class="bg-slate-900/90 text-white text-[9px] px-2 py-0.5 rounded-md border border-slate-700 font-semibold whitespace-nowrap shadow-lg"></span>
`;
}

export class BackupMarkerLayer {
  constructor(map) {
    this.map = map;
    this.entries = new Map(); // call id -> { marker, el, popupContent, popupKey }
  }

  destroy() {
    this.entries.forEach((entry) => entry.marker.remove());
    this.entries.clear();
  }

  /**
   * Bring the markers in line with the open calls. `units` are the rescuer
   * markers' units and `rescuerLayer` their RescuerMarkerLayer, which moves
   * the ring along with a caller it surrounds.
   */
  sync(calls, units, rescuerLayer) {
    const located = calls.filter((call) => positionOf(call.caller));
    const live = new Set(located.map((call) => call.id));
    this.entries.forEach((entry, id) => {
      if (live.has(id)) return;
      entry.marker.remove();
      this.entries.delete(id);
    });

    const followers = new Map(); // rescuer unit key -> ring marker around it
    located.forEach((call) => {
      const at = positionOf(call.caller);
      const entry = this.entries.get(call.id) || this.createEntry(call, at);
      const unit = callerUnitAtSpot(call, units);
      entry.el.querySelector("[data-backup-disc]").style.display = unit ? "none" : "flex";
      const label = entry.el.querySelector("[data-backup-name]");
      label.style.display = unit ? "none" : "block";
      // Names and notes are typed by rescuers: always text, never HTML.
      label.textContent = callerName(call);
      entry.el.setAttribute(
        "aria-label",
        isRescuerSos(call)
          ? `Rescuer SOS from ${callerName(call)}, trapped or hurt, ${comingLabel(call)}`
          : `Backup call from ${callerName(call)}, ${reasonLabel(call.reason)}, ${comingLabel(call)}`,
      );

      const lines = backupPopupLines(call);
      const popupKey = JSON.stringify(lines);
      if (popupKey !== entry.popupKey) {
        entry.popupKey = popupKey;
        renderPopupLines(entry.popupContent, lines);
      }

      if (unit) followers.set(unit.key, entry.marker);
      else entry.marker.setLngLat([at.lng, at.lat]);
    });
    rescuerLayer?.setFollowers(followers);
  }

  createEntry(call, at) {
    const el = document.createElement("div");
    // Above the pins, just below the rescuer markers (10); a rescuer SOS above the other calls.
    // A call's kind never changes (an SOS is a new call), so the look is set once.
    el.style.cssText = `width:0;height:0;z-index:${isRescuerSos(call) ? 10 : 9}`;
    el.innerHTML = markerHtml(isRescuerSos(call));
    const popupContent = document.createElement("div");
    popupContent.style.cssText = "font-family:sans-serif;font-size:11px;padding:6px 8px;line-height:1.5";
    const marker = new mapboxgl.Marker({ element: el, anchor: "center" })
      .setLngLat([at.lng, at.lat])
      .setPopup(new mapboxgl.Popup({ offset: 42, closeButton: false, focusAfterOpen: false }).setDOMContent(popupContent))
      .addTo(this.map);
    const entry = { marker, el, popupContent, popupKey: null };
    this.entries.set(call.id, entry);
    return entry;
  }
}
