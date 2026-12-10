import test from 'node:test';
import assert from 'node:assert/strict';

import { createRescuerGpsWatch } from '../src/rescuer/services/rescuerLocation.ts';
import { LAST_KNOWN_MAX_AGE_MS } from '../src/services/phoneLocation.ts';

const NOW = 1_000_000_000;
const pos = (lat, ageMs = 0) => ({ lat, lng: 122.079, accuracy: 20, heading: null, speed: null, timestamp: NOW - ageMs });
const never = () => new Promise(() => {});
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Fake expo-location: every call is recorded; behaviour is set per test. */
function fakeDeps(overrides = {}) {
  const calls = { request: 0, watch: [], removed: 0, lastKnown: 0 };
  const watchers = [];
  const deps = {
    getPermission: async () => ({ granted: true, canAskAgain: true }),
    requestPermission: async () => {
      calls.request += 1;
      return { granted: true };
    },
    servicesEnabled: async () => true,
    lastKnown: async () => {
      calls.lastKnown += 1;
      return null;
    },
    watch: async (mode, allowSettingsDialog, onFix) => {
      calls.watch.push({ mode, allowSettingsDialog });
      watchers.push(onFix);
      return { remove: () => { calls.removed += 1; } };
    },
    now: () => NOW,
    ...overrides,
  };
  return { deps, calls, watchers };
}

function recorder() {
  const shown = [];
  let denied = 0;
  const errors = [];
  return {
    shown,
    errors,
    get denied() { return denied; },
    handlers: {
      onPosition: (p, fresh) => shown.push({ lat: p.lat, fresh }),
      onDenied: () => { denied += 1; },
      onError: (e) => errors.push(e),
    },
  };
}

test('shows the phone cached position at once, then the first fresh fix', async () => {
  const { deps, calls, watchers } = fakeDeps({ lastKnown: async () => pos(1, 60_000) });
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  assert.deepEqual(r.shown, [{ lat: 1, fresh: false }]);
  assert.deepEqual(calls.watch, [{ mode: 'normal', allowSettingsDialog: true }]);

  watchers[0](pos(2));
  assert.deepEqual(r.shown.at(-1), { lat: 2, fresh: true });

  // After a fresh fix the cache is never shown again.
  await w.start();
  assert.equal(r.shown.length, 2);
});

test('ignores a cached position older than 30 min', async () => {
  const { deps } = fakeDeps({ lastKnown: async () => pos(1, LAST_KNOWN_MAX_AGE_MS + 1) });
  const r = recorder();
  await createRescuerGpsWatch(deps, r.handlers).start();
  assert.deepEqual(r.shown, []);
});

test('while waiting for the first fix, a newer cached position replaces the old one', async () => {
  let cached = pos(1, 120_000);
  const { deps, calls } = fakeDeps({ lastKnown: async () => cached });
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  await w.start(); // same cache: not shown twice
  cached = pos(3, 5_000);
  await w.start();
  assert.deepEqual(r.shown, [{ lat: 1, fresh: false }, { lat: 3, fresh: false }]);
  assert.equal(calls.watch.length, 1, 'one watch only');
});

test('a watch that fails to start is tried again, without the settings dialog', async () => {
  let fail = true;
  const { deps, calls, watchers } = fakeDeps();
  const watch = deps.watch;
  deps.watch = async (...args) => {
    if (fail) {
      calls.watch.push({ mode: args[0], allowSettingsDialog: args[1] });
      throw new Error('settings dialog refused');
    }
    return watch(...args);
  };
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  assert.equal(r.errors.length, 1);
  fail = false;
  await w.start();
  assert.deepEqual(calls.watch, [
    { mode: 'normal', allowSettingsDialog: true },
    { mode: 'normal', allowSettingsDialog: false },
  ]);
  watchers[0](pos(5));
  assert.deepEqual(r.shown, [{ lat: 5, fresh: true }]);
});

