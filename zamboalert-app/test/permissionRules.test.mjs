import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bluetoothPermissionNames,
  summarizeResults,
  setupAction,
  deviceWarnings,
  warningCopy,
  isOnboardingDone,
  adapterFromBleState,
} from '../src/services/permissionRules.ts';

const SCAN = 'android.permission.BLUETOOTH_SCAN';
const CONNECT = 'android.permission.BLUETOOTH_CONNECT';
const ADVERTISE = 'android.permission.BLUETOOTH_ADVERTISE';
const FINE = 'android.permission.ACCESS_FINE_LOCATION';

test('Android 12+ asks for the three Bluetooth permissions', () => {
  assert.deepEqual(bluetoothPermissionNames(31), [SCAN, CONNECT, ADVERTISE]);
  assert.deepEqual(bluetoothPermissionNames(34), [SCAN, CONNECT, ADVERTISE]);
});

test('before Android 12 Bluetooth scanning needs fine location', () => {
  assert.deepEqual(bluetoothPermissionNames(30), [FINE]);
  assert.deepEqual(bluetoothPermissionNames(23), [FINE]);
});

test('all granted is granted', () => {
  const names = [SCAN, CONNECT, ADVERTISE];
  assert.equal(summarizeResults({ [SCAN]: 'granted', [CONNECT]: 'granted', [ADVERTISE]: 'granted' }, names), 'granted');
});

test('one denied is denied', () => {
  const names = [SCAN, CONNECT, ADVERTISE];
  assert.equal(summarizeResults({ [SCAN]: 'granted', [CONNECT]: 'denied', [ADVERTISE]: 'granted' }, names), 'denied');
});

test('never_ask_again anywhere is blocked, even next to a denial', () => {
  const names = [SCAN, CONNECT, ADVERTISE];
  assert.equal(summarizeResults({ [SCAN]: 'denied', [CONNECT]: 'never_ask_again', [ADVERTISE]: 'granted' }, names), 'blocked');
});

test('a missing result is not granted', () => {
  assert.equal(summarizeResults({ [SCAN]: 'granted' }, [SCAN, CONNECT]), 'denied');
  assert.equal(summarizeResults({}, [FINE]), 'denied');
  assert.equal(summarizeResults(null, [FINE]), 'denied');
});

test('results for names not asked about are ignored', () => {
  assert.equal(summarizeResults({ [FINE]: 'granted', [SCAN]: 'never_ask_again' }, [FINE]), 'granted');
});

test('no names is never granted', () => {
  assert.equal(summarizeResults({}, []), 'denied');
});

const bt = (permission, adapter = 'on') => ({ permission, adapter });
const loc = (permission, services = 'on') => ({ permission, services });

test('one setup page: checking until both permissions are read', () => {
  assert.equal(setupAction(bt('unknown'), loc('granted')), 'checking');
  assert.equal(setupAction(bt('granted'), loc('unknown')), 'checking');
});

test('one setup page: asks for both while either can still be asked', () => {
  assert.equal(setupAction(bt('denied'), loc('granted')), 'request');
  assert.equal(setupAction(bt('granted'), loc('denied')), 'request');
  assert.equal(setupAction(bt('denied', 'off'), loc('denied', 'off')), 'request');
  // One refused for good, the other still askable: ask first.
  assert.equal(setupAction(bt('blocked'), loc('denied')), 'request');
});

test('one setup page: settings only when nothing is left to ask', () => {
  assert.equal(setupAction(bt('blocked'), loc('granted')), 'settings');
  assert.equal(setupAction(bt('granted', 'off'), loc('blocked')), 'settings');
});

test('one setup page: turns on Bluetooth, then Location, then ready', () => {
  assert.equal(setupAction(bt('granted', 'off'), loc('granted', 'off')), 'turn-on-bluetooth');
  assert.equal(setupAction(bt('granted', 'on'), loc('granted', 'off')), 'turn-on-location');
  assert.equal(setupAction(bt('granted', 'on'), loc('granted', 'on')), 'ready');
});

test('an unknown or unsupported adapter does not keep the setup from being ready', () => {
  assert.equal(setupAction(bt('granted', 'unknown'), loc('granted')), 'ready');
  assert.equal(setupAction(bt('granted', 'unsupported'), loc('granted', 'unknown')), 'ready');
});

const ok = {
  bluetooth: { permission: 'granted', adapter: 'on' },
  location: { permission: 'granted', services: 'on' },
};

test('no warnings when everything works', () => {
  assert.deepEqual(deviceWarnings(ok), []);
});

