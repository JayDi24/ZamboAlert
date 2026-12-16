import test from 'node:test';
import assert from 'node:assert/strict';

import { createRescueAlerts } from '../src/services/rescueAlerts.ts';

const START = 1_000_000;

/** A phone whose storage survives `alerts()` being called again (an app restart). */
function phone() {
  const p = {
    saved: null,
    posted: [],
    dismissed: [],
    front: true,
    accepted: false,
    heldBack: new Set(),
    shownByPush: new Set(),
    permission: true,
    sinceAsked: [],
    time: START + 5000,
    alerts: () => createRescueAlerts({
      load: async () => (p.saved === null ? null : JSON.parse(p.saved)),
      save: async (told) => { p.saved = JSON.stringify(told); },
      clear: async () => { p.saved = null; },
      post: async (n) => {
        if (p.permission) p.posted.push(n.data.event);
        return p.permission;
      },
      dismiss: async (id) => { p.dismissed.push(id); },
      inFront: () => p.front,
      pushAccepted: async () => p.accepted,
      pushHeldBack: (key) => p.heldBack.has(key),
      shownByPush: async (n, since) => {
        p.sinceAsked.push(since);
        return p.shownByPush.has(n.data.event);
      },
      now: () => p.time,
    }),
  };
  return p;
}

const status = (value, extra = {}) => ({
  sosId: 'S',
  status: value,
  rescuer: value === 'active' ? null : 'Ana',
  assignedAt: value === 'active' ? null : 't1',
  startedAt: START,
  isCurrent: () => true,
  ...extra,
});

test('heartbeat and poll bringing the same change notify once', async () => {
  const p = phone();
  const a = p.alerts();
  await a.update(status('active'));
  await Promise.all([a.update(status('assigned')), a.update(status('assigned')), a.update(status('accepted'))]);
  await Promise.all([a.update(status('arrived')), a.update(status('arrived'))]);
  await a.update(status('active'));
  await a.update(status('active'));
  assert.deepEqual(p.posted, ['assigned', 'arrived', 'unassigned']);
});

test('a restart does not repeat what was told', async () => {
  const p = phone();
  await p.alerts().update(status('assigned'));
  const again = p.alerts();
  await again.update(status('accepted'));
  assert.deepEqual(p.posted, ['assigned']);
  await again.update(status('arrived'));
  assert.deepEqual(p.posted, ['assigned', 'arrived']);
});

test('another rescuer is told, also when the first reply had no name', async () => {
  const p = phone();
  const a = p.alerts();
  await a.update(status('assigned', { rescuer: null, assignedAt: null }));
  await a.update(status('assigned'));
  assert.deepEqual(p.posted, ['assigned']);
  await a.update(status('assigned', { rescuer: 'Ben', assignedAt: 't2' }));
  assert.deepEqual(p.posted, ['assigned', 'assigned']);
});

test('a reply of an SOS that ended, or of another account, notifies nothing', async () => {
  const p = phone();
  await p.alerts().update(status('assigned', { isCurrent: () => false }));
  assert.deepEqual(p.posted, []);
  assert.equal(p.saved, null);
});

test('an SOS that ends while the update is being checked notifies nothing', async () => {
  const p = phone();
  p.accepted = true;
  let calls = 0;
  await p.alerts().update(status('assigned', { isCurrent: () => (calls += 1) === 1 }));
  assert.equal(calls, 2);
  assert.deepEqual(p.posted, []);
  assert.equal(p.saved, null);
});

test('in the background the push shows it; polling leaves it untold', async () => {
  const p = phone();
  const a = p.alerts();
  p.accepted = true;
  p.front = false;
  await a.update(status('assigned'));
  assert.deepEqual(p.posted, []);
  assert.equal(p.saved, null);

  // Back in front, the push is there: told, without a second alert.
  p.front = true;
  p.shownByPush.add('assigned');
  await a.update(status('assigned'));
  assert.deepEqual(p.posted, []);
  assert.equal(JSON.parse(p.saved).event, 'assigned');
  assert.deepEqual(p.sinceAsked, [START]);
});

test('a push that never came is shown when the app is back', async () => {
  const p = phone();
  const a = p.alerts();
  p.accepted = true;
  p.front = false;
  await a.update(status('assigned'));
  p.front = true;
  await a.update(status('assigned'));
  assert.deepEqual(p.posted, ['assigned']);
});

test('a push from before the last update does not count as this one', async () => {
  const p = phone();
  const a = p.alerts();
  p.accepted = true;
  await a.update(status('assigned'));
  p.time += 60_000;
  await a.update(status('active'));
  assert.deepEqual(p.sinceAsked, [START, START + 5000]);
});

test('without a push token, polling notifies in the background too', async () => {
  const p = phone();
  p.front = false;
  await p.alerts().update(status('assigned'));
  assert.deepEqual(p.posted, ['assigned']);
});

test('a push held back in front is shown even if the app left the screen since', async () => {
  const p = phone();
  p.accepted = true;
  p.front = false;
  p.heldBack.add('sos:S:assigned');
  await p.alerts().update(status('assigned'));
  assert.deepEqual(p.posted, ['assigned']);
  assert.deepEqual(p.sinceAsked, []);
});

test('with notifications off nothing is marked as told', async () => {
  const p = phone();
  const a = p.alerts();
  p.permission = false;
  await a.update(status('assigned'));
  assert.equal(p.saved, null);
  p.permission = true;
  await a.update(status('assigned'));
  assert.deepEqual(p.posted, ['assigned']);
});

test('the end of the SOS takes its notification away, also after a restart', async () => {
  const p = phone();
  await p.alerts().update(status('assigned'));
  const again = p.alerts();
  await again.end();
  assert.deepEqual(p.dismissed, ['sos-S']);
  assert.equal(p.saved, null);
  await again.end();
  assert.deepEqual(p.dismissed, ['sos-S']);
  // A new SOS starts from nothing.
  await again.update(status('assigned', { sosId: 'S2' }));
  assert.deepEqual(p.posted, ['assigned', 'assigned']);
});

test('a storage error does not stop later updates', async () => {
  const posted = [];
  let fail = true;
  const a = createRescueAlerts({
    load: async () => {
      if (fail) throw new Error('disk');
      return null;
    },
    save: async () => {},
    clear: async () => {},
    dismiss: async () => {},
    post: async (n) => { posted.push(n.data.event); return true; },
    inFront: () => true,
    pushAccepted: async () => false,
    pushHeldBack: () => false,
    shownByPush: async () => false,
  });
  await a.update(status('assigned'));
  assert.deepEqual(posted, []);
  fail = false;
  await a.update(status('assigned'));
  assert.deepEqual(posted, ['assigned']);
});
