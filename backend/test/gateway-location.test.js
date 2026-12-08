const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('gw.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});
after(async () => { await h.close(); });

const FIRMWARE_LAT = 6.9214, FIRMWARE_LNG = 122.079;

const report = nodeId => ({
  nodeId, gatewayId: 'GW-1', seq: 1, msgType: 0, fix: true, lat: 6.91, lng: 122.07,
  gatewayLat: FIRMWARE_LAT, gatewayLng: FIRMWARE_LNG, sats: 7, bleVictims: 0, nearestRssi: -80,
  nearestVictimId: '', victimStatus: 0, hopCount: 0, uptime: 100, loraRssi: -90, loraSnr: 8.5,
});

const put = (body, headers = officialAuth) => h.api('PUT', '/api/settings/gateway-location', body, headers);
const hardwarePod = async nodeId =>
  (await h.api('GET', '/api/telemetry', undefined, officialAuth)).body.find(p => p.nodeId === nodeId);

test('PUT gateway-location needs an official JWT', async () => {
  const r = await put({ lat: 6.9, lng: 122.0 }, {});
  assert.equal(r.status, 401);
});

test('PUT gateway-location saves valid coordinates and GET /api/settings returns them', async () => {
  const r = await put({ lat: 6.9123456789, lng: 122.0711 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { lat: 6.912346, lng: 122.0711 });
  const s = await h.api('GET', '/api/settings', undefined, officialAuth);
  assert.equal(s.body.gateway_lat, '6.912346');
  assert.equal(s.body.gateway_lng, '122.071100');
});

test('PUT gateway-location rejects invalid bodies', async () => {
  const bad = [
    {}, { lat: 6.9 }, { lat: 91, lng: 122 }, { lat: 6.9, lng: -181 }, { lat: '6.9', lng: '122' },
    { lat: null, lng: 122 }, { lat: 6.9, lng: null }, [6.9, 122],
  ];
  for (const body of bad) {
    const r = await put(body);
    assert.equal(r.status, 400, `body ${JSON.stringify(body)}`);
    assert.ok(r.body.message);
  }
});

test('generic POST /api/settings refuses gateway keys', async () => {
  for (const key of ['gateway_lat', 'gateway_lng']) {
    const r = await h.api('POST', '/api/settings', { key, value: '1' }, officialAuth);
    assert.equal(r.status, 400);
  }
});

test('telemetry shows the dashboard gateway position on hardware pods; null clears it', async () => {
  const sent = await h.api('POST', '/api/telemetry', report('A1B2'), { 'X-Gateway-Key': GATEWAY_KEY });
  assert.equal(sent.status, 202);

  // An earlier test saved a position; start from none.
  assert.equal((await put({ lat: null, lng: null })).status, 200);
  let pod = await hardwarePod('A1B2');
  assert.equal(pod.gatewayLocationSet, false);

  assert.equal((await put({ lat: 7.1, lng: 122.2 })).status, 200);
  pod = await hardwarePod('A1B2');
  assert.equal(pod.gatewayLat, 7.1);
  assert.equal(pod.gatewayLng, 122.2);
  assert.equal(pod.gatewayLocationSet, true);
  // Stored report keeps the firmware value.
  const stored = h.app.podTelemetry.find(p => p.nodeId === 'A1B2');
  assert.equal(stored.gatewayLat, FIRMWARE_LAT);
  assert.equal(stored.gatewayLng, FIRMWARE_LNG);

  const cleared = await put({ lat: null, lng: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body, { lat: null, lng: null });
  const s = await h.api('GET', '/api/settings', undefined, officialAuth);
  assert.equal(s.body.gateway_lat, undefined);
  assert.equal(s.body.gateway_lng, undefined);
  pod = await hardwarePod('A1B2');
  assert.equal(pod.gatewayLat, FIRMWARE_LAT);
  assert.equal(pod.gatewayLng, FIRMWARE_LNG);
  assert.equal(pod.gatewayLocationSet, false);
});
