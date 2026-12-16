import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DISTANCE_BUCKET_M,
  formatWait,
  levelLabel,
  rankSosQueue,
  sosLevel,
  togglePinned,
} from '../src/rescuer/services/sosPriority.ts';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const R = { lat: 6.9214, lng: 122.079 };
const minAgo = (m) => new Date(NOW - m * 60000).toISOString();
// ~111 m per 0.001 deg latitude.
const north = (m) => ({ lat: R.lat + m / 111195, lng: R.lng, hasGpsFix: true });

const sos = (id, extra = {}) => ({ id, situation: 'SOS', silent: false, hasGpsFix: false, ...extra });
const ids = (ranked) => ranked.map((r) => r.entry.id);
const ctx = (extra = {}) => ({ now: NOW, rescuer: null, ...extra });

test('empty or missing list gives an empty queue', () => {
  assert.deepEqual(rankSosQueue([], ctx()), []);
  assert.deepEqual(rankSosQueue(undefined, ctx()), []);
});

test('ranks are 1-based and in order', () => {
  const out = rankSosQueue([sos('b'), sos('a'), sos('c')], ctx());
  assert.deepEqual(ids(out), ['a', 'b', 'c']);
  assert.deepEqual(out.map((r) => r.rank), [1, 2, 3]);
});

test('safe is excluded (any case)', () => {
  const out = rankSosQueue([sos('a', { situation: 'safe' }), sos('b'), sos('c', { situation: 'Safe' })], ctx());
  assert.deepEqual(ids(out), ['b']);
});

test('situation levels: every app situation', () => {
  assert.equal(sosLevel(sos('a')), 'normal');
  assert.equal(sosLevel(sos('a', { situation: 'injured' })), 'critical');
  assert.equal(sosLevel(sos('a', { situation: 'trapped' })), 'critical');
  assert.equal(sosLevel(sos('a', { situation: 'lost or unable to move' })), 'critical');
  assert.equal(sosLevel(sos('a', { situation: 'TRAPPED' })), 'critical');
  assert.equal(sosLevel(sos('a', { situation: 'something new' })), 'normal');
  assert.equal(sosLevel(sos('a', { situation: undefined })), 'normal');
});

test('silent goes last even if assigned, pinned and critical', () => {
  const out = rankSosQueue(
    [sos('loud'), sos('quiet', { silent: true, situation: 'trapped', createdAt: minAgo(60) })],
    ctx({ assignedId: 'quiet', pinnedIds: ['quiet'] }),
  );
  assert.deepEqual(ids(out), ['loud', 'quiet']);
});

test('among silent ones the same rules apply', () => {
  const out = rankSosQueue(
    [sos('s1', { silent: true }), sos('s2', { silent: true, situation: 'injured' }), sos('x')],
    ctx(),
  );
  assert.deepEqual(ids(out), ['x', 's2', 's1']);
});

test('assigned first, matched by id or serverSosId', () => {
  const list = [sos('a', { situation: 'trapped' }), sos('b', { serverSosId: '42' })];
  assert.deepEqual(ids(rankSosQueue(list, ctx({ assignedId: '42' }))), ['b', 'a']);
  assert.deepEqual(ids(rankSosQueue(list, ctx({ assignedId: 'b' }))), ['b', 'a']);
  assert.deepEqual(ids(rankSosQueue(list, ctx({ assignedId: null }))), ['a', 'b']);
});

test('assigned beats pinned', () => {
  const out = rankSosQueue([sos('p'), sos('as')], ctx({ assignedId: 'as', pinnedIds: ['p'] }));
  assert.deepEqual(ids(out), ['as', 'p']);
});

test('pinned before unpinned, by pin order; serverSosId pins too', () => {
  const list = [sos('a', { situation: 'trapped' }), sos('b'), sos('c', { serverSosId: '9' }), sos('d')];
  const out = rankSosQueue(list, ctx({ pinnedIds: ['d', '9'] }));
  assert.deepEqual(ids(out), ['d', 'c', 'a', 'b']);
});

