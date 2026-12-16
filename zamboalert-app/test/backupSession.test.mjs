import test from 'node:test';
import assert from 'node:assert/strict';

import { BACKUP_POLL_MS, BACKUP_POLL_RARE_MS, createBackupSession } from '../src/rescuer/services/backupSession.ts';
import { NOT_FOUND, NOW, OFFLINE, going, makeCall, ok, scriptedApi, settle, storage } from './support/backup.mjs';

const DRAFT = { reason: 'medical', peopleNeeded: 1, note: '', sosId: null };

function phone({ online = true } = {}) {
  const p = {
    ownStore: storage(),
    marksStore: storage(),
    api: scriptedApi(),
    time: NOW,
    front: true,
    assigned: false,
    notices: [],
    vibrated: 0,
    unauthorized: 0,
    state: null,
    nextId: 1,
    start: async () => {
      p.session?.stop();
      p.api = scriptedApi();
      p.session = createBackupSession({
        api: online ? p.api : null,
        own: { load: p.ownStore.load, save: p.ownStore.save },
        alerts: {
          load: p.marksStore.load,
          save: p.marksStore.save,
          shouldNotify: async () => true,
          shownByPush: async () => false,
          post: async () => true,
          dismiss: async () => {},
          vibrate: () => { p.vibrated += 1; },
          inFront: () => p.front,
        },
        getFix: () => null,
        isAssigned: () => p.assigned,
        onState: (state) => { p.state = state; },
        onNotice: (n) => p.notices.push(n.title),
        onUnauthorized: () => { p.unauthorized += 1; },
        now: () => p.time,
        newId: () => `mine-${p.nextId++}`,
      });
      await p.session.ready;
    },
    /** Starts a poll; its answer comes from `api.last().answer(...)`. */
    poll: async () => {
      void p.session.poll();
      await settle();
    },
    polled: async (calls) => {
      await p.poll();
      await p.api.last().answer({ status: 'ok', calls });
    },
    shown: () => p.state.calls.map((c) => [c.id, c.myState]),
  };
  return p;
}

async function started(options) {
  const p = phone(options);
  await p.start();
  return p;
}

const A = makeCall('a');
const comingA = makeCall('a', { myState: 'coming', responders: [going(7)] });

test('the list: other calls, newest first, the own one apart', async () => {
  const p = await started();
  await p.polled([A, makeCall('b', { createdAt: new Date(NOW).toISOString() }), makeCall('m', { mine: true })]);
  assert.deepEqual(p.shown(), [['b', null], ['a', null]]);
  assert.equal(p.state.own.call.id, 'm');
  assert.equal(p.state.online, true);
  assert.equal(p.state.syncedAt, NOW);
});

test('a failed list keeps the last one, with its age', async () => {
  const p = await started();
  await p.polled([A]);
  p.time += 60_000;
  await p.poll();
  await p.api.last().answer({ status: 'offline' });
  assert.deepEqual(p.shown(), [['a', null]]);
  assert.deepEqual([p.state.online, p.state.syncedAt], [false, NOW]);
});

test('a server without backup calls: none, and asked rarely', async () => {
  const p = await started();
  await p.polled([A]);
  assert.equal(p.session.pollDelay(), BACKUP_POLL_MS);
  await p.poll();
  await p.api.last().answer({ status: 'not_found' });
  assert.deepEqual(p.shown(), []);
  assert.equal(p.session.pollDelay(), BACKUP_POLL_RARE_MS);
  await p.polled([A]);
  assert.equal(p.session.pollDelay(), BACKUP_POLL_MS);
  // Nothing was forgotten meanwhile.
  assert.equal(p.vibrated, 1);
});

test('one list at a time; an urgent one runs after it', async () => {
  const p = await started();
  await p.poll();
  await p.poll();
  assert.deepEqual(p.api.kinds(), ['list']);
  void p.session.poll(true);
  await p.api.last().answer({ status: 'ok', calls: [] });
  assert.deepEqual(p.api.kinds(), ['list', 'list']);
  await p.api.last().answer({ status: 'ok', calls: [A] });
  assert.equal(p.api.sent.length, 2);
});

test('a list asked for before a join never undoes it', async () => {
  const p = await started();
  await p.polled([A]);
  await p.poll();
  const oldList = p.api.last();
  const joined = p.session.join('a');
  await settle();
  assert.deepEqual(p.state.busy, { id: 'a', action: 'join' });
  await p.api.last().answer(ok(comingA));
  assert.equal(await joined, true);
  assert.deepEqual(p.shown(), [['a', 'coming']]);
  await oldList.answer({ status: 'ok', calls: [A] });
  assert.deepEqual(p.shown(), [['a', 'coming']]);
  // It asks again at once.
  assert.equal(p.api.last().kind, 'list');
  await p.api.last().answer({ status: 'ok', calls: [comingA] });
  assert.deepEqual(p.notices, []);
});

test('a list that arrives while a tap is being answered is left out', async () => {
  const p = await started();
  await p.polled([A]);
  const joined = p.session.join('a');
  await settle();
  const join = p.api.last();
  await p.polled([comingA]);
  assert.deepEqual(p.shown(), [['a', null]]);
  await join.answer(ok(comingA));
  assert.equal(await joined, true);
  assert.deepEqual([p.shown(), p.notices], [[['a', 'coming']], []]);
});

test('a refused join shows the reason and looks again', async () => {
  const p = await started();
  await p.polled([A]);
  const joined = p.session.join('a');
  await settle();
  await p.api.last().answer({ status: 'conflict', code: 'full', message: 'Enough rescuers are already coming.', call: null });
  assert.equal(await joined, false);
  assert.deepEqual(p.notices, ['Could not answer the backup call']);
  assert.equal(p.api.last().kind, 'list');
  assert.equal(p.state.busy, null);
});

