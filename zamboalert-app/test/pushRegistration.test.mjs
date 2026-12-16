import test from 'node:test';
import assert from 'node:assert/strict';

import { createPushRegistration, parsePushRegistration } from '../src/services/pushRegistration.ts';

const ANA = { userId: 'ana', sessionToken: 'session-ana' };
const BEN = { userId: 'ben', sessionToken: 'session-ben' };

/** A phone whose storage survives `start()` being called again (an app restart). */
function phone() {
  const p = {
    saved: null,
    token: 'ExponentPushToken[1]',
    tokenCalls: 0,
    // null = no network.
    status: 200,
    calls: [],
    // A promise here holds every request until it resolves.
    gate: null,
    start: () => createPushRegistration({
      getToken: async () => {
        p.tokenCalls += 1;
        if (!p.token) throw new Error('no Firebase');
        return p.token;
      },
      load: async () => (p.saved === null ? null : JSON.parse(p.saved)),
      save: async (record) => { p.saved = JSON.stringify(record); },
      clear: async () => { p.saved = null; },
      baseUrl: 'http://x',
      platform: 'android',
      fetchFn: async (url, init) => {
        p.calls.push([init.method, url, init.headers.Authorization, JSON.parse(init.body)]);
        if (p.gate) await p.gate;
        if (p.status === null) throw new Error('offline');
        return { status: p.status };
      },
    }),
  };
  return p;
}

const URL_ = 'http://x/api/push-token';
const sent = (p) => p.calls.map(([method, , auth]) => `${method} ${auth.replace('Bearer session-', '')}`);

test('signing in registers the phone once', async () => {
  const p = phone();
  const r = p.start();
  assert.equal(await r.acceptedFor('ana'), false);
  await r.signedIn(ANA);
  assert.deepEqual(p.calls, [
    ['PUT', URL_, 'Bearer session-ana', { token: 'ExponentPushToken[1]', platform: 'android' }],
  ]);
  assert.equal(await r.acceptedFor('ana'), true);
  assert.equal(await r.acceptedFor('ben'), false);
  await r.retry();
  assert.equal(p.calls.length, 1);
});

test('each app start registers again, and the earlier record counts meanwhile', async () => {
  const p = phone();
  await p.start().signedIn(ANA);
  p.status = null;
  const again = p.start();
  await again.signedIn(ANA);
  assert.equal(p.calls.length, 2);
  assert.equal(await again.acceptedFor('ana'), true);
});

test('without Firebase nothing is sent, and it is tried only when the app returns', async () => {
  const p = phone();
  p.token = null;
  const r = p.start();
  await r.signedIn(ANA);
  assert.deepEqual([p.tokenCalls, p.calls.length], [1, 0]);
  assert.equal(await r.acceptedFor('ana'), false);
  await Promise.all([r.retry(), r.retry()]);
  assert.equal(p.tokenCalls, 2);
  await r.signedOut(ANA);
  assert.equal(p.calls.length, 0);
});

test('offline keeps what the server had; a refusal does not', async () => {
  const p = phone();
  const r = p.start();
  await r.signedIn(ANA);
  for (const status of [null, 500, 429, 408]) {
    p.status = status;
    await r.signedIn({ ...ANA });
    assert.equal(await r.acceptedFor('ana'), true, `status ${status}`);
  }
  p.status = 400;
  await r.signedIn({ ...ANA });
  assert.equal(await r.acceptedFor('ana'), false);
  assert.equal(p.saved, null);
});

test('a changed token is sent, and until the server has it no push is expected', async () => {
  const p = phone();
  const r = p.start();
  await r.signedIn(ANA);
  p.token = 'ExponentPushToken[2]';
  p.status = null;
  await r.tokenChanged();
  assert.equal(p.calls.at(-1)[3].token, 'ExponentPushToken[2]');
  assert.equal(await r.acceptedFor('ana'), false);
  p.status = 200;
  await r.retry();
  assert.equal(await r.acceptedFor('ana'), true);
});

test('a changed token with nobody signed in sends nothing', async () => {
  const p = phone();
  await p.start().tokenChanged();
  assert.deepEqual([p.tokenCalls, p.calls.length], [0, 0]);
});

test('signing out removes the token with the old session', async () => {
  const p = phone();
  const r = p.start();
  await r.signedIn(ANA);
  await r.signedOut(ANA);
  assert.deepEqual(p.calls[1], ['DELETE', URL_, 'Bearer session-ana', { token: 'ExponentPushToken[1]' }]);
  assert.equal(p.saved, null);
  assert.equal(await r.acceptedFor('ana'), false);
});

test('signing out when the token can no longer be read removes the saved one', async () => {
  const p = phone();
  await p.start().signedIn(ANA);
  p.token = null;
  const again = p.start();
  await again.signedIn(ANA);
  await again.signedOut(ANA);
  assert.deepEqual(p.calls.at(-1), ['DELETE', URL_, 'Bearer session-ana', { token: 'ExponentPushToken[1]' }]);
});

test('the next account is registered after the removal of the last one', async () => {
  const p = phone();
  const r = p.start();
  await r.signedIn(ANA);
  let release;
  p.gate = new Promise((resolve) => { release = resolve; });
  // Neither call is waited for, as on the phone.
  const out = r.signedOut(ANA);
  const signedIn = r.signedIn(BEN);
  assert.equal(await r.acceptedFor('ana'), false);
  assert.equal(await r.acceptedFor('ben'), false);
  release();
  await Promise.all([out, signedIn]);
  assert.deepEqual(sent(p), ['PUT ana', 'DELETE ana', 'PUT ben']);
  assert.equal(await r.acceptedFor('ben'), true);
});

test('signing out while the registration is on its way still removes the token', async () => {
  const p = phone();
  const r = p.start();
  let release;
  p.gate = new Promise((resolve) => { release = resolve; });
  const signedIn = r.signedIn(ANA);
  while (p.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const out = r.signedOut(ANA);
  release();
  await Promise.all([signedIn, out]);
  assert.deepEqual(sent(p), ['PUT ana', 'DELETE ana']);
  assert.equal(p.saved, null);
  assert.equal(await r.acceptedFor('ana'), false);
});

test('a damaged saved record is ignored', () => {
  assert.equal(parsePushRegistration({ v: 1, userId: 'a' }), null);
  assert.equal(parsePushRegistration({ v: 2, userId: 'a', token: 't' }), null);
  assert.equal(parsePushRegistration('x'), null);
  assert.deepEqual(parsePushRegistration({ v: 1, userId: 'a', token: 't', x: 1 }), { v: 1, userId: 'a', token: 't' });
});
