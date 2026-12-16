import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PINS,
  PIN_SEEN_REFRESH_MS,
  SOS_GONE_MS,
  carryPinsToSameCitizen,
  carrySelectionToSameCitizen,
  firstSeenTimes,
  isPinned,
  parsePins,
  pinIdFor,
  pinnedIdList,
  prunePins,
  togglePin,
  trackFirstSeen,
} from '../src/rescuer/services/sosQueueState.ts';
import { rankSosQueue } from '../src/rescuer/services/sosPriority.ts';

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const min = (m) => T0 + m * 60_000;

// ── first seen ──────────────────────────────────────────────────────────

test('first seen: a new id gets now, a known id keeps its first time', () => {
  let seen = trackFirstSeen({}, ['a'], min(0));
  seen = trackFirstSeen(seen, ['a', 'b'], min(5));
  assert.deepEqual(firstSeenTimes(seen), { a: min(0), b: min(5) });
  assert.equal(seen.a.last, min(5));
});

test('first seen: a short gap keeps the first time', () => {
  let seen = trackFirstSeen({}, ['a'], min(0));
  seen = trackFirstSeen(seen, [], min(10));
  seen = trackFirstSeen(seen, ['a'], min(12));
  assert.equal(firstSeenTimes(seen).a, min(0));
});

test('first seen: an id gone for good is forgotten, and starts fresh if it comes back', () => {
  let seen = trackFirstSeen({}, ['a', 'b'], min(0));
  seen = trackFirstSeen(seen, ['b'], min(20));
  seen = trackFirstSeen(seen, ['b'], min(0) + SOS_GONE_MS + 1);
  assert.deepEqual(Object.keys(seen), ['b']);
  seen = trackFirstSeen(seen, ['a', 'b'], min(40));
  assert.equal(firstSeenTimes(seen).a, min(40));
});

test('first seen: does not change the previous map; ignores junk', () => {
  const prev = trackFirstSeen({}, ['a'], min(0));
  const next = trackFirstSeen(prev, ['a', '', null, 7], min(1));
  assert.equal(prev.a.last, min(0));
  assert.deepEqual(Object.keys(next), ['a']);
  assert.deepEqual(trackFirstSeen(undefined, undefined, min(0)), {});
  assert.deepEqual(trackFirstSeen({ x: { first: NaN, last: 1 } }, [], min(0)), {});
});

test('first seen feeds the wait of an SOS with no createdAt', () => {
  const seen = trackFirstSeen({}, ['BLE-1'], min(0));
  const out = rankSosQueue(
    [{ id: 'BLE-1', situation: 'SOS' }],
    { now: min(7), rescuer: null, firstSeenAt: firstSeenTimes(seen) },
  );
  assert.ok(out[0].reasons.includes('Waiting 7 min'));
});

// ── pins ────────────────────────────────────────────────────────────────

test('pinIdFor prefers the server SOS id', () => {
  assert.equal(pinIdFor({ id: 'srv1', serverSosId: 'srv1' }), 'srv1');
  assert.equal(pinIdFor({ id: 'LIVE-A-Maria', serverSosId: null }), 'LIVE-A-Maria');
  assert.equal(pinIdFor({ id: 'BLE-x' }), 'BLE-x');
});

test('togglePin pins at the end and unpins by entry or server id', () => {
  let pins = togglePin([], { id: 'a' }, min(0));
  pins = togglePin(pins, { id: 'x', serverSosId: 's2' }, min(1));
  assert.deepEqual(pinnedIdList(pins), ['a', 's2']);
  assert.equal(pins[1].pinnedAt, min(1));
  assert.equal(isPinned(pins, { id: 'other', serverSosId: 's2' }), true);
  pins = togglePin(pins, { id: 'other', serverSosId: 's2' }, min(2));
  assert.deepEqual(pinnedIdList(pins), ['a']);
  pins = togglePin(pins, { id: 'a' }, min(3));
  assert.deepEqual(pins, []);
});