test('joining a call that has closed takes it away', async () => {
  const p = await started();
  await p.polled([A]);
  const joined = p.session.join('a');
  await settle();
  await p.api.last().answer({ status: 'conflict', code: 'closed', message: 'This backup call is already closed.', call: null });
  assert.equal(await joined, false);
  assert.deepEqual(p.shown(), []);
});

test('a join without an answer: the next list tells that it arrived', async () => {
  const p = await started();
  await p.polled([A]);
  const joined = p.session.join('a');
  await settle();
  await p.api.last().answer(OFFLINE);
  assert.equal(await joined, false);
  await p.api.last().answer({ status: 'ok', calls: [comingA] });
  assert.deepEqual(p.notices, ['Could not answer the backup call', 'You are going to back up Juan']);
});

test('arrived and leave', async () => {
  const p = await started();
  await p.polled([comingA]);
  const arrived = p.session.arrived('a');
  await settle();
  await p.api.last().answer(ok({ ...comingA, myState: 'arrived' }));
  assert.equal(await arrived, true);
  assert.deepEqual(p.shown(), [['a', 'arrived']]);
  const left = p.session.leave('a');
  await settle();
  await p.api.last().answer(ok(A));
  assert.equal(await left, true);
  await p.polled([A]);
  assert.deepEqual([p.shown(), p.notices], [[['a', null]], []]);
});

test('leaving a closed call: its myState still says coming, so the status counts', async () => {
  const p = await started();
  await p.polled([comingA]);
  const left = p.session.leave('a');
  await settle();
  await p.api.last().answer(ok({ ...comingA, status: 'closed' }));
  assert.equal(await left, true);
  assert.deepEqual([p.shown(), p.notices], [[], []]);
});

test('one answer at a time', async () => {
  const p = await started();
  await p.polled([A, makeCall('b')]);
  void p.session.join('a');
  await settle();
  assert.equal(await p.session.join('b'), false);
  assert.deepEqual(p.api.kinds(), ['list', 'act a join']);
});

test('an own call takes this rescuer off the one they were going to, silently', async () => {
  const p = await started();
  await p.polled([comingA]);
  await p.session.call(DRAFT);
  await settle();
  await p.api.last().answer(ok(makeCall('mine-1', { mine: true })));
  assert.deepEqual(p.shown(), [['a', null]]);
  assert.equal(p.state.own.call.id, 'mine-1');
  await p.api.last().answer({ status: 'ok', calls: [A, makeCall('mine-1', { mine: true })] });
  assert.deepEqual(p.notices, ['Backup call sent']);
});

test('a list asked for before the own call was opened does not close it', async () => {
  const p = await started();
  await p.poll();
  const oldList = p.api.last();
  await p.session.call(DRAFT);
  await settle();
  await p.api.last().answer(ok(makeCall('mine-1', { mine: true })));
  await oldList.answer({ status: 'ok', calls: [] });
  assert.equal(p.state.own.call.id, 'mine-1');
  await p.api.last().answer({ status: 'ok', calls: [makeCall('mine-1', { mine: true })] });
  assert.deepEqual(p.notices, ['Backup call sent']);
});

test('an own open call is taken over on sign-in, and closed elsewhere is told', async () => {
  const p = await started();
  await p.polled([makeCall('m', { mine: true })]);
  assert.equal(p.state.own.call.id, 'm');
  await p.polled([]);
  assert.equal(p.state.own, null);
  assert.deepEqual(p.notices, ['Your backup call was closed']);
});

test('an offline session: nothing is asked or sent, the own call waits', async () => {
  const p = await started({ online: false });
  await p.session.call(DRAFT);
  await p.poll();
  await p.session.retry();
  assert.equal(await p.session.join('a'), false);
  assert.deepEqual(p.api.kinds(), []);
  assert.equal(p.state.own.problem, 'offline');
});

test('401 is reported once and stops everything', async () => {
  const p = await started();
  await p.poll();
  await p.api.last().answer({ status: 'unauthorized' });
  await p.poll();
  assert.equal(p.unauthorized, 1);
  assert.equal(p.api.sent.length, 1);
});

test('notices wait until the app is on the screen', async () => {
  const p = await started();
  await p.polled([comingA]);
  p.front = false;
  await p.polled([]);
  assert.deepEqual(p.notices, []);
  p.front = true;
  p.session.cameToFront();
  p.session.cameToFront();
  assert.deepEqual(p.notices, ["Juan's backup call is closed"]);
});

test('signed out during a request: its answer changes nothing', async () => {
  const p = await started();
  await p.polled([A]);
  const before = p.state;
  const joined = p.session.join('a');
  await settle();
  const busy = p.state;
  await p.poll();
  p.session.stop();
  await p.api.sent[1].answer(ok(comingA));
  await p.api.sent[2].answer({ status: 'ok', calls: [] });
  assert.equal(await joined, false);
  assert.equal(p.state, busy);
  assert.deepEqual(before.calls, busy.calls);
  assert.deepEqual(p.notices, []);
});

test('closing the own call is retried, also after a restart', async () => {
  const p = await started();
  await p.polled([makeCall('m', { mine: true })]);
  p.session.cancelOwn();
  await settle();
  assert.equal(p.state.own, null);
  assert.equal(p.state.closePending, true);
  await p.api.last().answer(OFFLINE);
  await p.start();
  void p.session.retry();
  await settle();
  assert.deepEqual(p.api.kinds(), ['close m']);
  await p.api.last().answer(NOT_FOUND);
  assert.equal(p.state.closePending, false);
});