test('pinned beats critical and longer wait', () => {
  const out = rankSosQueue(
    [sos('crit', { situation: 'trapped', createdAt: minAgo(90) }), sos('pin')],
    ctx({ pinnedIds: ['pin'] }),
  );
  assert.deepEqual(ids(out), ['pin', 'crit']);
});

test('critical beats longer wait', () => {
  const out = rankSosQueue(
    [sos('old', { createdAt: minAgo(120) }), sos('crit', { situation: 'injured', createdAt: minAgo(1) })],
    ctx(),
  );
  assert.deepEqual(ids(out), ['crit', 'old']);
});

test('needsLevel raises the level to the higher of the two', () => {
  const list = [sos('a', { createdAt: minAgo(30) }), sos('b', { needsLevel: 'high' }), sos('c', { needsLevel: 'critical' })];
  const out = rankSosQueue(list, ctx());
  assert.deepEqual(ids(out), ['c', 'b', 'a']);
  assert.deepEqual(out.map((r) => r.level), ['critical', 'high', 'normal']);
  // never lowers
  assert.equal(sosLevel(sos('x', { situation: 'trapped', needsLevel: 'normal' })), 'critical');
  assert.equal(sosLevel(sos('x', { situation: 'trapped', needsLevel: 'high' })), 'critical');
  assert.equal(sosLevel(sos('x', { needsLevel: null })), 'normal');
  assert.equal(sosLevel(sos('x', { needsLevel: 'bogus' })), 'normal');
});

test('high sits between critical and normal', () => {
  const out = rankSosQueue(
    [sos('n', { createdAt: minAgo(50) }), sos('h', { needsLevel: 'high', createdAt: minAgo(5) }), sos('c', { situation: 'trapped' })],
    ctx(),
  );
  assert.deepEqual(ids(out), ['c', 'h', 'n']);
});

test('longer wait first', () => {
  const out = rankSosQueue(
    [sos('a', { createdAt: minAgo(2) }), sos('b', { createdAt: minAgo(10) }), sos('c', { createdAt: minAgo(5) })],
    ctx(),
  );
  assert.deepEqual(ids(out), ['b', 'c', 'a']);
});

test('waits in the same minute do not reorder (falls to id)', () => {
  const list = [
    sos('z', { createdAt: new Date(NOW - 5 * 60000 - 50000).toISOString() }),
    sos('a', { createdAt: new Date(NOW - 5 * 60000 - 5000).toISOString() }),
  ];
  assert.deepEqual(ids(rankSosQueue(list, ctx())), ['a', 'z']);
  // a few seconds later still the same
  assert.deepEqual(ids(rankSosQueue(list, ctx({ now: NOW + 4000 }))), ['a', 'z']);
});

test('firstSeenAt is used when createdAt is missing or invalid', () => {
  const list = [sos('a'), sos('b', { createdAt: 'not a date' }), sos('c', { createdAt: minAgo(3) })];
  const out = rankSosQueue(list, ctx({ firstSeenAt: { a: NOW - 8 * 60000, b: NOW - 20 * 60000 } }));
  assert.deepEqual(ids(out), ['b', 'a', 'c']);
});

test('unknown start counts as 0 wait', () => {
  const out = rankSosQueue([sos('a'), sos('b', { createdAt: 'bad' }), sos('c', { createdAt: minAgo(1) })], ctx());
  assert.deepEqual(ids(out), ['c', 'a', 'b']);
  assert.ok(!out[1].reasons.some((r) => r.startsWith('Waiting')));
});

test('future createdAt is clamped to 0 wait', () => {
  const out = rankSosQueue([sos('fut', { createdAt: minAgo(-10) }), sos('a')], ctx());
  assert.deepEqual(ids(out), ['a', 'fut']);
});

test('nearer first with a rescuer position', () => {
  const out = rankSosQueue(
    [sos('far', north(500)), sos('near', north(50)), sos('mid', north(200))],
    ctx({ rescuer: R }),
  );
  assert.deepEqual(ids(out), ['near', 'mid', 'far']);
});