test('with Location off, later tries wait for it instead of opening the dialog again', async () => {
  let on = false;
  let fail = true;
  const { deps, calls } = fakeDeps({ servicesEnabled: async () => on });
  const watch = deps.watch;
  deps.watch = async (...args) => {
    if (fail) throw new Error('location off');
    return watch(...args);
  };
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start(); // first try may ask, and fails
  fail = false;
  await w.start();
  await w.start();
  assert.equal(calls.watch.length, 0, 'no watch while Location is off');
  on = true;
  await w.start();
  assert.deepEqual(calls.watch, [{ mode: 'normal', allowSettingsDialog: false }]);
});

test('a permission prompt whose answer is lost does not block the watch', async () => {
  let granted = false;
  const { deps, calls } = fakeDeps({
    getPermission: async () => ({ granted, canAskAgain: true }),
    requestPermission: () => {
      calls.request += 1;
      return never();
    },
  });
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  assert.equal(calls.request, 1);
  assert.equal(calls.watch.length, 0);
  // The user granted it; the answer went to the Bluetooth prompt instead.
  granted = true;
  await w.start();
  assert.equal(calls.request, 1, 'asked once only');
  assert.equal(calls.watch.length, 1);
  assert.equal(r.denied, 0);
});

test('a granted prompt starts the watch right away', async () => {
  let granted = false;
  const { deps, calls } = fakeDeps({
    getPermission: async () => ({ granted, canAskAgain: true }),
    requestPermission: async () => {
      calls.request += 1;
      granted = true;
      return { granted: true };
    },
  });
  const w = createRescuerGpsWatch(deps, recorder().handlers);
  await w.start();
  await flush();
  await flush();
  assert.equal(calls.watch.length, 1);
});

test('a refused permission is reported once and not asked again', async () => {
  const { deps, calls } = fakeDeps({
    getPermission: async () => ({ granted: false, canAskAgain: true }),
    requestPermission: async () => {
      calls.request += 1;
      return { granted: false };
    },
  });
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  await flush();
  await w.start();
  await flush();
  assert.equal(r.denied, 1);
  assert.equal(calls.request, 1);
  assert.equal(calls.watch.length, 0);
});

test('a permission blocked in Settings is reported without a prompt, and picked up once granted', async () => {
  let granted = false;
  const { deps, calls } = fakeDeps({ getPermission: async () => ({ granted, canAskAgain: false }) });
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  assert.equal(r.denied, 1);
  assert.equal(calls.request, 0);
  granted = true; // granted in Settings, app back in front
  await w.start();
  assert.equal(calls.watch.length, 1);
});

test('switching to navigation restarts the watch and drops fixes from the old one', async () => {
  const { deps, calls, watchers } = fakeDeps();
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  w.setMode('navigating');
  await flush();
  await flush();
  assert.equal(calls.removed, 1);
  assert.deepEqual(calls.watch.map((c) => c.mode), ['normal', 'navigating']);
  watchers[0](pos(7)); // old watch
  watchers[1](pos(8));
  assert.deepEqual(r.shown, [{ lat: 8, fresh: true }]);
});

test('switching mode while a start is still running ends with one watch in the new mode', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { deps, calls } = fakeDeps();
  const getPermission = deps.getPermission;
  let first = true;
  deps.getPermission = async () => {
    if (first) {
      first = false;
      await gate;
    }
    return getPermission();
  };
  const w = createRescuerGpsWatch(deps, recorder().handlers);
  const starting = w.start();
  w.setMode('navigating');
  release();
  await starting;
  for (let i = 0; i < 5; i += 1) await flush();
  assert.deepEqual(calls.watch.map((c) => c.mode), ['navigating']);
});

test('stop removes the watch and ignores later fixes and starts', async () => {
  const { deps, calls, watchers } = fakeDeps();
  const r = recorder();
  const w = createRescuerGpsWatch(deps, r.handlers);
  await w.start();
  w.stop();
  assert.equal(calls.removed, 1);
  watchers[0](pos(9));
  await w.start();
  assert.deepEqual(r.shown, []);
  assert.equal(calls.watch.length, 1);
});
