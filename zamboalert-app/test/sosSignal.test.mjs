import test from 'node:test';
import assert from 'node:assert/strict';

import { silentSosWarning, sosSignal } from '../src/rescuer/services/sosSignal.ts';

const NOW = Date.parse('2026-12-14T00:00:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

test('a citizen heard just now by an online rescuer is live', () => {
  assert.deepEqual(sosSignal(ago(1), false, NOW), { live: true, text: 'live beacon', mayHaveCancelled: false });
});

test('a citizen silent for 3 minutes may be offline or may have cancelled, with how long', () => {
  assert.deepEqual(sosSignal(ago(12), false, NOW), {
    live: false,
    text: 'no signal for 12 min · citizen offline or cancelled',
    mayHaveCancelled: true,
  });
  assert.equal(sosSignal(ago(3), false, NOW).mayHaveCancelled, true);
  assert.equal(sosSignal(ago(2.9), false, NOW).mayHaveCancelled, false);
});

test('an offline rescuer is never told the beacon is live', () => {
  assert.deepEqual(sosSignal(ago(1), true, NOW), {
    live: false,
    text: 'you are offline · citizen last heard 1 min ago',
    mayHaveCancelled: false,
  });
});

test('long silences are counted in hours', () => {
  assert.equal(sosSignal(ago(150), false, NOW).text, 'no signal for 2 h · citizen offline or cancelled');
});

test('an unreadable time is not called live', () => {
  assert.deepEqual(sosSignal(undefined, false, NOW), {
    live: false,
    text: 'no recent signal · citizen offline or cancelled',
    mayHaveCancelled: true,
  });
  assert.deepEqual(sosSignal('x', true, NOW), {
    live: false,
    text: 'you are offline · last signal unknown',
    mayHaveCancelled: false,
  });
});

test('a phone clock behind the server does not give a negative age', () => {
  assert.equal(sosSignal(ago(-5), true, NOW).text, 'you are offline · citizen last heard 0 min ago');
});

test('a silent SOS warns the rescuer that it may have been cancelled offline', () => {
  assert.equal(
    silentSosWarning(sosSignal(ago(12), false, NOW)),
    'No signal for 12 min. The citizen may have cancelled without internet, or lost connection.',
  );
  assert.equal(
    silentSosWarning(sosSignal(undefined, false, NOW)),
    'No recent signal. The citizen may have cancelled without internet, or lost connection.',
  );
});

test('no cancel warning while the SOS is heard, or while the rescuer is offline', () => {
  assert.equal(silentSosWarning(sosSignal(ago(1), false, NOW)), null);
  assert.equal(silentSosWarning(sosSignal(ago(30), true, NOW)), null);
  assert.equal(silentSosWarning(null), null);
});
