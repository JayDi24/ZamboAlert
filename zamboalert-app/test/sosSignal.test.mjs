import test from 'node:test';
import assert from 'node:assert/strict';

import { sosSignal } from '../src/rescuer/services/sosSignal.ts';

const NOW = Date.parse('2026-12-14T00:00:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

test('a citizen heard just now by an online rescuer is live', () => {
  assert.deepEqual(sosSignal(ago(1), false, NOW), { live: true, text: 'live beacon' });
});

test('a citizen silent for 3 minutes is shown as offline, with how long', () => {
  assert.deepEqual(sosSignal(ago(12), false, NOW), {
    live: false,
    text: 'citizen offline · no signal for 12 min',
  });
});

test('an offline rescuer is never told the beacon is live', () => {
  assert.deepEqual(sosSignal(ago(1), true, NOW), {
    live: false,
    text: 'you are offline · citizen last heard 1 min ago',
  });
});

test('long silences are counted in hours', () => {
  assert.equal(sosSignal(ago(150), false, NOW).text, 'citizen offline · no signal for 2 h');
});

test('an unreadable time is not called live', () => {
  assert.deepEqual(sosSignal(undefined, false, NOW), { live: false, text: 'citizen offline · no recent signal' });
  assert.deepEqual(sosSignal('x', true, NOW), { live: false, text: 'you are offline · last signal unknown' });
});

test('a phone clock behind the server does not give a negative age', () => {
  assert.equal(sosSignal(ago(-5), true, NOW).text, 'you are offline · citizen last heard 0 min ago');
});
