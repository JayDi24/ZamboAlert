import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLOSER_M,
  formatAge,
  stageSummary,
  HELP_STAGE_COPY,
  HELP_STAGES,
  HERE_M,
  NEARBY_M,
  helpStage,
  parseRescuerPosition,
} from '../src/services/helpProgress.ts';

const citizen = { lat: 6.9214, lng: 122.079 };
// ~111.2 m per 0.001 degree of latitude.
const north = (deg) => ({ lat: citizen.lat + deg, lng: citizen.lng });

test('thresholds', () => {
  assert.equal(HERE_M, 30);
  assert.equal(NEARBY_M, 200);
  assert.equal(CLOSER_M, 1000);
});

test('parseRescuerPosition accepts a valid position', () => {
  const at = '2026-12-13T08:00:00.000Z';
  assert.deepEqual(
    parseRescuerPosition({ lat: 6.92, lng: 122.07, accuracy: 12.5, updatedAt: at }),
    { lat: 6.92, lng: 122.07, accuracy: 12.5, updatedAt: at },
  );
  assert.deepEqual(
    parseRescuerPosition({ lat: -90, lng: 180, accuracy: null, updatedAt: at }),
    { lat: -90, lng: 180, accuracy: null, updatedAt: at },
  );
  assert.deepEqual(
    parseRescuerPosition({ lat: 0, lng: 0, accuracy: 0, updatedAt: at }),
    { lat: 0, lng: 0, accuracy: 0, updatedAt: at },
  );
  // Missing accuracy counts as unknown.
  assert.equal(parseRescuerPosition({ lat: 1, lng: 2, updatedAt: at }).accuracy, null);
});

test('parseRescuerPosition rejects anything else', () => {
  const at = '2026-12-13T08:00:00.000Z';
  for (const raw of [
    null, undefined, 'x', 5, [], {},
    { lat: 91, lng: 0, accuracy: null, updatedAt: at },
    { lat: 0, lng: -181, accuracy: null, updatedAt: at },
    { lat: NaN, lng: 0, accuracy: null, updatedAt: at },
    { lat: '6.9', lng: 122, accuracy: null, updatedAt: at },
    { lat: 6.9, lng: Infinity, accuracy: null, updatedAt: at },
    { lat: 6.9, lng: 122, accuracy: -1, updatedAt: at },
    { lat: 6.9, lng: 122, accuracy: '5', updatedAt: at },
    { lat: 6.9, lng: 122, accuracy: NaN, updatedAt: at },
    { lat: 6.9, lng: 122, accuracy: null },
    { lat: 6.9, lng: 122, accuracy: null, updatedAt: 123 },
    { lat: 6.9, lng: 122, accuracy: null, updatedAt: '' },
  ]) {
    assert.equal(parseRescuerPosition(raw), null, JSON.stringify(raw));
  }
});

test('helpStage: no rescuer assigned gives no stage', () => {
  for (const status of [null, undefined, 'active', 'resolved', 'cancelled', 'bogus']) {
    assert.deepEqual(helpStage(status, citizen, north(0.0001)), { stage: null, distanceM: null });
  }
});

test('helpStage: assigned/accepted by distance', () => {
  for (const status of ['assigned', 'accepted']) {
    assert.equal(helpStage(status, citizen, north(0.0002)).stage, 'here');      // ~22 m
    assert.equal(helpStage(status, citizen, north(0.00025)).stage, 'here');     // ~28 m
    assert.equal(helpStage(status, citizen, north(0.0003)).stage, 'nearby');    // ~33 m
    assert.equal(helpStage(status, citizen, north(0.0017)).stage, 'nearby');    // ~189 m
    assert.equal(helpStage(status, citizen, north(0.0019)).stage, 'closer');    // ~211 m
    assert.equal(helpStage(status, citizen, north(0.0089)).stage, 'closer');    // ~990 m
    assert.equal(helpStage(status, citizen, north(0.0091)).stage, 'on_the_way'); // ~1012 m
    assert.equal(helpStage(status, citizen, north(0.05)).stage, 'on_the_way');
  }
  const { distanceM } = helpStage('accepted', citizen, north(0.001));
  assert.ok(Math.abs(distanceM - 111.2) < 1, String(distanceM));
  assert.equal(helpStage('accepted', citizen, citizen).distanceM, 0);
  assert.equal(helpStage('accepted', citizen, citizen).stage, 'here');
});

test('helpStage: assigned/accepted with a point missing is on the way', () => {
  assert.deepEqual(helpStage('assigned', null, north(0.001)), { stage: 'on_the_way', distanceM: null });
  assert.deepEqual(helpStage('accepted', citizen, null), { stage: 'on_the_way', distanceM: null });
  assert.deepEqual(helpStage('accepted', null, null), { stage: 'on_the_way', distanceM: null });
  assert.deepEqual(
    helpStage('accepted', { lat: NaN, lng: 0 }, north(0.001)),
    { stage: 'on_the_way', distanceM: null },
  );
});

test('helpStage: arrived is always here', () => {
  assert.deepEqual(helpStage('arrived', null, null), { stage: 'here', distanceM: null });
  assert.deepEqual(helpStage('arrived', citizen, null), { stage: 'here', distanceM: null });
  const far = helpStage('arrived', citizen, north(0.05));
  assert.equal(far.stage, 'here');
  assert.ok(far.distanceM > 5000);
});

test('stage copy', () => {
  assert.deepEqual(HELP_STAGES, ['on_the_way', 'closer', 'nearby', 'here']);
  assert.deepEqual(HELP_STAGE_COPY.on_the_way, { step: 'On the way', sentence: 'The rescuer has not arrived yet.' });
  assert.deepEqual(HELP_STAGE_COPY.closer, { step: 'Getting closer', sentence: 'The rescuer is getting closer.' });
  assert.deepEqual(HELP_STAGE_COPY.nearby, { step: 'Nearby', sentence: 'The rescuer is nearby.' });
  assert.deepEqual(HELP_STAGE_COPY.here, { step: 'Here', sentence: 'The rescuer is here.' });
});

test('formatAge', () => {
  assert.equal(formatAge(-5), 'just now');
  assert.equal(formatAge(4000), 'just now');
  assert.equal(formatAge(12_000), '12s ago');
  assert.equal(formatAge(3 * 60_000 + 10_000), '3 min ago');
  assert.equal(formatAge(2 * 3_600_000 + 5), '2 h ago');
});

test('stageSummary', () => {
  assert.equal(stageSummary('nearby', '150 m'), 'The rescuer is nearby · 150 m away');
  assert.equal(stageSummary('nearby', null), 'The rescuer is nearby.');
  assert.equal(stageSummary('on_the_way', '2.3 km'), 'The rescuer has not arrived yet · 2.3 km away');
});
