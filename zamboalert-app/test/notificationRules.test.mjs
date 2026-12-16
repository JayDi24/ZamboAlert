import test from 'node:test';
import assert from 'node:assert/strict';

import {
  broadcastKey,
  broadcastNotification,
  broadcastTitle,
  isOtherRescuer,
  nextRescueEvent,
  notificationPermissionFrom,
  notificationPromptDecision,
  parseNotifiedBroadcasts,
  parsePushData,
  parseRescueTold,
  pollingShows,
  pushKey,
  rescueNotification,
  trayHasPush,
  wasNotificationAsked,
} from '../src/services/notificationRules.ts';

const told = (event, extra = {}) => ({
  v: 1, sosId: 'SOS-1', event, rescuer: 'Ana', assignedAt: 't1', at: 1000, ...extra,
});
const ANA = { rescuer: 'Ana', assignedAt: 't1' };
const BEN = { rescuer: 'Ben', assignedAt: 't2' };
const NOBODY = { rescuer: null, assignedAt: null };

test('a disaster warning is named after the disaster, anything else by priority', () => {
  for (const hazard of ['earthquake', 'flood', 'landslide', 'typhoon', 'tsunami', 'fire']) {
    assert.equal(broadcastTitle({ priority: 'emergency', hazard }), `${hazard.toUpperCase()} ALERT`);
  }
  assert.equal(broadcastTitle({ priority: 'emergency', hazard: null }), 'EMERGENCY BROADCAST');
  assert.equal(broadcastTitle({ priority: 'advisory' }), 'Advisory');
  assert.equal(broadcastTitle({ priority: 'info', hazard: 'toString' }), 'Information');
  assert.equal(broadcastTitle({ priority: 'constructor' }), 'Broadcast');
});

test('a broadcast notification uses the alerts channel and the push data', () => {
  assert.deepEqual(
    broadcastNotification({ id: 5, message: 'Go up', priority: 'emergency', hazard: 'tsunami', created_at: 'x' }),
    { id: 'broadcast-5', title: 'TSUNAMI ALERT', body: 'Go up', channel: 'alerts', data: { type: 'broadcast', id: 5 } },
  );
});

test('a reused id after a server reset is another broadcast', () => {
  assert.notEqual(broadcastKey({ id: 1, created_at: 'a' }), broadcastKey({ id: 1, created_at: 'b' }));
});

test('a damaged list of notified broadcasts is cleaned', () => {
  assert.deepEqual(parseNotifiedBroadcasts(['1@a', 2, null, '']), ['1@a']);
  assert.deepEqual(parseNotifiedBroadcasts({ 0: '1@a' }), []);
  assert.deepEqual(parseNotifiedBroadcasts(null), []);
});

test('the rescue texts match the spec', () => {
  const texts = ['assigned', 'arrived', 'unassigned'].map((event) => {
    const n = rescueNotification('SOS-1', event);
    assert.equal(n.id, 'sos-SOS-1');
    assert.equal(n.channel, 'rescue');
    assert.deepEqual(n.data, { type: 'sos', sosId: 'SOS-1', event });
    return [n.title, n.body];
  });
  assert.deepEqual(texts, [
    ['Help is coming', 'A rescuer has been sent to you. Stay where you are if it is safe.'],
    ['Your rescuer has arrived', 'Look around and call out so they can find you.'],
    ['Looking for another rescuer', 'Your rescuer can no longer come. Your SOS is still active.'],
  ]);
});

test('each change of the SOS status is one update', () => {
  assert.equal(nextRescueEvent(null, 'active', NOBODY), null);
  assert.equal(nextRescueEvent(null, 'assigned', ANA), 'assigned');
  // First seen when already accepted: the citizen was not told yet.
  assert.equal(nextRescueEvent(null, 'accepted', ANA), 'assigned');
  assert.equal(nextRescueEvent(told('assigned'), 'assigned', ANA), null);
  assert.equal(nextRescueEvent(told('assigned'), 'accepted', ANA), null);
  assert.equal(nextRescueEvent(told('assigned'), 'arrived', ANA), 'arrived');
  assert.equal(nextRescueEvent(null, 'arrived', ANA), 'arrived');
  assert.equal(nextRescueEvent(told('arrived'), 'arrived', ANA), null);
  assert.equal(nextRescueEvent(told('assigned'), 'active', NOBODY), 'unassigned');
  assert.equal(nextRescueEvent(told('arrived'), 'active', NOBODY), 'unassigned');
  assert.equal(nextRescueEvent(told('unassigned'), 'active', NOBODY), null);
  assert.equal(nextRescueEvent(told('unassigned'), 'assigned', ANA), 'assigned');
  for (const status of ['resolved', 'cancelled', 'something']) {
    assert.equal(nextRescueEvent(told('assigned'), status, NOBODY), null);
  }
});

