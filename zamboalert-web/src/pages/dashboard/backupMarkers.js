// Backup call markers on the Tactical Map: an amber ring with a "BACKUP" tag.
//
// When the caller's own rescuer marker stands at the call, the ring goes
// around it and glides with it, so both stay readable. Otherwise the ring has
// a filled lifebuoy disc in the middle and the caller's name below.
//
// Markers are kept per call across polls, so an open popup survives them.
import mapboxgl from "mapbox-gl";
import { backupPopupLines, callerName, callerUnitAtSpot, comingLabel, positionOf, reasonLabel } from "./backupCalls";
import { renderPopupLines } from "./rescuerMarkers";

export const BACKUP_COLOR = "#f59e0b";
const RING_R = 25; // clears the 36 px SOS ring of a rescuer marker

// The marker element itself has no size: only the ring's stroke, the disc and
// the tag take clicks, so an SOS pin or rescuer inside the ring stays clickable.
const MARKER_HTML = `
  <svg width="64" height="64" viewBox="-32 -32 64 64" aria-hidden="true" style="position:absolute;left:-32px;top:-32px;pointer-events:none;filter:drop-shadow(0 2px 4px rgba(15,23,42,.35))">
    <circle r="${RING_R}" fill="${BACKUP_COLOR}" fill-opacity="0.18" stroke="#fff" stroke-width="8"></circle>
    <circle r="${RING_R}" fill="none" stroke="${BACKUP_COLOR}" stroke-width="5" style="pointer-events:stroke;cursor:pointer"></circle>
  </svg>
  <div data-backup-disc style="position:absolute;left:-15px;top:-15px;width:30px;height:30px;border-radius:9999px;background:${BACKUP_COLOR};border:2px solid #fff;color:#0f172a;display:flex;align-items:center;justify-content:center;cursor:pointer;box-sizing:border-box">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.93 4.93 4.24 4.24"/><path d="m14.83 9.17 4.24-4.24"/><path d="m14.83 14.83 4.24 4.24"/><path d="m9.17 14.83-4.24 4.24"/><circle cx="12" cy="12" r="4"/></svg>
  </div>
  <span style="position:absolute;left:0;bottom:24px;transform:translateX(-50%);background:${BACKUP_COLOR};color:#0f172a;border:2px solid #fff;border-radius:6px;padding:1px 6px;font:800 9px/12px 'JetBrains Mono',monospace;letter-spacing:.05em;white-space:nowrap;cursor:pointer;box-shadow:0 2px 6px rgba(15,23,42,.35)">BACKUP</span>
  <span data-backup-name style="position:absolute;left:0;top:32px;transform:translateX(-50%);pointer-events:none" class="bg-slate-900/90 text-white text-[9px] px-2 py-0.5 rounded-md border border-slate-700 font-semibold whitespace-nowrap shadow-lg"></span>
`;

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
        `Backup call from ${callerName(call)}, ${reasonLabel(call.reason)}, ${comingLabel(call)}`,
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
    el.style.cssText = "width:0;height:0;z-index:9"; // above the pins, just below the rescuer markers (10)
    el.innerHTML = MARKER_HTML;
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