test('distances in the same 10 m bucket tie (falls to id)', () => {
  assert.equal(DISTANCE_BUCKET_M, 10);
  const out = rankSosQueue([sos('a', north(101)), sos('b', north(98))], ctx({ rescuer: R }));
  assert.deepEqual(ids(out), ['a', 'b']);
  const out2 = rankSosQueue([sos('a', north(120)), sos('b', north(98))], ctx({ rescuer: R }));
  assert.deepEqual(ids(out2), ['b', 'a']);
});

test('direct-heard without GPS counts as 0 m', () => {
  const out = rankSosQueue(
    [sos('gps', north(30)), sos('ble', { signalSource: 'direct' })],
    ctx({ rescuer: R }),
  );
  assert.deepEqual(ids(out), ['ble', 'gps']);
  assert.ok(out[0].reasons.includes('In Bluetooth range'));
});

test('no GPS (pod or unknown source) sorts after known distances', () => {
  const out = rankSosQueue(
    [sos('a', { signalSource: 'pod' }), sos('b'), sos('far', north(3000))],
    ctx({ rescuer: R }),
  );
  assert.deepEqual(ids(out), ['far', 'a', 'b']);
  assert.ok(out[0].reasons.includes('3.0 km away'));
});

test('invalid lat/lng or hasGpsFix false means unknown distance', () => {
  const out = rankSosQueue(
    [
      sos('nan', { hasGpsFix: true, lat: NaN, lng: 122 }),
      sos('nofix', { hasGpsFix: false, lat: R.lat, lng: R.lng }),
      sos('range', { hasGpsFix: true, lat: 95, lng: 122 }),
      sos('ok', north(900)),
    ],
    ctx({ rescuer: R }),
  );
  assert.deepEqual(ids(out), ['ok', 'nan', 'nofix', 'range']);
});

test('no rescuer position skips distance', () => {
  const out = rankSosQueue([sos('b', north(10)), sos('a', north(900))], ctx({ rescuer: null }));
  assert.deepEqual(ids(out), ['a', 'b']);
  assert.ok(!out.some((r) => r.reasons.some((x) => x.endsWith('away'))));
  const bad = rankSosQueue([sos('b', north(10)), sos('a', north(900))], ctx({ rescuer: { lat: NaN, lng: 0 } }));
  assert.deepEqual(ids(bad), ['a', 'b']);
});

test('wait beats distance', () => {
  const out = rankSosQueue(
    [sos('near', { ...north(20), createdAt: minAgo(1) }), sos('far', { ...north(800), createdAt: minAgo(4) })],
    ctx({ rescuer: R }),
  );
  assert.deepEqual(ids(out), ['far', 'near']);
});

test('reasons list only what applies, in order', () => {
  const out = rankSosQueue(
    [sos('a', { situation: 'trapped', createdAt: minAgo(6), ...north(180) })],
    ctx({ rescuer: R, assignedId: 'a', pinnedIds: ['a'] }),
  );
  assert.deepEqual(out[0].reasons, ['Assigned to you', 'Rescue first', 'Trapped', 'Waiting 6 min', '180 m away']);
  assert.equal(out[0].level, 'critical');
  const plain = rankSosQueue([sos('b')], ctx());
  assert.deepEqual(plain[0].reasons, []);
  const silent = rankSosQueue([sos('c', { silent: true, situation: 'lost or unable to move' })], ctx());
  assert.deepEqual(silent[0].reasons, ["Lost / can't move", 'Not heard lately']);
});

test('need labels: the first two follow the situation in the reasons', () => {
  const out = rankSosQueue(
    [
      sos('a', {
        situation: 'trapped',
        createdAt: minAgo(6),
        needsLevel: 'critical',
        needLabels: ['Bleeding / injured', 'Trapped / buried', "Can't move"],
      }),
    ],
    ctx(),
  );
  assert.deepEqual(out[0].reasons, ['Trapped', 'Bleeding / injured', 'Trapped / buried', 'Waiting 6 min']);
  const one = rankSosQueue([sos('b', { needsLevel: 'normal', needLabels: ['Food / water'] })], ctx());
  assert.deepEqual(one[0].reasons, ['Food / water']);
  // Labels never change the order or the level by themselves; needsLevel does.
  const labelsOnly = rankSosQueue([sos('c', { needLabels: ['Trapped / buried'] })], ctx());
  assert.equal(labelsOnly[0].level, 'normal');
});