test('togglePin keeps the pin times of the others and caps the list', () => {
  let pins = [];
  for (let i = 0; i < MAX_PINS + 3; i++) pins = togglePin(pins, { id: `p${i}` }, min(i));
  assert.equal(pins.length, MAX_PINS);
  assert.equal(pins[0].id, 'p3');
  assert.equal(pins[0].pinnedAt, min(3));
});

test('parsePins drops junk and duplicates', () => {
  const raw = [
    { id: 'a', pinnedAt: 1, seenAt: 2 },
    { id: 'a', pinnedAt: 5 },
    { id: '', pinnedAt: 1 },
    { id: 'b', pinnedAt: 'x' },
    { id: 'c', pinnedAt: 3 },
    null,
    'd',
  ];
  assert.deepEqual(parsePins(raw), [
    { id: 'a', pinnedAt: 1, seenAt: 2 },
    { id: 'c', pinnedAt: 3, seenAt: 3 },
  ]);
  assert.deepEqual(parsePins(null), []);
  assert.deepEqual(parsePins({ id: 'a' }), []);
});

test('prunePins: a closed (resolved or safe) SOS loses its pin at once', () => {
  const pins = [{ id: 's1', pinnedAt: min(0), seenAt: min(0) }];
  const out = prunePins(pins, [{ id: 's1', serverSosId: 's1', closed: true }], min(0), min(0));
  assert.deepEqual(out, []);
});

test('prunePins: a live SOS keeps its pin; seenAt refreshed at most once a minute', () => {
  const pins = [{ id: 's1', pinnedAt: min(0), seenAt: min(0) }];
  const live = [{ id: 's1', serverSosId: 's1' }];
  assert.equal(prunePins(pins, live, min(0) + PIN_SEEN_REFRESH_MS - 1, min(0)), pins);
  const out = prunePins(pins, live, min(2), min(0));
  assert.notEqual(out, pins);
  assert.deepEqual(out, [{ id: 's1', pinnedAt: min(0), seenAt: min(2) }]);
});

test('prunePins: matches a pin by the server id of a merged entry', () => {
  const pins = [{ id: 's1', pinnedAt: min(0), seenAt: min(0) }];
  const out = prunePins(pins, [{ id: 'other', serverSosId: 's1' }], min(40), min(0));
  assert.equal(out.length, 1);
});

test('prunePins: a missing SOS keeps its pin for a while, then it goes', () => {
  const pins = [{ id: 's1', pinnedAt: min(0), seenAt: min(0) }];
  assert.equal(prunePins(pins, [], min(10), min(0)), pins);
  assert.deepEqual(prunePins(pins, [], min(0) + SOS_GONE_MS + 1, min(0)), []);
});

test('prunePins: after a restart the gone clock starts at the app run start', () => {
  // Saved yesterday; the SOS lists have not arrived yet in this run.
  const pins = [{ id: 's1', pinnedAt: min(-1440), seenAt: min(-1400) }];
  assert.equal(prunePins(pins, [], min(1), min(0)), pins);
  assert.deepEqual(prunePins(pins, [], min(0) + SOS_GONE_MS + 1, min(0)), []);
});

test('prunePins: nothing to do returns the same array', () => {
  const empty = [];
  assert.equal(prunePins(empty, [{ id: 'a' }], min(0), min(0)), empty);
  const pins = [{ id: 'a', pinnedAt: min(0), seenAt: min(0) }];
  assert.equal(prunePins(pins, [{ id: 'a' }, { id: 'b', closed: true }], min(0), min(0)), pins);
});

test('pins feed rankSosQueue: pinned ranks above unpinned at the same status', () => {
  const pins = togglePin([], { id: 'b' }, min(0));
  const out = rankSosQueue(
    [{ id: 'a', situation: 'trapped' }, { id: 'b', situation: 'SOS' }],
    { now: min(1), rescuer: null, pinnedIds: pinnedIdList(pins) },
  );
  assert.deepEqual(out.map((r) => r.entry.id), ['b', 'a']);
  assert.equal(out[0].reasons[0], 'Rescue first');
});

