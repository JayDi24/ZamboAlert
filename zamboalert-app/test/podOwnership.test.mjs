import test from 'node:test';
import assert from 'node:assert/strict';

import {
  connectedPodId,
  mapPodPayload,
  mergePodReports,
  myPodLink,
  normalizePodId,
  podMarkerKind,
  podVictimAnchor,
} from '../src/rescuer/services/podOwnership.ts';

const NOW = Date.parse('2026-12-12T08:00:00.000Z');
const ME = { lat: 6.91, lng: 122.07 };

function pod(overrides = {}) {
  return {
    nodeId: 'A1B2C3D4',
    gatewayId: 'GW-1',
    seq: 1,
    msgType: 0,
    fix: true,
    lat: 6.92,
    lng: 122.08,
    gatewayLat: 0,
    gatewayLng: 0,
    sats: 6,
    bleVictims: 0,
    nearestRssi: -127,
    nearestVictimId: '',
    victimStatus: 0,
    hopCount: 0,
    loraRssi: -80,
    loraSnr: 7,
    receivedAt: new Date(NOW - 5000).toISOString(),
    owner: null,
    ...overrides,
  };
}

function owner(overrides = {}) {
  return {
    rescuerId: 7,
    name: 'Ana Cruz',
    status: 'available',
    online: true,
    lat: 6.93,
    lng: 122.09,
    accuracy: 12,
    heading: null,
    locationUpdatedAt: new Date(NOW - 10_000).toISOString(),
    ...overrides,
  };
}

// ── normalizePodId ────────────────────────────────────────────────────────

test('normalizePodId trims, uppercases and drops spaces and dashes', () => {
  assert.equal(normalizePodId('a1b2c3d4'), 'A1B2C3D4');
  assert.equal(normalizePodId('  A1B2C3D4 \n'), 'A1B2C3D4');
  assert.equal(normalizePodId('a1b2-c3d4'), 'A1B2C3D4');
  assert.equal(normalizePodId('A1 B2 C3 D4'), 'A1B2C3D4');
});

test('normalizePodId refuses anything that is not 8 hex characters', () => {
  assert.equal(normalizePodId(''), null);
  assert.equal(normalizePodId('A1B2C3D'), null, '7 characters');
  assert.equal(normalizePodId('A1B2C3D45'), null, '9 characters');
  assert.equal(normalizePodId('G1B2C3D4'), null, 'not hex');
  assert.equal(normalizePodId('ZamboAlert-Pod-C3D4'), null, 'BLE name prefix is not supported');
  assert.equal(normalizePodId(null), null);
  assert.equal(normalizePodId(12345678), null);
});

// ── marker kind ───────────────────────────────────────────────────────────

test('the registered pod merges into the own marker while this phone has a position', () => {
  const ctx = { myPodId: 'A1B2C3D4', ownPosition: ME };
  assert.equal(podMarkerKind(pod(), ctx), 'own');
  // Even if the server also names an online owner (this rescuer).
  assert.equal(podMarkerKind(pod({ owner: owner() }), ctx), 'own');
});

test('the own pod stays a plain pod when this phone has no position', () => {
  assert.equal(podMarkerKind(pod(), { myPodId: 'A1B2C3D4', ownPosition: null }), 'plain');
});

test("another rescuer's pod merges with them only while they are online with a position", () => {
  const ctx = { myPodId: null, ownPosition: ME };
  assert.equal(podMarkerKind(pod({ owner: owner() }), ctx), 'owner');
  assert.equal(podMarkerKind(pod({ owner: owner({ online: false, lat: null, lng: null }) }), ctx), 'plain');
  assert.equal(podMarkerKind(pod({ owner: owner({ lat: null }) }), ctx), 'plain');
  assert.equal(podMarkerKind(pod({ owner: null }), ctx), 'plain');
  assert.equal(podMarkerKind(pod({ owner: undefined }), ctx), 'plain', 'older server: no owner field');
});

test('citizen virtual pods are always plain', () => {
  assert.equal(
    podMarkerKind(pod({ gatewayId: 'CITIZEN-APP-GATEWAY', nodeId: 'A1B2C3D4' }), { myPodId: 'A1B2C3D4', ownPosition: ME }),
    'plain',
  );
});

// ── victim pin anchor ─────────────────────────────────────────────────────

