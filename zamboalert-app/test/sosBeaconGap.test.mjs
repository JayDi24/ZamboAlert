import test from 'node:test';
import assert from 'node:assert/strict';

import { BEACON_GAP_MS, addResolved, marksEndedByBeacon, markKey, parseResolved } from '../src/rescuer/services/sosResolution.ts';

const T0 = Date.parse('2026-12-14T00:00:00Z');
const s = (sec) => T0 + sec * 1000;
// Juan's server SOS marked safe at T0; the server closed it.
const marks = addResolved([], { id: 'SOS-1', serverSosId: 'SOS-1', matchName: 'Juan', matchType: 'flood' }, T0)
  .map((m) => ({ ...m, sosId: 'SOS-1' }));
const pod = { id: 'LIVE-AB12CD34-Juan', matchName: 'Juan', matchType: 'flood' };
const phone = { id: 'BLE-1', matchName: 'Juan', matchType: 'flood' };

test('a beacon heard without a gap since the mark stays hidden', () => {
  const heard = new Map();
  for (let t = 0; t <= 300; t += 10) {
    assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, T0 - 60_000, s(t)), [], `at ${t}s`);
  }
});

test('a beacon first heard well after the mark is a new SOS (citizen re-sent it offline)', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(marks, [], heard, T0 - 60_000, s(120)), []);
  assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, T0 - 60_000, s(180)), marks);
});

test('a beacon gone for 30 s and heard again (pod or this phone) is a new SOS', () => {
  for (const ref of [pod, phone]) {
    const heard = new Map();
    marksEndedByBeacon(marks, [ref], heard, T0, s(5));
    assert.deepEqual(marksEndedByBeacon(marks, [], heard, T0, s(20)), []);
    assert.deepEqual(marksEndedByBeacon(marks, [ref], heard, T0, s(5) + BEACON_GAP_MS - 1), []);
    assert.deepEqual(marksEndedByBeacon(marks, [ref], heard, T0, s(5) + BEACON_GAP_MS - 1 + BEACON_GAP_MS), marks);
  }
});

test('after an app restart a beacon still on stays hidden', () => {
  const heard = new Map();
  const restart = s(3600);
  assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, restart, restart + 5_000), []);
  assert.deepEqual(heard.get(markKey(marks[0])), { at: restart + 5_000, session: null });
});

test('a new server SOS or another citizen does not touch the mark', () => {
  const heard = new Map();
  const newServer = { id: 'SOS-2', serverSosId: 'SOS-2', matchName: 'Juan', matchType: 'flood' };
  const other = { id: 'LIVE-AB12CD34-Maria', matchName: 'Maria', matchType: 'flood' };
  assert.deepEqual(marksEndedByBeacon(marks, [newServer, other], heard, T0, s(600)), []);
  assert.equal(heard.size, 0);
});

test('an expired mark is left alone', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, T0, T0 + 7 * 3600_000), []);
});

test('asking twice (a double render) gives the same answer', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, T0 - 60_000, s(180)), marks);
  assert.deepEqual(marksEndedByBeacon(marks, [pod], heard, T0 - 60_000, s(180)), marks);
});

// The beacon session byte: a phone that hears the beacon itself knows which SOS press it is.
const S1 = 0x91;
const S2 = 0xb4;
const phoneS = (session) => ({ id: 'BLE-1', matchName: 'Juan', matchType: 'flood', beaconSession: session });
const markedFromPhone = addResolved([], phoneS(S1), T0);

test('a mark made from this phone records the beacon session', () => {
  assert.equal(markedFromPhone[0].beaconSession, S1);
  assert.equal(marks[0].beaconSession, undefined);
});

test('the same session stays hidden after any gap (walked away, app in the background)', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S1)], heard, T0, s(5)), []);
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [], heard, T0, s(600)), []);
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S1)], heard, T0, s(1200)), []);
  // Also on a fresh run first hearing it long after the mark.
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S1)], new Map(), T0, s(3000)), []);
});

test('another session is a new SOS at once, even with no gap (cancelled and re-sent offline)', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S1)], heard, T0, s(5)), []);
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S2)], heard, T0, s(10)), markedFromPhone);
  // Asking twice gives the same answer.
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [phoneS(S2)], heard, T0, s(10)), markedFromPhone);
});

test('a mark with no session learns it from this phone, then follows it', () => {
  const heard = new Map();
  // Marked from the server SOS; the phone hears the same beacon soon after.
  assert.deepEqual(marksEndedByBeacon(marks, [phoneS(S1)], heard, T0, s(5)), []);
  assert.deepEqual(heard.get(markKey(marks[0])), { at: s(5), session: S1 });
  // Out of range for 10 min and back with the same session: still hidden.
  assert.deepEqual(marksEndedByBeacon(marks, [phoneS(S1)], heard, T0, s(605)), []);
  // A new press: shows.
  assert.deepEqual(marksEndedByBeacon(marks, [phoneS(S2)], heard, T0, s(610)), marks);
});

test('heard only through a pod (no session), the 30 s gap rule still applies', () => {
  const heard = new Map();
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [pod], heard, T0, s(5)), []);
  assert.deepEqual(marksEndedByBeacon(markedFromPhone, [pod], heard, T0, s(5) + BEACON_GAP_MS), markedFromPhone);
});

test('the session survives a restart in the stored mark', () => {
  const stored = parseResolved(JSON.parse(JSON.stringify(markedFromPhone)));
  assert.equal(stored[0].beaconSession, S1);
  assert.equal(parseResolved([{ ...markedFromPhone[0], beaconSession: 3 }])[0].beaconSession, undefined);
});
