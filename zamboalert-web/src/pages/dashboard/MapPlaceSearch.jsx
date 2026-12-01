import { useEffect, useId, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import { Loader2, MapPin, Search, X } from "lucide-react";

const SEARCH_URL = "https://api.mapbox.com/search/searchbox/v1/forward";
const PROXIMITY = "122.0790,6.9214";
const DEBOUNCE_MS = 300;
const MIN_CHARS = 2;

// Normalize one Search Box API feature; returns null when it has no usable point.
function toPlace(feature, index) {
  const coords = feature?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const [lng, lat] = coords.map(Number);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  const p = feature.properties || {};
  const name = p.name || p.full_address || p.place_formatted || "Unnamed place";
  const address = p.full_address || p.place_formatted || "";
  return {
    id: p.mapbox_id || `${lng},${lat},${index}`,
    name,
    address: address === name ? p.place_formatted || "" : address,
    type: p.feature_type || "",
    center: [lng, lat],
  };
}

function buildMarkerElement() {
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText =
    "width:28px;height:28px;border-radius:9999px;background:#dc2626;border:2px solid #fff;" +
    "box-shadow:0 4px 10px rgba(15,23,42,0.35);display:flex;align-items:center;justify-content:center;";
  const dot = document.createElement("div");
  dot.style.cssText = "width:8px;height:8px;border-radius:9999px;background:#fff;";
  el.appendChild(dot);
  return el;
}

function buildPopupContent(place) {
  const root = document.createElement("div");
  root.style.cssText = "font-family:inherit;max-width:220px;";
  const title = document.createElement("div");
  title.style.cssText = "font-size:12px;font-weight:600;color:#0f172a;";
  title.textContent = place.name;
  root.appendChild(title);
  if (place.address) {
    const addr = document.createElement("div");
    addr.style.cssText = "font-size:10px;color:#64748b;margin-top:2px;";
    addr.textContent = place.address;
    root.appendChild(addr);
  }
  return root;
}

export function MapPlaceSearch({ mapRef, token, is3D }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [status, setStatus] = useState("idle"); // idle | loading | done | error
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [hasPin, setHasPin] = useState(false);

  const containerRef = useRef(null);
  const markerRef = useRef(null);
  const abortRef = useRef(null);
  const requestIdRef = useRef(0);
  const skipQueryRef = useRef(null); // query text set by a selection; not searched again
  const is3DRef = useRef(is3D);
  is3DRef.current = is3D;

  const listId = useId();
  const optionId = (i) => `${listId}-opt-${i}`;
  const disabled = !token;
  const trimmed = query.trim();

  // Debounced search with abort + stale-response guard.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    const reqId = ++requestIdRef.current;

    if (disabled || trimmed.length < MIN_CHARS) {
      setResults([]);
      setStatus("idle");
      return undefined;
    }
    if (skipQueryRef.current !== null && skipQueryRef.current === query) {
      return undefined;
    }
    skipQueryRef.current = null;

    const timer = setTimeout(async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("loading");
      const params = new URLSearchParams({
        q: trimmed,
        access_token: token,
        proximity: PROXIMITY,
        country: "PH",
        language: "en",
        limit: "6",
      });
      try {
        const res = await fetch(`${SEARCH_URL}?${params.toString()}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (reqId !== requestIdRef.current) return;
        const features = Array.isArray(data?.features) ? data.features : [];
        setResults(features.map(toPlace).filter(Boolean));
        setHighlight(-1);
        setStatus("done");
      } catch (err) {
        if (err?.name === "AbortError" || reqId !== requestIdRef.current) return;
        setResults([]);
        setStatus("error");
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [query, trimmed, token, disabled]);

  // Abort any request and remove the pin on unmount.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      requestIdRef.current += 1;
      markerRef.current?.remove();
      markerRef.current = null;
    },
    [],
  );

  // Close the dropdown on outside click.
  useEffect(() => {
    const onDown = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const removeMarker = () => {
    markerRef.current?.remove();
    markerRef.current = null;
    setHasPin(false);
  };

  const clearSearch = () => {
    abortRef.current?.abort();
    requestIdRef.current += 1;
    skipQueryRef.current = null;
    setQuery("");
    setResults([]);
    setStatus("idle");
    setOpen(false);
    setHighlight(-1);
    removeMarker();
  };

  const selectPlace = (place) => {
    if (!place) return;
    abortRef.current?.abort();
    requestIdRef.current += 1;
    skipQueryRef.current = place.name;
    setQuery(place.name);
    setOpen(false);
    setHighlight(-1);
    setStatus("idle");

    const map = mapRef?.current;
    if (!map) return;
    const threeD = is3DRef.current;
    map.flyTo({
      center: place.center,
      zoom: 17,
      pitch: threeD ? 58 : 0,
      bearing: threeD ? -22 : 0,
      duration: 1200,
    });

    markerRef.current?.remove();
    const popup = new mapboxgl.Popup({ offset: [0, -30], closeButton: false }).setDOMContent(
      buildPopupContent(place),
    );
    markerRef.current = new mapboxgl.Marker({ element: buildMarkerElement(), anchor: "bottom" })
      .setLngLat(place.center)
      .setPopup(popup)
      .addTo(map);
    markerRef.current.togglePopup();
    setHasPin(true);
  };

  const showDropdown = open && !disabled && trimmed.length >= MIN_CHARS && (status === "done" || status === "error");
  const listOpen = showDropdown && status === "done" && results.length > 0;

  const onKeyDown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!results.length) return;
      e.preventDefault();
      setOpen(true);
      const n = results.length;
      setHighlight((h) => {
        if (e.key === "ArrowDown") return h < 0 ? 0 : (h + 1) % n;
        return h < 0 ? n - 1 : (h - 1 + n) % n;
      });
    } else if (e.key === "Enter") {
      if (!listOpen) return;
      e.preventDefault();
      selectPlace(results[highlight >= 0 ? highlight : 0]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (showDropdown) {
        setOpen(false);
        setHighlight(-1);
      } else if (query || hasPin) {
        clearSearch();
      }
    }
  };

  const loading = status === "loading";
  const showClear = !loading && (query.length > 0 || hasPin);

  return (
    <div ref={containerRef} className="relative w-full">
      <div className="flex items-center gap-2 h-[34px] px-3 bg-white/95 backdrop-blur-md rounded-xl border border-slate-200/80 shadow-md text-xs focus-within:border-red-300 focus-within:ring-2 focus-within:ring-red-100">
        <Search size={14} className="text-slate-400 shrink-0" />
        <input
          type="text"
          role="combobox"
          aria-label="Search places"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-activedescendant={listOpen && highlight >= 0 ? optionId(highlight) : undefined}
          value={query}
          disabled={disabled}
          placeholder={disabled ? "Search unavailable (no Mapbox token)" : "Search places in Zamboanga…"}
          onChange={(e) => {
            skipQueryRef.current = null;
            setQuery(e.target.value);
            setOpen(true);
            setHighlight(-1);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          className="flex-1 min-w-0 bg-transparent outline-none text-xs text-slate-800 placeholder:text-slate-400 disabled:cursor-not-allowed"
        />
        {loading ? (
          <Loader2 size={14} className="text-slate-400 animate-spin shrink-0" />
        ) : (
          showClear && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={clearSearch}
              className="text-slate-400 hover:text-slate-700 cursor-pointer shrink-0"
            >
              <X size={14} />
            </button>
          )
        )}
      </div>

      {showDropdown && (
        <div className="absolute left-0 right-0 bg-white rounded-xl border border-slate-200 shadow-lg mt-1 max-h-72 overflow-auto py-1 text-xs">
          {status === "error" ? (
            <div className="px-3 py-2 text-red-600">Search failed — check your connection</div>
          ) : results.length === 0 ? (
            <div className="px-3 py-2 text-slate-500">No places found</div>
          ) : (
            <ul id={listId} role="listbox" aria-label="Place results">
              {results.map((place, i) => {
                const active = i === highlight;
                return (
                  <li
                    key={place.id}
                    id={optionId(i)}
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setHighlight(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectPlace(place)}
                    className={`flex items-start gap-2 px-3 py-1.5 cursor-pointer ${active ? "bg-slate-50" : ""}`}
                  >
                    <MapPin size={13} className={`mt-0.5 shrink-0 ${active ? "text-red-600" : "text-slate-400"}`} />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900 truncate">{place.name}</div>
                      {place.address && <div className="text-[10px] text-slate-500 truncate">{place.address}</div>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
