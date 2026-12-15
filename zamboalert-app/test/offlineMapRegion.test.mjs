import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  OFFLINE_MAP_STYLE_URL,
  OFFLINE_REGION,
  boundsAround,
  easeOutCubic,
  isCurrentRegionPack,
  isRegionPack,
  offlineMapBadge,
  offlineMapState,
  radiusAtZoom0,
  regionPackMetadata,
} from '../src/rescuer/services/offlineMapRegion.ts';

test('the saved area covers Zamboanga City proper', () => {
  const [west, south, east, north] = OFFLINE_REGION.bounds;
  const cityHall = { lat: 6.9394, lng: 122.0796 };
  assert.ok(west < cityHall.lng && cityHall.lng < east);
  assert.ok(south < cityHall.lat && cityHall.lat < north);
  assert.ok(OFFLINE_REGION.minZoom <= OFFLINE_REGION.maxZoom);
});

test('a pack is reused only when name, version and style all match', () => {
  const meta = regionPackMetadata();
  assert.equal(isCurrentRegionPack(meta), true);
  assert.equal(isCurrentRegionPack({ ...meta, version: OFFLINE_REGION.version - 1 }), false);
  assert.equal(isCurrentRegionPack({ ...meta, style: 'https://example.com/style.json' }), false);
  assert.equal(isCurrentRegionPack(null), false);
  // An older version is still recognised as ours, so it can be deleted.
  assert.equal(isRegionPack({ ...meta, version: 0 }), true);
  assert.equal(isRegionPack({ name: 'someone-else' }), false);
  assert.equal(meta.style, OFFLINE_MAP_STYLE_URL);
});

test('pack status maps to the header state', () => {
  assert.deepEqual(offlineMapState({ state: 'complete', percentage: 100 }), { kind: 'ready' });
  assert.deepEqual(offlineMapState({ state: 'active', percentage: 100 }), { kind: 'ready' });
  assert.deepEqual(offlineMapState({ state: 'active', percentage: 42.7 }), { kind: 'downloading', percent: 42 });
  assert.deepEqual(offlineMapState({ state: 'inactive', percentage: 10 }), { kind: 'paused', percent: 10 });
  assert.deepEqual(offlineMapState({ state: 'active', percentage: Number.NaN }), { kind: 'downloading', percent: 0 });
});

test('header badge labels', () => {
  assert.equal(offlineMapBadge({ kind: 'ready' }).label, 'OFFLINE READY');
  assert.equal(offlineMapBadge({ kind: 'downloading', percent: 5 }).label, 'SAVING 5%');
  assert.equal(offlineMapBadge({ kind: 'error', message: 'x' }).label, 'NOT SAVED');
  assert.equal(offlineMapBadge({ kind: 'checking' }).label, 'LOADING');
});

test('accuracy circle radius is true to the ground at every zoom', () => {
  const lat = 6.94;
  const r0 = radiusAtZoom0(50, lat);
  // At zoom z the map shows r0 * 2^z px; check that equals 50 m at zoom 17.
  const metersPerPx17 = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** 17);
  assert.ok(Math.abs(r0 * 2 ** 17 * metersPerPx17 - 50) < 1e-6);
  assert.equal(radiusAtZoom0(0, lat), 0);
  assert.equal(radiusAtZoom0(-5, lat), 0);
});

test('route bounds hold both points and never collapse to a dot', () => {
  const a = { lat: 6.9, lng: 122.0 };
  const b = { lat: 6.95, lng: 122.1 };
  assert.deepEqual(boundsAround(a, b), [122.0, 6.9, 122.1, 6.95]);
  const [w, s, e, n] = boundsAround(a, a);
  assert.ok(e - w >= 0.0006 - 1e-12 && n - s >= 0.0006 - 1e-12);
  assert.ok(w < a.lng && a.lng < e && s < a.lat && a.lat < n);
});

test('glide easing starts at 0, ends at 1, and clamps', () => {
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  assert.equal(easeOutCubic(2), 1);
  assert.equal(easeOutCubic(-1), 0);
  assert.ok(easeOutCubic(0.5) > 0.5);
});

test('rescuer map uses MapLibre, not a WebView', () => {
  const src = readFileSync(new URL('../src/rescuer/components/MapView.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /react-native-webview|LEAFLET_/);
  const gps = readFileSync(new URL('../src/rescuer/components/GpsMap.tsx', import.meta.url), 'utf8');
  assert.match(gps, /@maplibre\/maplibre-react-native/);
});