test('SOS pins use the pod fix whenever the pod has one', () => {
  const p = pod({ owner: owner() });
  assert.deepEqual(podVictimAnchor(p, { myPodId: null, ownPosition: ME }), { lat: 6.92, lng: 122.08, hasGpsFix: true });
  assert.deepEqual(podVictimAnchor(p, { myPodId: 'A1B2C3D4', ownPosition: ME }), { lat: 6.92, lng: 122.08, hasGpsFix: true });
});

test('the own pod with no fix pins its SOS at this phone, even relayed via the gateway', () => {
  const p = pod({ fix: false, sats: 0, lat: null, lng: null, gatewayId: 'GW-1' });
  assert.deepEqual(podVictimAnchor(p, { myPodId: 'A1B2C3D4', ownPosition: ME }), { ...ME, hasGpsFix: false });
  assert.equal(podVictimAnchor(p, { myPodId: 'A1B2C3D4', ownPosition: null }), null);
});

test('a Bluetooth-connected pod with no fix still pins at this phone (existing rule)', () => {
  const p = pod({ fix: false, sats: 0, lat: null, lng: null, gatewayId: 'BLE-POD-LOCAL' });
  assert.deepEqual(podVictimAnchor(p, { myPodId: null, ownPosition: ME }), { ...ME, hasGpsFix: false });
});

test("an online owner's pod with no fix pins its SOS at the owner", () => {
  const p = pod({ fix: false, sats: 0, lat: null, lng: null, owner: owner() });
  assert.deepEqual(podVictimAnchor(p, { myPodId: null, ownPosition: ME }), { lat: 6.93, lng: 122.09, hasGpsFix: false });
});

test('a far pod with no fix and no online owner gets no pin', () => {
  const p = pod({ fix: false, sats: 0, lat: null, lng: null, owner: owner({ online: false, lat: null, lng: null }) });
  assert.equal(podVictimAnchor(p, { myPodId: null, ownPosition: ME }), null);
  assert.equal(podVictimAnchor({ ...p, gatewayId: 'BLE-POD-LORA' }, { myPodId: null, ownPosition: ME }), null);
});

test('a fix with 0 satellites does not count as a fix', () => {
  const p = pod({ sats: 0 });
  assert.equal(podVictimAnchor(p, { myPodId: null, ownPosition: ME }), null);
});

// ── map payload ───────────────────────────────────────────────────────────

test('map payload: own pod becomes the badge, not a pod marker', () => {
  const { pods, ownPod } = mapPodPayload([pod({ msgType: 1, bleVictims: 2 })], { myPodId: 'A1B2C3D4', ownPosition: ME }, NOW);
  assert.deepEqual(pods, []);
  assert.deepEqual(ownPod, { nodeId: 'A1B2C3D4', isAlert: true, sosCallers: 2 });
});

test('map payload: own pod with no fix is still the badge', () => {
  const { pods, ownPod } = mapPodPayload(
    [pod({ fix: false, lat: null, lng: null, sats: 0 })],
    { myPodId: 'A1B2C3D4', ownPosition: ME },
    NOW,
  );
  assert.deepEqual(pods, []);
  assert.deepEqual(ownPod, { nodeId: 'A1B2C3D4', isAlert: false, sosCallers: 0 });
});

test('map payload: an online owner gives one combined marker at their position, fix or not', () => {
  const ctx = { myPodId: null, ownPosition: ME };
  for (const p of [pod({ owner: owner() }), pod({ owner: owner(), fix: false, lat: null, lng: null, sats: 0 })]) {
    const { pods, ownPod } = mapPodPayload([p], ctx, NOW);
    assert.equal(ownPod, null);
    assert.equal(pods.length, 1);
    assert.equal(pods[0].kind, 'owner');
    assert.equal(pods[0].lat, 6.93);
    assert.equal(pods[0].lng, 122.09);
    assert.deepEqual(pods[0].owner, { name: 'Ana Cruz', status: 'available', online: true });
    assert.equal(pods[0].lastSeenSec, 5);
  }
});

test('map payload: an offline owner leaves a plain pod that names them; no fix, no marker', () => {
  const ctx = { myPodId: null, ownPosition: ME };
  const offline = owner({ online: false, lat: null, lng: null });
  const { pods } = mapPodPayload([pod({ owner: offline })], ctx, NOW);
  assert.equal(pods[0].kind, 'plain');
  assert.equal(pods[0].lat, 6.92);
  assert.deepEqual(pods[0].owner, { name: 'Ana Cruz', status: 'available', online: false });
  assert.deepEqual(mapPodPayload([pod({ owner: offline, fix: false, lat: null, lng: null })], ctx, NOW).pods, []);
});

