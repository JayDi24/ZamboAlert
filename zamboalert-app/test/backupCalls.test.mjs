import test from 'node:test';
import assert from 'node:assert/strict';

import { createBackupApi, parseBackupCall } from '../src/rescuer/services/backupCalls.ts';
import { NOW, going, makeCall } from './support/backup.mjs';

const CALL = makeCall('call-0001', { responders: [going(2)] });

/** Runs `fn` with fetch answering `status` and `body` (a string is sent as it is). */
async function withServer(status, body, fn) {
  const real = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', auth: init?.headers?.Authorization, body: init?.body });
    if (status === 0) throw new TypeError('Network request failed');
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  try {
    return { result: await fn(createBackupApi('tok')), requests };
  } finally {
    globalThis.fetch = real;
  }
}

test('the list keeps open calls it understands', async () => {
  const { result, requests } = await withServer(200, {
    calls: [CALL, { ...CALL, id: 'closed-1', status: 'closed' }, { id: 5 }, null],
  }, (api) => api.list());
  assert.deepEqual(result, { status: 'ok', calls: [CALL] });
  assert.match(requests[0].url, /\/api\/backup-calls$/);
  assert.equal(requests[0].auth, 'Bearer tok');
});

test('every way the list can fail', async () => {
  for (const [status, body, expected] of [
    [0, '', 'offline'],
    [401, {}, 'unauthorized'],
    [404, 'Cannot GET', 'not_found'],
    [500, {}, 'error'],
    [200, '<html>Sign in to Wi-Fi</html>', 'error'],
    [200, {}, 'error'],
  ]) {
    const { result } = await withServer(status, body, (api) => api.list());
    assert.equal(result.status, expected);
  }
});

test('making a call, and the actions', async () => {
  const body = { id: 'call-0001', reason: 'equipment', peopleNeeded: 2 };
  const made = await withServer(201, { call: CALL }, (api) => api.open(body));
  assert.deepEqual(made.result, { status: 'ok', call: CALL });
  assert.deepEqual([made.requests[0].method, JSON.parse(made.requests[0].body)], ['POST', body]);
  const paths = [];
  for (const run of [(a) => a.close('x 1'), (a) => a.act('x', 'join'), (a) => a.act('x', 'arrived'), (a) => a.act('x', 'leave')]) {
    paths.push((await withServer(200, { call: CALL }, run)).requests[0].url.split('/api/backup-calls')[1]);
  }
  assert.deepEqual(paths, ['/x%201/close', '/x/join', '/x/arrived', '/x/leave']);
});

test('a refusal carries its code, message and the other open call', async () => {
  const { result } = await withServer(409, { code: 'already_open', message: 'm', call: CALL }, (api) => api.open({}));
  assert.deepEqual(result, { status: 'conflict', code: 'already_open', message: 'm', call: CALL });
});

test('every other answer', async () => {
  for (const [status, body, expected] of [
    [0, '', 'offline'],
    [400, { message: 'Invalid backup reason.' }, 'invalid'],
    [401, {}, 'unauthorized'],
    [404, 'Cannot POST', 'not_found'],
    [500, {}, 'error'],
    [200, '<html>Sign in to Wi-Fi</html>', 'error'],
  ]) {
    const { result } = await withServer(status, body, (api) => api.close('x'));
    assert.equal(result.status, expected);
    assert.ok(result.message);
  }
});

test('a call with missing parts', () => {
  assert.equal(parseBackupCall({ ...CALL, caller: null }), null);
  assert.equal(parseBackupCall({ ...CALL, status: 'x' }), null);
  const call = parseBackupCall({
    ...CALL,
    peopleNeeded: 'two',
    myState: 'x',
    caller: { name: '', lat: 5, locatedAt: new Date(NOW).toISOString() },
    responders: [{ state: 'x' }, { rescuerId: 3, state: 'arrived', lat: 1, lng: 2 }],
  });
  assert.equal(call.peopleNeeded, 1);
  assert.equal(call.myState, null);
  assert.deepEqual([call.caller.name, call.caller.lat, call.caller.online], ['Rescuer', null, false]);
  assert.equal(call.responders.length, 1);
});
