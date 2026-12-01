import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { LEAFLET_CSS, LEAFLET_JS } from '../src/rescuer/components/leafletAssets.ts';

const mapViewSource = readFileSync(
  new URL('../src/rescuer/components/MapView.tsx', import.meta.url),
  'utf8',
);

test('bundles the Leaflet 1.9.4 library inside the app', () => {
  assert.match(LEAFLET_JS, /Leaflet 1\.9\.4/);
  assert.match(LEAFLET_CSS, /\.leaflet-container/);
});

test('bundled Leaflet cannot close the inline <script> tag early', () => {
  assert.doesNotMatch(LEAFLET_JS, /<\/script/i);
  assert.doesNotMatch(LEAFLET_CSS, /<\/style/i);
});

test('rescuer map loads no library from a CDN, so it opens without internet', () => {
  assert.doesNotMatch(mapViewSource, /unpkg\.com|cdn\.jsdelivr|cdnjs/);
});