test('no warnings while still checking or when state cannot be read', () => {
  assert.deepEqual(deviceWarnings({
    bluetooth: { permission: 'unknown', adapter: 'off' },
    location: { permission: 'unknown', services: 'off' },
  }), []);
  assert.deepEqual(deviceWarnings({
    bluetooth: { permission: 'granted', adapter: 'unknown' },
    location: { permission: 'granted', services: 'unknown' },
  }), []);
  assert.deepEqual(deviceWarnings({ ...ok, bluetooth: { permission: 'granted', adapter: 'unsupported' } }), []);
});

test('Bluetooth permission missing, blocked, or adapter off', () => {
  assert.deepEqual(deviceWarnings({ ...ok, bluetooth: { permission: 'denied', adapter: 'on' } }),
    [{ kind: 'bluetooth', problem: 'permission' }]);
  assert.deepEqual(deviceWarnings({ ...ok, bluetooth: { permission: 'blocked', adapter: 'on' } }),
    [{ kind: 'bluetooth', problem: 'blocked' }]);
  assert.deepEqual(deviceWarnings({ ...ok, bluetooth: { permission: 'granted', adapter: 'off' } }),
    [{ kind: 'bluetooth', problem: 'off' }]);
});

test('a missing permission wins over the adapter being off (one row per kind)', () => {
  assert.deepEqual(deviceWarnings({ ...ok, bluetooth: { permission: 'denied', adapter: 'off' } }),
    [{ kind: 'bluetooth', problem: 'permission' }]);
  assert.deepEqual(deviceWarnings({ ...ok, location: { permission: 'blocked', services: 'off' } }),
    [{ kind: 'location', problem: 'blocked' }]);
});

test('Location permission missing, blocked, or services off', () => {
  assert.deepEqual(deviceWarnings({ ...ok, location: { permission: 'denied', services: 'on' } }),
    [{ kind: 'location', problem: 'permission' }]);
  assert.deepEqual(deviceWarnings({ ...ok, location: { permission: 'blocked', services: 'on' } }),
    [{ kind: 'location', problem: 'blocked' }]);
  assert.deepEqual(deviceWarnings({ ...ok, location: { permission: 'granted', services: 'off' } }),
    [{ kind: 'location', problem: 'off' }]);
});

test('both problems show, Bluetooth first', () => {
  assert.deepEqual(deviceWarnings({
    bluetooth: { permission: 'granted', adapter: 'off' },
    location: { permission: 'denied', services: 'on' },
  }), [{ kind: 'bluetooth', problem: 'off' }, { kind: 'location', problem: 'permission' }]);
});

test('banner copy by kind, problem and role', () => {
  assert.deepEqual(warningCopy({ kind: 'bluetooth', problem: 'off' }, 'citizen'), {
    title: 'Bluetooth is off', detail: 'Your SOS cannot reach rescue pods offline.', action: 'Turn on',
  });
  assert.deepEqual(warningCopy({ kind: 'bluetooth', problem: 'blocked' }, 'rescuer'), {
    title: 'Bluetooth permission is off', detail: 'You cannot find SOS phones offline.', action: 'Settings',
  });
  assert.deepEqual(warningCopy({ kind: 'location', problem: 'permission' }, 'citizen'), {
    title: 'Location permission is off', detail: 'Rescuers cannot see where you are.', action: 'Turn on',
  });
  assert.deepEqual(warningCopy({ kind: 'location', problem: 'off' }, 'rescuer'), {
    title: 'Location is off', detail: 'No route to victims.', action: 'Turn on',
  });
});

test('onboarding flag', () => {
  assert.equal(isOnboardingDone(null), false);
  assert.equal(isOnboardingDone('1'), false);
  assert.equal(isOnboardingDone({}), false);
  assert.equal(isOnboardingDone({ v: '1' }), false);
  assert.equal(isOnboardingDone({ v: 1, doneAt: 'x' }), true);
  assert.equal(isOnboardingDone({ v: 1 }, 2), false);
  assert.equal(isOnboardingDone({ v: 3 }, 2), true);
});

test('BLE manager state maps to the adapter state', () => {
  assert.equal(adapterFromBleState('PoweredOn'), 'on');
  assert.equal(adapterFromBleState('PoweredOff'), 'off');
  assert.equal(adapterFromBleState('Unsupported'), 'unsupported');
  assert.equal(adapterFromBleState('Unauthorized'), 'unknown');
  assert.equal(adapterFromBleState('Resetting'), 'unknown');
  assert.equal(adapterFromBleState('Unknown'), 'unknown');
  assert.equal(adapterFromBleState(undefined), 'unknown');
});
