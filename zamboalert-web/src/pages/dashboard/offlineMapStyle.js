// Map style used when the Mapbox street style cannot be downloaded (laptop
// backend with no internet). Everything here is built in, so it needs no
// network: a plain background and a latitude/longitude grid. Pods, gateways,
// range rings and routes are drawn on top as usual.
// It has no `glyphs`, so text (symbol) layers cannot be added to it.

// Area covered by the grid: Zamboanga City with a margin.
const GRID_BOUNDS = { west: 121.85, east: 122.35, south: 6.8, north: 7.2 };
// Thin line every 0.005 deg (about 550 m), strong line every 0.05 deg (about 5.5 km).
const MINOR_STEP = 0.005;
const MAJOR_EVERY = 10;

/** GeoJSON lines of the grid; `major` marks every 10th line. */
export function offlineGridGeoJSON(bounds = GRID_BOUNDS, step = MINOR_STEP) {
  const features = [];
  const round = (v) => Math.round(v * 1e6) / 1e6;
  const startLng = Math.ceil(bounds.west / step);
  const endLng = Math.floor(bounds.east / step);
  for (let i = startLng; i <= endLng; i++) {
    const lng = round(i * step);
    features.push({
      type: "Feature",
      properties: { major: i % MAJOR_EVERY === 0 },
      geometry: { type: "LineString", coordinates: [[lng, bounds.south], [lng, bounds.north]] },
    });
  }
  const startLat = Math.ceil(bounds.south / step);
  const endLat = Math.floor(bounds.north / step);
  for (let i = startLat; i <= endLat; i++) {
    const lat = round(i * step);
    features.push({
      type: "Feature",
      properties: { major: i % MAJOR_EVERY === 0 },
      geometry: { type: "LineString", coordinates: [[bounds.west, lat], [bounds.east, lat]] },
    });
  }
  return { type: "FeatureCollection", features };
}

/** Self-contained Mapbox GL style: background + grid, no network requests. */
export function offlineMapStyle() {
  return {
    version: 8,
    name: "ZamboAlert offline",
    sources: {
      "offline-grid": { type: "geojson", data: offlineGridGeoJSON() },
    },
    layers: [
      { id: "offline-background", type: "background", paint: { "background-color": "#e8edf2" } },
      {
        id: "offline-grid-minor",
        type: "line",
        source: "offline-grid",
        filter: ["!", ["get", "major"]],
        paint: { "line-color": "#c5ced8", "line-width": 0.6 },
      },
      {
        id: "offline-grid-major",
        type: "line",
        source: "offline-grid",
        filter: ["get", "major"],
        paint: { "line-color": "#94a3b8", "line-width": 1.2 },
      },
    ],
  };
}

/** True if the style can draw text (symbol layers with text-field). */
export function styleHasGlyphs(map) {
  try {
    return Boolean(map.getStyle()?.glyphs);
  } catch {
    return false;
  }
}