test('another rescuer is told, the same one under a new name is not', () => {
  assert.equal(nextRescueEvent(told('assigned'), 'assigned', BEN), 'assigned');
  assert.equal(nextRescueEvent(told('arrived'), 'assigned', BEN), 'assigned');
  assert.equal(nextRescueEvent(told('arrived'), 'arrived', BEN), 'arrived');
  assert.equal(isOtherRescuer(ANA, { rescuer: 'Ana Cruz', assignedAt: 't1' }), false);
  assert.equal(isOtherRescuer(ANA, { rescuer: 'Ana', assignedAt: 't2' }), false);
  // A reply without the name says nothing about who it is.
  assert.equal(isOtherRescuer(ANA, NOBODY), false);
  assert.equal(isOtherRescuer(ANA, { rescuer: 'Ben', assignedAt: null }), true);
});

test('what was told counts only for the same SOS', () => {
  assert.deepEqual(parseRescueTold(told('assigned'), 'SOS-1'), told('assigned'));
  assert.equal(parseRescueTold(told('assigned'), 'SOS-2'), null);
  assert.equal(parseRescueTold(told('accepted'), 'SOS-1'), null);
  assert.equal(parseRescueTold({ ...told('assigned'), v: 2 }, 'SOS-1'), null);
  assert.equal(parseRescueTold('x', 'SOS-1'), null);
  assert.equal(parseRescueTold(told('assigned', { at: 'x', rescuer: 3 }), 'SOS-1').at, 0);
});

test('push data is read strictly', () => {
  assert.deepEqual(parsePushData({ type: 'broadcast', id: 5, more: 1 }), { type: 'broadcast', id: 5 });
  assert.deepEqual(
    parsePushData({ type: 'sos', sosId: 'S', event: 'arrived' }), { type: 'sos', sosId: 'S', event: 'arrived' },
  );
  assert.deepEqual(parsePushData({ type: 'backup', callId: 'C' }), { type: 'backup', callId: 'C' });
  for (const bad of [
    null, 'broadcast', {}, { type: 'other' }, { type: 'broadcast', id: '5' }, { type: 'sos', sosId: 'S', event: 'x' },
    { type: 'sos', event: 'arrived' }, { type: 'backup' }, { type: 'backup', callId: 7 },
  ]) {
    assert.equal(parsePushData(bad), null);
  }
  assert.equal(pushKey({ type: 'sos', sosId: 'S', event: 'arrived' }), 'sos:S:arrived');
});

test('polling shows an alert unless the push does', () => {
  const on = { inFront: true, pushAccepted: true, pushHeldBack: false };
  assert.equal(pollingShows(on), true);
  assert.equal(pollingShows({ ...on, inFront: false }), false);
  assert.equal(pollingShows({ ...on, inFront: false, pushAccepted: false }), true);
  // The app left the screen between the held-back push and the answer.
  assert.equal(pollingShows({ ...on, inFront: false, pushHeldBack: true }), true);
});

test('finds the push for an update in the notification bar', () => {
  const n = rescueNotification('S', 'assigned');
  const item = (extra) => ({ id: 'fcm', title: n.title, data: {}, at: 2000, ...extra });
  assert.equal(trayHasPush([item()], n, 1000), true);
  assert.equal(trayHasPush([item()], n, 3000), false);
  assert.equal(trayHasPush([item({ at: NaN })], n, 0), false);
  assert.equal(trayHasPush([item({ title: 'Other' })], n, 1000), false);
  assert.equal(trayHasPush([item({ data: n.data })], n, 1000), true);
  assert.equal(trayHasPush([item({ data: { ...n.data, sosId: 'T' } })], n, 1000), false);
  // Our own notification is not a push.
  assert.equal(trayHasPush([item({ id: n.id })], n, 1000), false);
});

test('reads the notification permission from the status, not from `granted`', () => {
  assert.equal(notificationPermissionFrom({ status: 'granted', canAskAgain: true }), 'granted');
  assert.equal(notificationPermissionFrom({ status: 'denied', granted: true, canAskAgain: false }), 'blocked');
  assert.equal(notificationPermissionFrom({ status: 'undetermined', canAskAgain: true }), 'denied');
});

test('the prompt is asked once, at a calm moment', () => {
  const calm = { permission: 'denied', asked: false, sosOn: false, promptsHeld: false, inFront: true };
  assert.equal(notificationPromptDecision(calm), 'ask');
  assert.equal(notificationPromptDecision({ ...calm, sosOn: true }), 'wait');
  assert.equal(notificationPromptDecision({ ...calm, promptsHeld: true }), 'wait');
  assert.equal(notificationPromptDecision({ ...calm, inFront: false }), 'wait');
  assert.equal(notificationPromptDecision({ ...calm, asked: true }), 'never');
  assert.equal(notificationPromptDecision({ ...calm, permission: 'granted' }), 'never');
  assert.equal(notificationPromptDecision({ ...calm, permission: 'blocked' }), 'never');
  assert.equal(wasNotificationAsked({ v: 1 }), true);
  assert.equal(wasNotificationAsked(null), false);
  assert.equal(wasNotificationAsked(true), false);
});
