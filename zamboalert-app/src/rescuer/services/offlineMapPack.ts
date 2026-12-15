// Keeps the Zamboanga City street map saved on the phone (a MapLibre offline
// pack). Started by the first map that subscribes; later maps reuse the state.
import { OfflineManager, type OfflinePack, type OfflinePackStatus } from '@maplibre/maplibre-react-native';
import {
  OFFLINE_MAP_STYLE_URL,
  OFFLINE_REGION,
  isCurrentRegionPack,
  isRegionPack,
  offlineMapState,
  regionPackMetadata,
  type OfflineMapState,
} from './offlineMapRegion';

type Listener = (state: OfflineMapState) => void;

let current: OfflineMapState = { kind: 'checking' };
let running = false;
const listeners = new Set<Listener>();

function emit(state: OfflineMapState) {
  current = state;
  listeners.forEach((listener) => listener(state));
}

const onProgress = (_pack: OfflinePack, status: OfflinePackStatus) => emit(offlineMapState(status));
// A failed tile is retried by MapLibre; a later progress event replaces this.
const onError = (_pack: OfflinePack, error: { message: string }) =>
  emit({ kind: 'error', message: error.message });

async function ensurePack() {
  running = true;
  try {
    OfflineManager.setProgressEventThrottle(500);
    const packs = await OfflineManager.getPacks();
    const saved = packs.find((pack) => isCurrentRegionPack(pack.metadata));

    // Older versions of the region pack free their tiles.
    for (const pack of packs) {
      if (pack !== saved && isRegionPack(pack.metadata)) {
        await OfflineManager.deletePack(pack.id).catch(() => undefined);
      }
    }

    if (saved) {
      const status = await saved.status();
      emit(offlineMapState(status));
      if (status.state !== 'complete' && status.percentage < 100) {
        await OfflineManager.addListener(saved.id, onProgress, onError);
        await saved.resume();
      }
      return;
    }

    emit({ kind: 'downloading', percent: 0 });
    await OfflineManager.createPack(
      {
        mapStyle: OFFLINE_MAP_STYLE_URL,
        bounds: [...OFFLINE_REGION.bounds],
        minZoom: OFFLINE_REGION.minZoom,
        maxZoom: OFFLINE_REGION.maxZoom,
        metadata: regionPackMetadata(),
      },
      onProgress,
      onError,
    );
  } catch (err) {
    emit({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    // The next map that opens tries again.
    running = false;
  }
}

/** Calls `listener` now and on every change; starts the download once. */
export function subscribeOfflineMap(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  if (!running) void ensurePack();
  return () => {
    listeners.delete(listener);
  };
}
