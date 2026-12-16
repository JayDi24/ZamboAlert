import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createBackupAlerts,
  findMyRescuerId,
  goingChange,
  parseBackupMarks,
  wasSentByOfficial,
} from '../src/rescuer/services/backupAlerts.ts';
import { NOW, going, iso, makeCall, storage } from './support/backup.mjs';

/** A phone whose storage survives `start()` being called again (an app restart). */
function phone() {
  const p = {
    store: storage(),
    time: NOW,
    front: true,
    permission: true,
    accepted: false,
    byPush: new Set(),
    sinceAsked: [],
    posted: [],
    dismissed: [],
    vibrated: 0,
    notices: [],
    start: async () => {
      p.alerts?.stop();
      p.alerts = createBackupAlerts({
        load: p.store.load,
        save: p.store.save,
        shouldNotify: async () => p.front || !p.accepted,
        shownByPush: async (n, since) => {
          p.sinceAsked.push(since);
          return p.byPush.has(n.data.callId);
        },
        post: async (n) => {
          if (p.permission) p.posted.push(`${n.title} ${n.data.callId}`);
          return p.permission;
        },
        dismiss: async (id) => { p.dismissed.push(id); },
        vibrate: () => { p.vibrated += 1; },
        inFront: () => p.front,
        onNotice: (n) => p.notices.push(n.title),
        onChange: () => {},
        now: () => p.time,
      });
      await p.alerts.ready;
      return p.alerts;
    },
    check: async (calls, assigned = false) => {
      p.alerts.check(calls, p.time, assigned);
      await p.alerts.idle();
      p.time += 5_000;
    },
  };
  return p;
}

const A = makeCall('a');
const B = makeCall('b', { createdAt: iso(NOW) });

test('a new call: vibration and notification once, also after a restart', async () => {
  const p = phone();
  await p.start();
  await p.check([A]);
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated], [['Backup needed a'], 1]);
  await p.start();
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated], [['Backup needed a'], 1]);
  await p.check([A, B]);
  assert.deepEqual([p.posted, p.vibrated], [['Backup needed a', 'Backup needed b'], 2]);
});

test('never for the own call', async () => {
  const p = phone();
  await p.start();
  await p.check([makeCall('a', { mine: true })]);
  assert.deepEqual([p.posted, p.vibrated], [[], 0]);
});

test('older than 30 min at the first check: only the card; found later: told', async () => {
  const p = phone();
  const old = makeCall('old', { createdAt: iso(NOW - 31 * 60_000) });
  await p.start();
  await p.check([old]);
  await p.check([old]);
  assert.deepEqual([p.posted, p.vibrated], [[], 0]);

  const q = phone();
  await q.start();
  await q.check([]);
  await q.check([old]);
  assert.equal(q.vibrated, 1);
});

test('in the background the push tells; back in front it is not told again', async () => {
  const p = phone();
  p.front = false;
  p.accepted = true;
  await p.start();
  await p.check([]);
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated, p.store.last()?.told ?? []], [[], 0, []]);
  p.front = true;
  p.byPush.add('a');
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated], [[], 0]);
  assert.deepEqual(p.store.last().told, ['a']);
  // Looked for pushes since the last check without the call.
  assert.deepEqual(p.sinceAsked, [NOW]);
});

test('the push did not come: told when the app is in front again', async () => {
  const p = phone();
  p.front = false;
  p.accepted = true;
  await p.start();
  await p.check([A]);
  p.front = true;
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated], [['Backup needed a'], 1]);
});

test('without the permission: it vibrates once and stays untold', async () => {
  const p = phone();
  p.permission = false;
  await p.start();
  await p.check([A]);
  await p.check([A]);
  assert.equal(p.vibrated, 1);
  assert.deepEqual(p.store.last().told, []);
  p.permission = true;
  await p.check([A]);
  assert.deepEqual([p.posted, p.vibrated], [['Backup needed a'], 1]);
});

test('closed: its notification goes, and nothing about it is kept', async () => {
  const p = phone();
  await p.start();
  await p.check([A, B]);
  p.alerts.hide('a');
  assert.deepEqual(p.alerts.hidden(), ['a']);
  await p.check([B]);
  assert.deepEqual(p.dismissed, ['backup-a']);
  assert.deepEqual(p.store.last().hidden, []);
  assert.deepEqual(p.store.last().told, ['b']);
});

test('"Not now" is kept over a restart', async () => {
  const p = phone();
  await p.start();
  await p.check([A]);
  p.alerts.hide('a');
  await p.start();
  assert.deepEqual(p.alerts.hidden(), ['a']);
  await p.check([A]);
  assert.deepEqual(p.alerts.hidden(), ['a']);
});

// ── The call this rescuer goes to ────────────────────────────────────────────