test('need labels: empty, missing or malformed lists add nothing', () => {
  for (const needLabels of [[], null, undefined, 'Trapped', [null, '', '  ', 3]]) {
    const out = rankSosQueue([sos('a', { needLabels })], ctx());
    assert.deepEqual(out[0].reasons, []);
  }
});

test('a trapped citizen (needs) ranks above a plain SOS that waited longer', () => {
  const out = rankSosQueue(
    [
      sos('plain', { createdAt: minAgo(20) }),
      sos('trapped', { createdAt: minAgo(2), needsLevel: 'critical', needLabels: ['Trapped / buried'] }),
    ],
    ctx(),
  );
  assert.deepEqual(ids(out), ['trapped', 'plain']);
  assert.equal(out[0].level, 'critical');
  assert.deepEqual(out[0].reasons, ['Trapped / buried', 'Waiting 2 min']);
});

test('determinism: shuffled input gives the same output', () => {
  const list = [
    sos('a', { situation: 'trapped', createdAt: minAgo(3), ...north(100) }),
    sos('b', { createdAt: minAgo(30) }),
    sos('c', { silent: true }),
    sos('d', { signalSource: 'direct' }),
    sos('e', { situation: 'injured', createdAt: minAgo(3), ...north(40) }),
    sos('f', { serverSosId: '77' }),
    sos('g', north(100)),
    sos('h', north(100)),
    sos('i', { situation: 'safe' }),
    sos('j', { needsLevel: 'high' }),
  ];
  const c = ctx({ rescuer: R, assignedId: '77', pinnedIds: ['g'], firstSeenAt: { d: NOW - 7 * 60000 } });
  const expected = ids(rankSosQueue(list, c));
  assert.deepEqual(expected, ['f', 'g', 'e', 'a', 'j', 'b', 'd', 'h', 'c']);
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let n = 0; n < 25; n++) {
    const shuffled = [...list];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.deepEqual(ids(rankSosQueue(shuffled, c)), expected);
  }
});

test('input is not mutated and entries are returned by reference', () => {
  const list = [sos('b'), sos('a')];
  const copy = JSON.parse(JSON.stringify(list));
  const out = rankSosQueue(list, ctx());
  assert.deepEqual(list, copy);
  assert.equal(out[0].entry, list[1]);
});

test('levelLabel', () => {
  assert.equal(levelLabel('critical'), 'CRITICAL');
  assert.equal(levelLabel('high'), 'HIGH');
  assert.equal(levelLabel('normal'), 'NORMAL');
});

test('formatWait', () => {
  assert.equal(formatWait(0), '<1 min');
  assert.equal(formatWait(0.5), '<1 min');
  assert.equal(formatWait(-3), '<1 min');
  assert.equal(formatWait(NaN), '<1 min');
  assert.equal(formatWait(1), '1 min');
  assert.equal(formatWait(6), '6 min');
  assert.equal(formatWait(59), '59 min');
  assert.equal(formatWait(60), '1 h');
  assert.equal(formatWait(65), '1 h 5 min');
  assert.equal(formatWait(125), '2 h 5 min');
});

test('togglePinned adds at the end, removes if present, no duplicates', () => {
  assert.deepEqual(togglePinned([], 'a'), ['a']);
  assert.deepEqual(togglePinned(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(togglePinned(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(togglePinned(['a', 'a', 'b'], 'c'), ['a', 'b', 'c']);
  assert.deepEqual(togglePinned(['a', 'b', 'a'], 'a'), ['b']);
  const orig = ['x'];
  togglePinned(orig, 'y');
  assert.deepEqual(orig, ['x']);
});
