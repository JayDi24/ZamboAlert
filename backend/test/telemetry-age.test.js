const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('age.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});
after(async () => { await h.close(); });

const report = (nodeId, extra = {}) => ({
  nodeId, gatewayId: 'GW-1', seq: 1, msgType: 0, fix: true, lat: 6.91, lng: 122.07,
  gatewayLat: 6.92, gatewayLng: 122.08, sats: 7, bleVictims: 0, nearestRssi: -80,
  nearestVictimId: '', victimStatus: 0, hopCount: 3, uptime: 100, loraRssi: -90, loraSnr: 8.5,
  ...extra,
});

const send = body => h.api('POST', '/api/telemetry', body, { 'X-Gateway-Key': GATEWAY_KEY });
const pod = async nodeId =>
  (await h.api('GET', '/api/telemetry', undefined, officialAuth)).body.find(p => p.nodeId === nodeId);

test('a buffered packet keeps the time the gateway heard it', async () => {
  const before = Date.now();
  assert.equal((await send(report('A1A1', { ageMs: 30000 }))).status, 202);
  const at = Date.parse((await pod('A1A1')).receivedAt);
  assert.ok(at <= before - 29000 && at >= before - 31000, `receivedAt ${at} vs ${before}`);
});

test('a packet buffered past the pod TTL is stored but not shown as a live pod', async () => {
  assert.equal((await send(report('A2A2', { ageMs: 120000 }))).status, 202);
  assert.equal(await pod('A2A2'), undefined);
});

test('a late buffered packet never replaces a newer one for the same pod', async () => {
  await send(report('A3A3', { seq: 5, lat: 6.95 }));
  await send(report('A3A3', { seq: 4, lat: 6.90, ageMs: 20000 }));
  const p = await pod('A3A3');
  assert.equal(p.seq, 5);
  assert.equal(p.lat, 6.95);
});

test('ageMs must be a whole number from 0 to 10 minutes', async () => {
  for (const ageMs of [-1, 1.5, '100', 600001, null]) {
    assert.equal((await send(report('A4A4', { ageMs }))).status, 400, `ageMs ${JSON.stringify(ageMs)}`);
  }
  assert.equal((await send(report('A4A4', { ageMs: 0 }))).status, 202);
});
