import test from 'node:test';
import assert from 'node:assert/strict';

import { SOS_MOVE_UPDATE_MIN_MS, shouldSendMovedSos } from '../src/services/sosMoveUpdate.ts';

const HERE = { lat: 6.921406, lng: 122.079013 };
// 0.0001 deg of latitude is about 11.1 m.
const MOVED = { lat: HERE.lat + 0.0001, lng: HERE.lng };
const NUDGED = { lat: HERE.lat + 0.00005, lng: HERE.lng };

test('a citizen who moved 10 m or more is sent again, at most every 10 s', () => {
  const t0 = 5_000_000;
  assert.equal(shouldSendMovedSos(HERE, MOVED, t0, t0 + SOS_MOVE_UPDATE_MIN_MS), true);
  assert.equal(shouldSendMovedSos(HERE, MOVED, t0, t0 + SOS_MOVE_UPDATE_MIN_MS - 1), false);
  assert.equal(shouldSendMovedSos(HERE, NUDGED, t0, t0 + 60_000), false);
  assert.equal(shouldSendMovedSos(HERE, HERE, t0, t0 + 60_000), false);
});

test('no update for movement without both positions', () => {
  assert.equal(shouldSendMovedSos(null, MOVED, 0, 60_000), false);
  assert.equal(shouldSendMovedSos(HERE, null, 0, 60_000), false);
});
