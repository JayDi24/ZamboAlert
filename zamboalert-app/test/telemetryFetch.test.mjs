import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TelemetryAuthError,
  fetchCitizenSos,
  fetchPodTelemetry,
  parseCitizenSos,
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
    // An older server without needs/description: none.
    assert.deepEqual(await fetchCitizenSos('t'), [{ id: 'a', needs: 0, description: null }]);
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

test('citizen SOS read carries needs and description, made safe', async () => {
  const restore = stubFetch(async () =>
    jsonResponse(200, [
      { id: 'a', name: 'Juan', needs: 3, description: '  Trapped\nunder   the stairs ' },
      { id: 'b', needs: 256, description: '' },
      { id: 'c', needs: '2', description: 42 },
      { id: 'd', needs: 1.5, description: null },
    ]),
  );
  try {
    const list = await fetchCitizenSos('t');
    assert.deepEqual(list[0], { id: 'a', name: 'Juan', needs: 3, description: 'Trapped under the stairs' });
    assert.deepEqual(list.slice(1).map((s) => [s.id, s.needs, s.description]), [
      ['b', 0, null],
      ['c', 0, null],
      ['d', 0, null],
    ]);
  } finally {
    restore();
  }
});

test('parseCitizenSos keeps the other fields and caps the description at 140 characters', () => {
  const long = 'x'.repeat(200);
  const out = parseCitizenSos({ id: 's1', status: 'active', lat: 6.9, needs: 255, description: long });
  assert.equal(out.id, 's1');
  assert.equal(out.status, 'active');
  assert.equal(out.lat, 6.9);
  assert.equal(out.needs, 255);
  assert.equal(out.description.length, 140);
  assert.deepEqual(parseCitizenSos(null), { needs: 0, description: null });
});
