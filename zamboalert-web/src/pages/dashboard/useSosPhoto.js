import { useEffect, useState } from "react";
import { apiFetch } from "./dashboardApi";

// The photo route needs the Authorization header, which a plain <img src>
// can't send, so photos are fetched as blobs and shown via object URLs.
// Cached per `${id}|${photoAt}` so re-hovering and the 3 s refresh never
// refetch; a new photo for the same SOS gets a new key.
const MAX_CACHED_PHOTOS = 20;
const photoCache = new Map(); // key -> { promise, url }

function evictOldest() {
  while (photoCache.size > MAX_CACHED_PHOTOS) {
    const [oldestKey, oldest] = photoCache.entries().next().value;
    photoCache.delete(oldestKey);
    if (oldest.url) URL.revokeObjectURL(oldest.url);
  }
}

function loadPhoto(key, id) {
  const cached = photoCache.get(key);
  if (cached) return cached.promise;

  const entry = { promise: null, url: null };
  entry.promise = apiFetch(`/api/sos/${encodeURIComponent(id)}/photo`)
    .then(async (response) => {
      if (!response.ok) throw new Error(`Photo request failed (${response.status}).`);
      const url = URL.createObjectURL(await response.blob());
      // If the entry was evicted while loading (rare: >20 photos in flight),
      // the URL is still handed to its viewer and simply not cached.
      if (photoCache.get(key) === entry) entry.url = url;
      return url;
    })
    .catch((error) => {
      // Forget failures so the next hover tries again.
      if (photoCache.get(key) === entry) photoCache.delete(key);
      throw error;
    });

  photoCache.set(key, entry);
  evictOldest();
  return entry.promise;
}

/**
 * Loads the photo a citizen attached to an SOS.
 * Returns { state: 'none' | 'loading' | 'ready' | 'error', url }.
 */
export function useSosPhoto(id, hasPhoto, photoAt) {
  const key = hasPhoto && id != null ? `${id}|${photoAt ?? ""}` : null;
  const [result, setResult] = useState({ key: null, state: "loading", url: null });

  useEffect(() => {
    if (key === null) return undefined;
    let active = true;
    loadPhoto(key, id).then(
      (url) => {
        if (active) setResult({ key, state: "ready", url });
      },
      () => {
        if (active) setResult({ key, state: "error", url: null });
      },
    );
    return () => {
      active = false;
    };
  }, [key, id]);

  if (key === null) return { state: "none", url: null };
  const cachedUrl = photoCache.get(key)?.url;
  if (cachedUrl) return { state: "ready", url: cachedUrl };
  if (result.key === key) return { state: result.state, url: result.url };
  return { state: "loading", url: null };
}
