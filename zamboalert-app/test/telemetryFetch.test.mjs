import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TelemetryAuthError,
  fetchCitizenSos,
  fetchPodTelemetry,
} from '../src/rescuer/services/telemetry.ts';

const realFetch = globalThis.fetch;

function stubFetch(impl) {
  globalThis.fetch = impl;
  return () => {
    globalThis.fetch = realFetch;
  };
}

const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});

test('citizen SOS read returns the list on 200', async () => {
  const restore = stubFetch(async () => jsonResponse(200, [{ id: 'a' }]));
  try {
    assert.deepEqual(await fetchCitizenSos('t'), [{ id: 'a' }]);
  } finally {
    restore();
  }
});

test('citizen SOS read throws when offline, so the last list is kept', async () => {
  const restore = stubFetch(async () => {
    throw new TypeError('Network request failed');
  });
  try {
    await assert.rejects(fetchCitizenSos('t'), TypeError);
  } finally {
    restore();
  }
});

test('citizen SOS read throws on a server error or a non-list answer', async () => {
  let restore = stubFetch(async () => jsonResponse(502, null));
  try {
    await assert.rejects(fetchCitizenSos('t'), /502/);
  } finally {
    restore();
  }
  restore = stubFetch(async () => jsonResponse(200, { error: 'x' }));
  try {
    await assert.rejects(fetchCitizenSos('t'), /not a list/);
  } finally {
    restore();
  }
});

test('citizen SOS read still reports a rejected token as TelemetryAuthError', async () => {
  const restore = stubFetch(async () => jsonResponse(401, null));
  try {
    await assert.rejects(fetchCitizenSos('t'), (e) => e instanceof TelemetryAuthError && e.status === 401);
  } finally {
    restore();
  }
});

test('both reads pass an abort signal, so a hung request gives up', async () => {
  const signals = [];
  const restore = stubFetch(async (_url, init) => {
    signals.push(init?.signal);
    return jsonResponse(200, []);
  });
  try {
    await fetchCitizenSos('t');
    await fetchPodTelemetry('t');
    assert.equal(signals.length, 2);
    for (const signal of signals) assert.ok(signal instanceof AbortSignal);
  } finally {
    restore();
  }
});