const coming = (me = {}, others = []) =>
  makeCall('a', { myState: 'coming', responders: [...others, going(7, me)] });

test('the own join is not news', async () => {
  const p = phone();
  await p.start();
  await p.check([A]);
  p.alerts.asking('a', 'join');
  p.alerts.answered(coming());
  await p.check([coming()]);
  assert.deepEqual([p.notices, p.vibrated], [[], 1]);
});

test('sent by an official: told and vibrated once, also after a restart', async () => {
  const p = phone();
  await p.start();
  await p.check([]);
  const sent = coming({ sentByOfficial: true });
  await p.check([sent]);
  await p.check([sent]);
  await p.start();
  await p.check([sent]);
  assert.deepEqual([p.notices, p.vibrated, p.posted], [['You were sent as backup'], 1, []]);
});

test('sent by an official in the background: the push tells, or the app does', async () => {
  for (const accepted of [true, false]) {
    const p = phone();
    p.front = false;
    p.accepted = accepted;
    await p.start();
    await p.check([]);
    await p.check([coming({ sentByOfficial: true })]);
    assert.deepEqual(p.posted, accepted ? [] : ['You were sent as backup a']);
    assert.equal(p.vibrated, 0);
  }
});

test('the app was closed when the official sent them', async () => {
  const p = phone();
  await p.start();
  await p.check([]);
  await p.start();
  await p.check([coming({ sentByOfficial: true })]);
  assert.deepEqual(p.notices, ['You were sent as backup']);
});

test('who of the responders this rescuer is', () => {
  assert.equal(findMyRescuerId([makeCall('m', { mine: true, caller: { rescuerId: 7 } })]), 7);
  assert.equal(findMyRescuerId([coming({}, [going(8, { state: 'arrived' })])]), 7);
  assert.equal(findMyRescuerId([coming({}, [going(8)])]), null);
  assert.equal(findMyRescuerId([A]), null);
});

test('sent by an official, or the own tap', () => {
  const mixed = coming({ sentByOfficial: true }, [going(8)]);
  // Known which one is this rescuer.
  assert.equal(wasSentByOfficial(mixed, 7, true), true);
  assert.equal(wasSentByOfficial(mixed, 8, false), false);
  // Not known: all the same, or else the own tap decides.
  assert.equal(wasSentByOfficial(coming({ sentByOfficial: true }), null, true), true);
  assert.equal(wasSentByOfficial(coming(), null, false), false);
  assert.equal(wasSentByOfficial(mixed, null, true), false);
  assert.equal(wasSentByOfficial(mixed, null, false), true);
});

const NONE = { asked: null, rescuerId: 7, assigned: false };
const KNOWN = { id: 'a', name: 'Juan Cruz' };

test('what changed about the call they go to', () => {
  const change = (known, calls, context) => goingChange(known, calls, { ...NONE, ...context })?.kind ?? null;
  assert.equal(change(null, [A]), null);
  assert.equal(change(KNOWN, [coming()]), null);
  assert.equal(change(KNOWN, []), 'callClosed');
  assert.equal(change(KNOWN, [A]), 'removed');
  // The answer to their own tap was lost.
  assert.equal(change(KNOWN, [A], { asked: { id: 'a', action: 'leave', at: NOW } }), null);
  assert.equal(change(null, [coming()], { asked: { id: 'a', action: 'join', at: NOW } }), 'joined');
  assert.equal(change(null, [coming()]), null);
});

test('given an assignment: the card goes back and they are told why', async () => {
  const p = phone();
  await p.start();
  p.alerts.answered(coming());
  await p.check([A], true);
  await p.check([A], true);
  assert.deepEqual(p.notices, ['You are no longer going to back up Juan']);
  assert.equal(p.vibrated, 0);
});

test('a lost "Can\'t go" explains the change for a while, not for ever', async () => {
  const p = phone();
  await p.start();
  p.alerts.answered(coming());
  p.alerts.asking('a', 'leave');
  await p.check([coming()]);
  p.time += 40_000;
  await p.check([coming()]);
  await p.check([A]);
  assert.deepEqual(p.notices, ['You are no longer going to back up Juan']);
});

test('signed out: nothing more is told or saved', async () => {
  const p = phone();
  await p.start();
  p.alerts.check([A], p.time, false);
  p.alerts.stop();
  await p.alerts.idle();
  assert.deepEqual([p.posted, p.vibrated], [[], 0]);
});

test('damaged marks are skipped', () => {
  const empty = { v: 1, told: [], buzzed: [], hidden: [], going: null, asked: null, rescuerId: null };
  assert.deepEqual(parseBackupMarks('x'), empty);
  assert.deepEqual(
    parseBackupMarks({ told: ['a', 4], hidden: 'b', going: { id: 1 }, asked: { id: 'a', action: 'x' }, rescuerId: 'z' }),
    { ...empty, told: ['a'] },
  );
});