// ── pins follow a merge (carryPinsToSameCitizen) ────────────────────────

const bleJuan = { id: 'BLE-ab12', matchName: 'Juan', matchType: 'flood', beaconSession: 0x85 };
const serverJuan = { id: 's9', serverSosId: 's9', matchName: 'Juan Dela Cruz', matchType: 'flood', beaconSession: 0x85 };

test('togglePin keeps who was pinned (name, type, session)', () => {
  const pins = togglePin([], bleJuan, min(0));
  assert.deepEqual(pins, [
    { id: 'BLE-ab12', pinnedAt: min(0), seenAt: min(0), name: 'Juan', type: 'flood', session: 0x85 },
  ]);
});

test('parsePins keeps valid who-fields and drops bad ones', () => {
  assert.deepEqual(
    parsePins([
      { id: 'a', pinnedAt: 1, seenAt: 2, name: 'Juan', type: 'flood', session: 133 },
      { id: 'b', pinnedAt: 1, name: '', type: 5, session: 'x' },
    ]),
    [
      { id: 'a', pinnedAt: 1, seenAt: 2, name: 'Juan', type: 'flood', session: 133 },
      { id: 'b', pinnedAt: 1, seenAt: 1 },
    ],
  );
});

test('a Bluetooth-only pin moves to the server SOS that merged it in, keeping order and times', () => {
  const pins = [
    { id: 'x1', pinnedAt: min(0), seenAt: min(0) },
    { id: 'BLE-ab12', pinnedAt: min(1), seenAt: min(3), name: 'Juan', type: 'flood', session: 0x85 },
    { id: 'x2', pinnedAt: min(2), seenAt: min(2) },
  ];
  const entries = [{ id: 'x1' }, { id: 'x2' }, serverJuan];
  const out = carryPinsToSameCitizen(pins, entries);
  assert.deepEqual(out.map((p) => p.id), ['x1', 's9', 'x2']);
  assert.deepEqual(out[1], {
    id: 's9',
    pinnedAt: min(1),
    seenAt: min(3),
    name: 'Juan Dela Cruz',
    type: 'flood',
    session: 0x85,
  });
  assert.equal(isPinned(out, serverJuan), true);
  // Then pruning keeps it (its entry is live), in the same place.
  assert.deepEqual(prunePins(out, entries, min(3), min(0)).map((p) => p.id), ['x1', 's9', 'x2']);
});

test('the moved pin keeps its session when the new entry has none', () => {
  const pins = togglePin([], bleJuan, min(0));
  const out = carryPinsToSameCitizen(pins, [{ id: 's9', serverSosId: 's9', matchName: 'Juan', matchType: 'flood' }]);
  assert.equal(out[0].id, 's9');
  assert.equal(out[0].session, 0x85);
});

test('a pin whose entry is still there does not move', () => {
  const pins = togglePin([], bleJuan, min(0));
  assert.equal(carryPinsToSameCitizen(pins, [bleJuan, serverJuan]), pins);
});

test('several matching entries: the pin stays as it is', () => {
  const pins = togglePin([], bleJuan, min(0));
  const out = carryPinsToSameCitizen(pins, [serverJuan, { id: 'LIVE-1A2B-Juan', matchName: 'Juan', matchType: 'flood' }]);
  assert.equal(out, pins);
});

test('another beacon session is another SOS: no move', () => {
  const pins = togglePin([], bleJuan, min(0));
  assert.equal(carryPinsToSameCitizen(pins, [{ ...serverJuan, beaconSession: 0x90 }]), pins);
});

