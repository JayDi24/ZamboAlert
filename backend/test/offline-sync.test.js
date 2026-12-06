// Offline field use: rescuer logs re-sent after a lost answer are stored once,
// keep the time they were made, and pod packets carry the SOS disaster type.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let phone;
let officialAuth;
const EMAIL = 'offline.rescuer@example.com';
const PASSWORD = 'Rescuer#123';

before(async () => {
  h = await startApp();
  const offId = await h.registerOfficial('offline.official@example.com');
  await h.approveOfficial(offId);
  const official = await h.officialToken('offline.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };

  const s = await h.api('POST', '/api/auth/signup', {
    firstName: 'Off', lastName: 'Line', email: EMAIL, password: PASSWORD, role: 'rescuer', contactNumber: '0917',
  });
  assert.equal(s.status, 200);
  const { docUploadToken } = s.body;
  assert.equal((await h.api('POST', '/api/auth/rescuer-verify', {
    email: EMAIL, idType: 'Barangay ID', idNumber: 'B-1', idFrontUri: 'data:f', idBackUri: 'data:b', docUploadToken,
  })).status, 200);
  const reg = await h.api('POST', '/api/rescuers/register', {
    email: EMAIL, first_name: 'Off', last_name: 'Line', phone_number: '0917', id_type: 'Barangay ID', id_number: 'B-1', docUploadToken,
  });
  assert.equal(reg.status, 201);
  assert.equal((await h.api('POST', `/api/rescuers/verify/${reg.body.rescuerId}`, {}, officialAuth)).status, 200);
  assert.equal((await h.api('POST', '/api/auth/verify-email', { email: EMAIL, code: h.lastCode(EMAIL) })).status, 200);
  const login = await h.api('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD, role: 'rescuer' });
  assert.equal(login.status, 200, login.text);
  phone = { Authorization: `Bearer ${login.body.session.token}` };
});
after(async () => { await h.close(); });

const countLogs = async clientId =>
  (await h.dbGet('SELECT COUNT(*) AS n FROM rescuer_reports WHERE client_id=?', [clientId])).n;

test('a rescuer log sent twice with the same client_id is stored once', async () => {
  const body = {
    log_type: 'casualty_count', casualty_count: 2, disaster_type: 'Flood', client_id: 'log_abc12345',
  };
  const first = await h.api('POST', '/api/logs/rescuer', body, phone);
  assert.equal(first.status, 201, first.text);
  const again = await h.api('POST', '/api/logs/rescuer', body, phone);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.id, first.body.id);
  assert.equal(await countLogs('log_abc12345'), 1);
});

test('logs without a client_id are still stored every time', async () => {
  const body = { log_type: 'victim_update', victim_label: 'ANA', victim_status: 'safe' };
  assert.equal((await h.api('POST', '/api/logs/rescuer', body, phone)).status, 201);
  assert.equal((await h.api('POST', '/api/logs/rescuer', body, phone)).status, 201);
  const n = (await h.dbGet("SELECT COUNT(*) AS n FROM rescuer_reports WHERE victim_label='ANA'")).n;
  assert.equal(n, 2);
});

test('an invalid client_id is ignored instead of rejected', async () => {
  const r = await h.api('POST', '/api/logs/rescuer', {
    log_type: 'victim_update', victim_label: 'BEN', client_id: 'bad id!',
  }, phone);
  assert.equal(r.status, 201);
  const row = await h.dbGet("SELECT client_id FROM rescuer_reports WHERE victim_label='BEN'");
  assert.equal(row.client_id, null);
});

test('recorded_at keeps the time an offline log was made', async () => {
  const madeAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const r = await h.api('POST', '/api/logs/rescuer', {
    log_type: 'victim_update', victim_label: 'CARL', client_id: 'log_time0001', recorded_at: madeAt.toISOString(),
  }, phone);
  assert.equal(r.status, 201, r.text);
  const row = await h.dbGet("SELECT created_at FROM rescuer_reports WHERE client_id='log_time0001'");
  assert.equal(row.created_at, madeAt.toISOString().replace('T', ' ').slice(0, 19));
});

test('recorded_at in the future or older than 7 days falls back to the server time', async () => {
  for (const [id, at] of [
    ['log_future01', new Date(Date.now() + 60 * 60 * 1000).toISOString()],
    ['log_old00001', new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()],
    ['log_garbage1', 'not a date'],
  ]) {
    const r = await h.api('POST', '/api/logs/rescuer', {
      log_type: 'victim_update', victim_label: 'DAN', client_id: id, recorded_at: at,
    }, phone);
    assert.equal(r.status, 201, r.text);
    const row = await h.dbGet('SELECT created_at FROM rescuer_reports WHERE client_id=?', [id]);
    const ageMs = Date.now() - Date.parse(`${row.created_at.replace(' ', 'T')}Z`);
    assert.ok(Math.abs(ageMs) < 60_000, `${id} should use the server time, got ${row.created_at}`);
  }
});

const packet = (nodeId, extra = {}) => ({
  nodeId, gatewayId: 'GW-1', seq: 1, msgType: 1, fix: true, lat: 6.91, lng: 122.07,
  gatewayLat: 6.92, gatewayLng: 122.08, sats: 7, bleVictims: 1, nearestRssi: -60,
  nearestVictimId: 'Jp', victimStatus: 0, hopCount: 3, uptime: 100, loraRssi: -90, loraSnr: 8.5,
  ...extra,
});
const sendPacket = body => h.api('POST', '/api/telemetry', body, { 'X-Gateway-Key': GATEWAY_KEY });
const pod = async nodeId =>
  (await h.api('GET', '/api/telemetry', undefined, officialAuth)).body.find(p => p.nodeId === nodeId);

test('pod packets carry the SOS name and disaster type to the dashboard', async () => {
  assert.equal((await sendPacket(packet('D1', { disasterType: 2 }))).status, 202);
  const p = await pod('D1');
  assert.equal(p.nearestVictimId, 'Jp');
  assert.equal(p.disasterType, 'flood');

  await sendPacket(packet('D2', { disasterType: 1 }));
  assert.equal((await pod('D2')).disasterType, 'earthquake');
  await sendPacket(packet('D3', { disasterType: 3 }));
  assert.equal((await pod('D3')).disasterType, 'landslide');
});

test('older gateways without disasterType still report, with no type', async () => {
  assert.equal((await sendPacket(packet('D4'))).status, 202);
  assert.equal((await pod('D4')).disasterType, null);
  await sendPacket(packet('D5', { disasterType: 0 }));
  assert.equal((await pod('D5')).disasterType, null);
});

test('an invalid disasterType rejects the packet', async () => {
  assert.equal((await sendPacket(packet('D6', { disasterType: 'flood' }))).status, 400);
  assert.equal((await sendPacket(packet('D7', { disasterType: 300 }))).status, 400);
});
