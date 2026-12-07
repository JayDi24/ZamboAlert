const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('relayer.official@example.com');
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

test('telemetry keeps the relaying pod reported by the gateway, uppercased', async () => {
  const r = await send(report('B0B0', { relayerId: 'a1a1a1a1' }));
  assert.equal(r.status, 202);
  assert.equal((await pod('B0B0')).relayerId, 'A1A1A1A1');
});

test('telemetry without relayerId (older gateway or direct packet) stores null', async () => {
  const r = await send(report('C0C0'));
  assert.equal(r.status, 202);
  assert.equal((await pod('C0C0')).relayerId, null);
});

test('telemetry rejects a malformed relayerId', async () => {
  for (const relayerId of ['', 'XYZ', '123456789', 42, null]) {
    const r = await send(report('D0D0', { relayerId }));
    assert.equal(r.status, 400, `relayerId ${JSON.stringify(relayerId)}`);
  }
});
