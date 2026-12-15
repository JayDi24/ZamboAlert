const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');
const { parseGatewaySerialLine } = require('../src/serialGateway');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('victimpos.official@example.com');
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
const victim = (p, name) => p.victims.find(v => v.name === name);

test('a packet with the phone position puts it on that victim, with hdop on the pod', async () => {
  const before = Date.now();
  const r = await send(sos('F1F1', 'Ana', { victimLat: 6.912345, victimLng: 122.071234, victimAccuracy: 12, hdop: 1.2 }));
  assert.equal(r.status, 202);
  const p = await pod('F1F1');
  assert.equal(p.hdop, 1.2);
  const ana = victim(p, 'Ana');
  assert.equal(ana.lat, 6.912345);
  assert.equal(ana.lng, 122.071234);
  assert.equal(ana.accuracy, 12);
  const at = Date.parse(ana.locatedAt);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, `locatedAt ${ana.locatedAt}`);
});

test('an old-gateway packet (no new fields) still works: nulls everywhere', async () => {
  assert.equal((await send(sos('F2F2', 'Ana'))).status, 202);
  const p = await pod('F2F2');
  assert.equal(p.hdop, null);
  const ana = victim(p, 'Ana');
  assert.equal(ana.lat, null);
  assert.equal(ana.lng, null);
  assert.equal(ana.accuracy, null);
  assert.equal(ana.locatedAt, null);
});

test('invalid position, accuracy or hdop are dropped, not the packet', async () => {
  const bad = [
    { victimLat: 91, victimLng: 122.07 },
    { victimLat: 6.9, victimLng: -181 },
    { victimLat: 0, victimLng: 0 },
    { victimLat: '6.9', victimLng: '122.07' },
    { victimLat: 6.9 },
    { victimLat: null, victimLng: null, victimAccuracy: null, hdop: null },
  ];
  for (const [i, extra] of bad.entries()) {
    const nodeId = `F3F${i}`;
    assert.equal((await send(sos(nodeId, 'Ana', extra))).status, 202, JSON.stringify(extra));
    const ana = victim(await pod(nodeId), 'Ana');
    assert.equal(ana.lat, null, JSON.stringify(extra));
    assert.equal(ana.locatedAt, null, JSON.stringify(extra));
  }
  // Good position, bad accuracy and hdop: position kept, the others null.
  assert.equal((await send(sos('F3FF', 'Ana',
    { victimLat: 6.9, victimLng: 122.07, victimAccuracy: 10001, hdop: 100 }))).status, 202);
  const p = await pod('F3FF');
  assert.equal(p.hdop, null);
  assert.equal(victim(p, 'Ana').lat, 6.9);
  assert.equal(victim(p, 'Ana').accuracy, null);
  for (const hdop of [-1, '1.2']) {
    await send(sos('F3FE', 'Ana', { hdop }));
    assert.equal((await pod('F3FE')).hdop, null, `hdop ${JSON.stringify(hdop)}`);
  }
});

test('a packet with no named victim ignores a position', async () => {
  await send(sos('F4F4', '', { victimLat: 6.9, victimLng: 122.07, bleVictims: 1 }));
  assert.deepEqual((await pod('F4F4')).victims, []);
});

test('a later packet without a position keeps the last known one', async () => {
  await send(sos('F5F5', 'Ana', { victimLat: 6.95, victimLng: 122.05, victimAccuracy: 8, ageMs: 5000 }));
  const locatedAt = victim(await pod('F5F5'), 'Ana').locatedAt;
  await send(sos('F5F5', 'Ben', { victimLat: 6.96, victimLng: 122.06 }));
  await send(sos('F5F5', 'Ana', { nearestRssi: -50 }));
  const p = await pod('F5F5');
  const ana = victim(p, 'Ana');
  assert.equal(ana.rssi, -50);
  assert.equal(ana.lat, 6.95);
  assert.equal(ana.lng, 122.05);
  assert.equal(ana.accuracy, 8);
  assert.equal(ana.locatedAt, locatedAt);
  assert.ok(Date.parse(ana.lastSeenAt) > Date.parse(ana.locatedAt));
  assert.equal(victim(p, 'Ben').lat, 6.96);
});

test('a new position replaces the old one', async () => {
  await send(sos('F6F6', 'Ana', { victimLat: 6.95, victimLng: 122.05, victimAccuracy: 8 }));
  await send(sos('F6F6', 'Ana', { victimLat: 6.97, victimLng: 122.04, victimAccuracy: 20 }));
  const ana = victim(await pod('F6F6'), 'Ana');
  assert.equal(ana.lat, 6.97);
  assert.equal(ana.accuracy, 20);
});

test('a position from a name that had dropped out (over 30 s) is not carried over', async () => {
  await send(sos('F7F7', 'Ana', { victimLat: 6.95, victimLng: 122.05, ageMs: 40000 }));
  await send(sos('F7F7', 'Ana'));
  const ana = victim(await pod('F7F7'), 'Ana');
  assert.equal(ana.lat, null);
  assert.equal(ana.locatedAt, null);
});

test('a late buffered packet never replaces a newer position', async () => {
  await send(sos('F8F8', 'Ana', { victimLat: 6.95, victimLng: 122.05 }));
  await send(sos('F8F8', 'Ana', { victimLat: 6.80, victimLng: 122.00, ageMs: 10000, hdop: 3 }));
  const p = await pod('F8F8');
  assert.equal(victim(p, 'Ana').lat, 6.95);
  assert.equal(p.hdop, null);
});

test('a back-dated position keeps the time the gateway heard it', async () => {
  const before = Date.now();
  await send(sos('F9F9', 'Ana', { victimLat: 6.95, victimLng: 122.05, ageMs: 20000 }));
  const at = Date.parse(victim(await pod('F9F9'), 'Ana').locatedAt);
  assert.ok(at <= before - 19000 && at >= before - 21000, `locatedAt ${at} vs ${before}`);
});

test('the USB serial path carries the same fields', async () => {
  const line = `JSON:${JSON.stringify(sos('FAFA', 'Ana',
    { victimLat: 6.93, victimLng: 122.09, victimAccuracy: 15, hdop: 0.9 }))}\r\n`;
  assert.equal(await h.app.ingestSerialPacket(parseGatewaySerialLine(line)), true);
  const p = await pod('FAFA');
  assert.equal(p.hdop, 0.9);
  assert.equal(victim(p, 'Ana').lat, 6.93);
  assert.equal(victim(p, 'Ana').accuracy, 15);
});
