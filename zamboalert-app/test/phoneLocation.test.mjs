import test from 'node:test';
import assert from 'node:assert/strict';

import { quickFix, gpsStatusLabel, LAST_KNOWN_MAX_AGE_MS } from '../src/services/phoneLocation.ts';

const NOW = 1_000_000_000;
const now = () => NOW;
const fix = (lat, ageMs = 0) => ({ lat, lng: 122, fixedAt: NOW - ageMs });
const never = () => new Promise(() => {});

test('uses a fresh fix when it arrives in time', async () => {
  const r = await quickFix({ current: async () => fix(1), lastKnown: async () => fix(2), previous: fix(3) }, 50, now);
  assert.equal(r.source, 'current');
  assert.equal(r.fix.lat, 1);
});

test('does not wait past the timeout when GPS never answers', async () => {
  const started = Date.now();
  const r = await quickFix({ current: never, lastKnown: async () => fix(2, 1000), previous: null }, 30, now);
  assert.ok(Date.now() - started < 1000);
  assert.equal(r.source, 'last-known');
  assert.equal(r.fix.lat, 2);
});

test('falls back to the previous app fix when the OS cache is empty or fails', async () => {
  const r1 = await quickFix({ current: never, lastKnown: async () => null, previous: fix(3) }, 10, now);
  assert.deepEqual([r1.source, r1.fix.lat], ['previous', 3]);
  const r2 = await quickFix({ current: async () => { throw new Error('off'); }, lastKnown: async () => { throw new Error('x'); }, previous: fix(3) }, 10, now);
  assert.deepEqual([r2.source, r2.fix.lat], ['previous', 3]);
});

test('ignores a stale OS cache and prefers the newer of cache and previous', async () => {
  const old = await quickFix({ current: never, lastKnown: async () => fix(2, LAST_KNOWN_MAX_AGE_MS + 1), previous: null }, 10, now);
  assert.deepEqual(old, { fix: null, source: 'none' });
  const newerPrev = await quickFix({ current: never, lastKnown: async () => fix(2, 5000), previous: fix(3, 100) }, 10, now);
  assert.equal(newerPrev.fix.lat, 3);
});

test('labels say why there is no GPS', () => {
  assert.equal(gpsStatusLabel('locked'), 'Locked');
  assert.equal(gpsStatusLabel('denied'), 'Permission denied');
  assert.equal(gpsStatusLabel('off'), 'Location is off');
  assert.equal(gpsStatusLabel('searching'), 'Searching…');
});