test('map payload: plain pods keep today\'s fields and skip citizen pods', () => {
  const { pods } = mapPodPayload(
    [pod(), pod({ nodeId: 'CITIZEN1', gatewayId: 'CITIZEN-APP-GATEWAY' })],
    { myPodId: null, ownPosition: null },
    NOW,
  );
  assert.equal(pods.length, 1);
  assert.deepEqual(pods[0], {
    nodeId: 'A1B2C3D4', kind: 'plain', lat: 6.92, lng: 122.08, loraRssi: -80, hopCount: 0, bleVictims: 0,
    isAlert: false, sosCallers: 0, lastSeenSec: 5, owner: null,
  });
});

test('map payload: SOS caller count uses the names the pod sent lately', () => {
  const victims = [
    { name: 'JUAN', disasterType: 'flood', rssi: -60, lastSeenAt: new Date(NOW - 1000).toISOString() },
    { name: 'MARIA', disasterType: null, rssi: -70, lastSeenAt: new Date(NOW - 2000).toISOString() },
    { name: 'OLD', disasterType: null, rssi: -70, lastSeenAt: new Date(NOW - 120_000).toISOString() },
  ];
  const { pods } = mapPodPayload([pod({ msgType: 1, bleVictims: 1, victims, owner: owner() })], { myPodId: null, ownPosition: ME }, NOW);
  assert.equal(pods[0].sosCallers, 2);
});

// ── Pods tab helpers ──────────────────────────────────────────────────────

test('my pod link: gateway while online, then Bluetooth, else none', () => {
  const gw = [{ nodeId: 'A1B2C3D4' }];
  const ble = [{ nodeId: 'A1B2C3D4' }];
  assert.equal(myPodLink('A1B2C3D4', gw, true, ble), 'gateway');
  assert.equal(myPodLink('A1B2C3D4', gw, false, ble), 'bluetooth', 'last gateway list kept offline is not live');
  assert.equal(myPodLink('A1B2C3D4', gw, false, []), 'none');
  assert.equal(myPodLink('A1B2C3D4', [], true, []), 'none');
  assert.equal(myPodLink(null, gw, true, ble), 'none');
});

test('connected pod id: the newest report the connected pod sent about itself', () => {
  const ble = [
    { nodeId: '11111111', gatewayId: 'BLE-POD-LORA', receivedAt: new Date(NOW).toISOString() },
    { nodeId: '22222222', gatewayId: 'BLE-POD-LOCAL', receivedAt: new Date(NOW - 60_000).toISOString() },
    { nodeId: '33333333', gatewayId: 'BLE-POD-LOCAL', receivedAt: new Date(NOW - 1000).toISOString() },
  ];
  assert.equal(connectedPodId(ble, true), '33333333');
  assert.equal(connectedPodId(ble, false), null);
  assert.equal(connectedPodId([ble[0]], true), null, 'a relayed pod is not the connected one');
});

test('merging keeps the server owner when a newer Bluetooth report wins', () => {
  const gw = pod({ owner: owner(), receivedAt: new Date(NOW - 10_000).toISOString() });
  const ble = pod({ gatewayId: 'BLE-POD-LOCAL', owner: undefined, receivedAt: new Date(NOW).toISOString() });
  const [merged] = mergePodReports([gw], [ble]);
  assert.equal(merged.gatewayId, 'BLE-POD-LOCAL');
  assert.deepEqual(merged.owner, owner());
  const older = pod({ gatewayId: 'BLE-POD-LOCAL', receivedAt: new Date(NOW - 60_000).toISOString() });
  assert.equal(mergePodReports([gw], [older])[0].gatewayId, 'GW-1');
  assert.equal(mergePodReports([], [ble]).length, 1);
});

test('hardwarePods leaves out the virtual pods made from phone SOS', async () => {
  const { hardwarePods } = await import('../src/rescuer/services/podOwnership.ts');
  const list = [
    { nodeId: 'A1B2C3D4', gatewayId: 'GW-1' },
    { nodeId: 'FFFF0001', gatewayId: 'CITIZEN-APP-GATEWAY' },
    { nodeId: 'A1B2C3D5', gatewayId: 'BLE-POD-LOCAL' },
  ];
  assert.deepEqual(hardwarePods(list).map((p) => p.nodeId), ['A1B2C3D4', 'A1B2C3D5']);
});