test('another name or SOS type: no move', () => {
  const pins = togglePin([], bleJuan, min(0));
  assert.equal(carryPinsToSameCitizen(pins, [{ ...serverJuan, matchName: 'Maria' }]), pins);
  assert.equal(carryPinsToSameCitizen(pins, [{ ...serverJuan, matchType: 'fire' }]), pins);
});

test('a pin saved without a name never moves', () => {
  const pins = [{ id: 'BLE-ab12', pinnedAt: min(0), seenAt: min(0) }];
  assert.equal(carryPinsToSameCitizen(pins, [serverJuan]), pins);
});

test('no move onto an entry another pin already names', () => {
  const pins = [
    { id: 's9', pinnedAt: min(0), seenAt: min(0) },
    { id: 'BLE-ab12', pinnedAt: min(1), seenAt: min(1), name: 'Juan', type: 'flood', session: 0x85 },
  ];
  assert.equal(carryPinsToSameCitizen(pins, [serverJuan]), pins);
});

test('a move onto a closed entry lets pruning drop the pin at once', () => {
  const pins = togglePin([], bleJuan, min(0));
  const entries = [{ ...serverJuan, closed: true }];
  const moved = carryPinsToSameCitizen(pins, entries);
  assert.equal(moved[0].id, 's9');
  assert.deepEqual(prunePins(moved, entries, min(1), min(0)), []);
});

test('carry with nothing to do returns the same array', () => {
  const empty = [];
  assert.equal(carryPinsToSameCitizen(empty, [serverJuan]), empty);
  const pins = togglePin([], bleJuan, min(0));
  assert.equal(carryPinsToSameCitizen(pins, []), pins);
});

// ── the selection follows a merge (carrySelectionToSameCitizen) ─────────

test('a selected Bluetooth entry that merged into the server SOS moves the selection there', () => {
  assert.equal(carrySelectionToSameCitizen(bleJuan, [{ id: 'x1', matchName: 'Maria' }, serverJuan]), 's9');
});

test('a selected pod entry that merged into the server SOS moves too (pods drop the session)', () => {
  const pod = { id: 'LIVE-1A2B-Juan', matchName: 'Juan', matchType: 'flood', beaconSession: null };
  assert.equal(carrySelectionToSameCitizen(pod, [serverJuan]), 's9');
  // And a Bluetooth entry folded into a pod entry follows it.
  assert.equal(carrySelectionToSameCitizen(bleJuan, [{ id: 'LIVE-1A2B-Juan', matchName: 'Juan', matchType: 'flood' }]), 'LIVE-1A2B-Juan');
});

test('selection stays put while its entry is still there', () => {
  assert.equal(carrySelectionToSameCitizen(bleJuan, [bleJuan, serverJuan]), null);
});

test('selection is not carried with several matches, none, another session, name or type', () => {
  const podJuan = { id: 'LIVE-1A2B-Juan', matchName: 'Juan', matchType: 'flood' };
  assert.equal(carrySelectionToSameCitizen(bleJuan, [serverJuan, podJuan]), null);
  assert.equal(carrySelectionToSameCitizen(bleJuan, []), null);
  assert.equal(carrySelectionToSameCitizen(bleJuan, [{ ...serverJuan, beaconSession: 0x90 }]), null);
  assert.equal(carrySelectionToSameCitizen(bleJuan, [{ ...serverJuan, matchName: 'Maria' }]), null);
  assert.equal(carrySelectionToSameCitizen(bleJuan, [{ ...serverJuan, matchType: 'fire' }]), null);
});

test('only a BLE-/LIVE- selection is carried, and only with a name kept', () => {
  // A server SOS that vanished (resolved, cancelled) never hands its selection on.
  assert.equal(carrySelectionToSameCitizen({ ...serverJuan, id: 's1' }, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen({ id: 'V-001', matchName: 'Juan' }, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen({ ...bleJuan, matchName: '' }, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen({ ...bleJuan, matchName: null }, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen(null, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen(undefined, [serverJuan]), null);
  assert.equal(carrySelectionToSameCitizen(bleJuan, undefined), null);
});
