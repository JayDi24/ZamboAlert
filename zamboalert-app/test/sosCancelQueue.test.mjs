import test from 'node:test';
import assert from 'node:assert/strict';

import { createSosCancelQueue } from '../src/services/sosCancelQueue.ts';

const NOW = Date.parse('2026-12-14T00:00:00Z');

/** The phone's storage: survives a new queue, like an app restart. */
function phone() {
  let value = null;
  return {
    load: async () => (value === null ? null : JSON.parse(value)),
    save: async (next) => { value = JSON.stringify(next); },
  };
}

/** A server that records DELETEs and answers with `status` (null = no network). */
function server(status) {
  const calls = [];
  return {
    calls,
    status,
    fetchFn(url, init) {
      calls.push({ url, method: init.method, key: init.headers['X-SOS-Key'] });
      return this.status === null ? Promise.reject(new Error('offline')) : Promise.resolve({ status: this.status });
    },
  };
}

function queue(store, srv, now = () => NOW) {
  return createSosCancelQueue({
    ...store, baseUrl: 'http://x', fetchFn: srv.fetchFn.bind(srv), now,
  });
}

test('a cancel made offline is still sent after the app restarts', async () => {
  const store = phone();
  const srv = server(null);
  const first = queue(store, srv);
  await first.add('SOS-1', 'key-1');
  assert.deepEqual(await first.flush(), []);

  srv.status = 200;
  assert.deepEqual(await queue(store, srv).flush(), ['SOS-1']);
  assert.deepEqual(srv.calls.at(-1), { url: 'http://x/api/sos/SOS-1', method: 'DELETE', key: 'key-1' });
});

test('a sent cancel is not sent again', async () => {
  const store = phone();
  const srv = server(200);
  const q = queue(store, srv);
  await q.add('SOS-1', 'key-1');
  await q.flush();
  assert.deepEqual(await q.flush(), []);
  assert.equal(srv.calls.length, 1);
});

test('keeps trying on a server error, gives up when the server does not know the SOS', async () => {
  const store = phone();
  const srv = server(503);
  const q = queue(store, srv);
  await q.add('SOS-1', 'key-1');
  await q.flush();
  srv.status = 404;
  assert.deepEqual(await q.flush(), ['SOS-1']);
  await q.flush();
  assert.equal(srv.calls.length, 2);
});

test('drops a cancel older than a day, when the server no longer lists the SOS', async () => {
  const store = phone();
  const srv = server(200);
  let time = NOW;
  const q = queue(store, srv, () => time);
  await q.add('SOS-1', 'key-1');
  time = NOW + 25 * 60 * 60 * 1000;
  await q.flush();
  assert.equal(srv.calls.length, 0);
});

test('a cancel added while another is being sent is not lost', async () => {
  const store = phone();
  let release;
  const sent = [];
  const q = createSosCancelQueue({
    ...store,
    baseUrl: 'http://x',
    now: () => NOW,
    fetchFn: (url) => {
      sent.push(url);
      return sent.length === 1 ? new Promise((r) => { release = () => r({ status: 200 }); }) : Promise.resolve({ status: 200 });
    },
  });
  await q.add('SOS-1', 'key-1');
  const flushing = q.flush();
  while (!release) await new Promise((r) => setImmediate(r));
  const adding = q.add('SOS-2', 'key-2');
  release();
  await Promise.all([flushing, adding]);
  assert.deepEqual(await q.flush(), ['SOS-2']);
});

test('ignores damaged saved data', async () => {
  const srv = server(200);
  const q = queue({ load: async () => [{ id: 5 }, null, 'x'], save: async () => {} }, srv);
  assert.deepEqual(await q.flush(), []);
  assert.equal(srv.calls.length, 0);
});

test('flush sends a cancel added while an earlier flush is still running', async () => {
  const store = phone();
  let release;
  const q = createSosCancelQueue({
    ...store,
    baseUrl: 'http://x',
    now: () => NOW,
    fetchFn: () => (release ? Promise.resolve({ status: 200 }) : new Promise((r) => { release = () => r({ status: 200 }); })),
  });
  await q.add('SOS-1', 'key-1');
  const first = q.flush();
  while (!release) await new Promise((r) => setImmediate(r));
  await q.add('SOS-2', 'key-2');
  const second = q.flush();
  release();
  assert.deepEqual(await first, ['SOS-1']);
  assert.deepEqual(await second, ['SOS-2']);
});
