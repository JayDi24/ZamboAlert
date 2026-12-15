import test from 'node:test';
import assert from 'node:assert/strict';

import { FIX_RANK, betterFix, formatFixAge, sameBeaconSession, toMs, validFix } from '../src/rescuer/services/sosFix.ts';

const NOW = Date.parse('2026-12-15T10:00:00Z');
const gps = (msAgo, extra = {}) => ({ fixRank: FIX_RANK.citizenGps, fixAt: msAgo === null ? null : NOW - msAgo, ...extra });

test('a better kind of position wins', () => {
  assert.equal(betterFix({ fixRank: FIX_RANK.none }, { fixRank: FIX_RANK.approx }), true);
  assert.equal(betterFix({ fixRank: FIX_RANK.approx }, { fixRank: FIX_RANK.podGps }), true);
  assert.equal(betterFix({ fixRank: FIX_RANK.podGps }, gps(60_000)), true);
  assert.equal(betterFix(gps(60_000), { fixRank: FIX_RANK.podGps, fixAt: NOW }), false);
  assert.equal(betterFix({}, { fixRank: FIX_RANK.approx }), true);
});

test('between two citizen GPS fixes the newer wins', () => {
  assert.equal(betterFix(gps(60_000), gps(5_000)), true);
  assert.equal(betterFix(gps(5_000), gps(60_000)), false);
  assert.equal(betterFix(gps(5_000), gps(5_000)), false);
  assert.equal(betterFix(gps(null), gps(5_000)), true);
  assert.equal(betterFix(gps(5_000), gps(null)), false);
});

test('same lower kind: the first one stays', () => {
  assert.equal(betterFix({ fixRank: FIX_RANK.podGps, fixAt: NOW - 9000 }, { fixRank: FIX_RANK.podGps, fixAt: NOW }), false);
  assert.equal(betterFix({ fixRank: FIX_RANK.approx }, { fixRank: FIX_RANK.approx }), false);
});

test('validFix rejects 0,0, out of range and non-numbers', () => {
  assert.deepEqual(validFix(-6.5, -122.1), { lat: -6.5, lng: -122.1 });
  assert.equal(validFix(0, 0), null);
  assert.equal(validFix(91, 0), null);
  assert.equal(validFix(null, 122), null);
  assert.equal(validFix(Number.NaN, 1), null);
});

test('formatFixAge and toMs', () => {
  assert.equal(formatFixAge(NOW - 8_000, NOW), '8 s ago');
  assert.equal(formatFixAge(NOW - 180_000, NOW), '3 min ago');
  assert.equal(formatFixAge(NOW - 2 * 3_600_000, NOW), '2 h ago');
  assert.equal(formatFixAge(null, NOW), null);
  assert.equal(toMs('2026-12-15T10:00:00Z'), NOW);
  assert.equal(toMs('nope'), null);
  assert.equal(toMs(null), null);
});

test('beacon sessions: equal or unknown may be the same SOS', () => {
  assert.equal(sameBeaconSession(0x81, 0x81), true);
  assert.equal(sameBeaconSession(0x81, null), true);
  assert.equal(sameBeaconSession(undefined, 0x90), true);
  assert.equal(sameBeaconSession(0x81, 0x90), false);
});
