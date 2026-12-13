// A citizen with no internet turns their SOS off: the server never gets the
// cancel, but the pod that heard their beacon stops hearing it. Then the SOS
// leaves the dashboard (GET /api/sos and the map's virtual pods).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('beacon.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});
after(async () => { await h.close(); });

let n = 0;
let seq = 1;

/** An open SOS from a new citizen `first`, whose phone went silent `silentMin` ago. */
async function openSos(first, silentMin = 5) {
  const who = await h.citizenSession(`beacon.c${++n}@example.com`, { firstName: first, lastName: `Cruz${n}` });
  const r = await h.api('POST', '/api/sos',
    { clientId: `beacon-phone-${n}`, disasterType: 'flood', lat: 6.91, lng: 122.07 },
    { Authorization: `Bearer ${who.token}` });
  assert.equal(r.status, 201, r.text);
  const seen = new Date(Date.now() - silentMin * 60_000).toISOString();
  await h.dbRun('UPDATE citizen_sos SET last_seen_at=?, created_at=? WHERE id=?', [seen, seen, r.body.id]);
  return r.body;
}

/** A pod packet heard `ageS` seconds ago naming `name` (or nobody). */
const packet = (nodeId, name, ageS = 0) => h.api('POST', '/api/telemetry', {
  nodeId, gatewayId: 'GW-1', seq: seq++, msgType: name ? 1 : 0, fix: false, lat: null, lng: null,
  gatewayLat: 6.92, gatewayLng: 122.08, sats: 0, bleVictims: name ? 1 : 0, nearestRssi: name ? -60 : -127,
  nearestVictimId: name || '', victimStatus: 0, hopCount: 0, uptime: 100, loraRssi: -90, loraSnr: 8,
  disasterType: name ? 2 : 0, ageMs: ageS * 1000,
}, { 'X-Gateway-Key': GATEWAY_KEY });

const listed = async id => (await h.api('GET', '/api/sos', undefined, officialAuth)).body.some(s => s.id === id);
const onMap = async () => (await h.api('GET', '/api/telemetry', undefined, officialAuth)).body
  .filter(p => p.gatewayId === 'CITIZEN-APP-GATEWAY').length;

test('the pod that heard the beacon no longer hears it: the SOS leaves the dashboard', async () => {
  const s = await openSos('Pedro');
  const mapBefore = await onMap();
  await packet('B0B0', 'Pedro', 40);
  assert.equal(await listed(s.id), true, 'still on while the pod hears it');
  await packet('B0B0', '');
  assert.equal(await listed(s.id), false);
  assert.equal(await onMap(), mapBefore - 1);
  const row = await h.dbGet('SELECT status FROM citizen_sos WHERE id=?', [s.id]);
  assert.equal(row.status, 'active', 'only hidden: the row is not closed');
});

test('still heard by the pod: stays', async () => {
  const s = await openSos('Rosa');
  await packet('B1B1', 'Rosa', 40);
  await packet('B1B1', 'Rosa');
  assert.equal(await listed(s.id), true);
});

test('a gap shorter than 30 s is not enough', async () => {
  const s = await openSos('Lito');
  await packet('B2B2', 'Lito', 10);
  await packet('B2B2', '');
  assert.equal(await listed(s.id), true);
});

test('heard again after the gap: back on the dashboard', async () => {
  const s = await openSos('Nena');
  await packet('B3B3', 'Nena', 60);
  await packet('B3B3', '', 20);
  assert.equal(await listed(s.id), false);
  await packet('B3B3', 'Nena');
  assert.equal(await listed(s.id), true);
});

test('a phone still sending heartbeats is never hidden by the pod', async () => {
  const s = await openSos('Badong', 0);
  await packet('B4B4', 'Badong', 40);
  await packet('B4B4', '');
  assert.equal(await listed(s.id), true);
});

test('a pod that never heard the citizen proves nothing', async () => {
  const s = await openSos('Caloy');
  await packet('B5B5', '');
  assert.equal(await listed(s.id), true);
});

// Offline: the gateway is plugged into the PC running the backend by USB, so
// pod reports arrive as serial JSON lines, not HTTP.
test('works with the gateway on USB (no internet): a burst of serial packets', async () => {
  const { ingestSerialPacket } = h.app;
  const s = await openSos('Tonyo');
  const line = (name, ageS) => ({
    nodeId: 'C0C0', gatewayId: 'GW-USB', seq: seq++, msgType: name ? 1 : 0, fix: false, lat: null, lng: null,
    gatewayLat: 6.92, gatewayLng: 122.08, sats: 0, bleVictims: name ? 1 : 0, nearestRssi: name ? -60 : -127,
    nearestVictimId: name || '', victimStatus: 0, hopCount: 0, uptime: 100, loraRssi: -90, loraSnr: 8,
    disasterType: name ? 2 : 0, ageMs: ageS * 1000,
  });
  // Sent back to back without waiting, like lines read from the serial port.
  const results = [ingestSerialPacket(line('Tonyo', 60)), ingestSerialPacket(line('Tonyo', 45))];
  assert.deepEqual(await Promise.all(results), [true, true]);
  assert.equal(await listed(s.id), true, 'heard 45 s ago, pod has not reported since');
  assert.equal(await ingestSerialPacket(line('', 0)), true);
  assert.equal(await listed(s.id), false);
  const row = await h.dbGet('SELECT beacon_heard_at FROM citizen_sos WHERE id=?', [s.id]);
  assert.ok(Date.now() - Date.parse(row.beacon_heard_at) < 50_000, 'the newer hearing is kept');
});
