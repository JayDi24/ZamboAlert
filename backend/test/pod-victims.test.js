const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('victims.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});
after(async () => { await h.close(); });

let seq = 1;
const sos = (nodeId, name, extra = {}) => ({
  nodeId, gatewayId: 'GW-1', seq: seq++, msgType: 1, fix: true, lat: 6.91, lng: 122.07,
  gatewayLat: 6.92, gatewayLng: 122.08, sats: 7, bleVictims: 2, nearestRssi: -60,
  nearestVictimId: name, victimStatus: 0, hopCount: 3, uptime: 100, loraRssi: -90, loraSnr: 8.5,
  disasterType: 2, ...extra,
});

const send = body => h.api('POST', '/api/telemetry', body, { 'X-Gateway-Key': GATEWAY_KEY });
const pod = async nodeId =>
  (await h.api('GET', '/api/telemetry', undefined, officialAuth)).body.find(p => p.nodeId === nodeId);
const names = p => p.victims.map(v => v.name).sort();

test('a pod taking turns between two SOS phones lists both names', async () => {
  await send(sos('E1E1', 'Ana', { disasterType: 2, nearestRssi: -55 }));
  await send(sos('E1E1', 'Ben', { disasterType: 1, nearestRssi: -70 }));
  const p = await pod('E1E1');
  assert.deepEqual(names(p), ['Ana', 'Ben']);
  const ana = p.victims.find(v => v.name === 'Ana');
  assert.equal(ana.disasterType, 'flood');
  assert.equal(ana.rssi, -55);
  assert.equal(p.victims.find(v => v.name === 'Ben').disasterType, 'earthquake');
});

test('repeating a name refreshes it instead of adding a copy', async () => {
  await send(sos('E2E2', 'Ana'));
  await send(sos('E2E2', 'Ben'));
  await send(sos('E2E2', 'Ana', { nearestRssi: -50 }));
  const p = await pod('E2E2');
  assert.deepEqual(names(p), ['Ana', 'Ben']);
  assert.equal(p.victims.find(v => v.name === 'Ana').rssi, -50);
});

test('the list never holds more names than the pod hears', async () => {
  await send(sos('E3E3', 'Ana', { bleVictims: 2 }));
  await send(sos('E3E3', 'Ben', { bleVictims: 2 }));
  await send(sos('E3E3', 'Cy', { bleVictims: 1 }));
  assert.deepEqual(names(await pod('E3E3')), ['Cy']);
});

test('a packet hearing nobody empties the list', async () => {
  await send(sos('E4E4', 'Ana'));
  await send(sos('E4E4', '', { msgType: 0, bleVictims: 0, nearestRssi: -127, disasterType: 0 }));
  assert.deepEqual((await pod('E4E4')).victims, []);
});

test('a name not repeated for over 30 s drops out', async () => {
  await send(sos('E5E5', 'Ana', { ageMs: 40000 }));
  await send(sos('E5E5', 'Ben'));
  assert.deepEqual(names(await pod('E5E5')), ['Ben']);
});
