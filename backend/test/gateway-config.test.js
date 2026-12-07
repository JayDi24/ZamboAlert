const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, GATEWAY_KEY } = require('./_helpers');

let h;
let officialAuth;

before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('gw.cfg.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});

after(async () => {
  await h.close();
});

test('GET/PUT /api/settings/gateway-config require official JWT', async () => {
  const g = await h.api('GET', '/api/settings/gateway-config');
  assert.equal(g.status, 401);

  const p = await h.api('PUT', '/api/settings/gateway-config', { wifiSsid: 'TestNet' });
  assert.equal(p.status, 401);
});

test('PUT /api/settings/gateway-config validates SSID, password length, and serverUrl', async () => {
  const badBodies = [
    {},
    { wifiSsid: '   ' },
    { wifiSsid: 'A'.repeat(33) },
    { wifiSsid: 'ValidSSID', wifiPassword: 'p'.repeat(64) },
    { wifiSsid: 'ValidSSID', serverUrl: 'ftp://example.com' },
    { wifiSsid: 'ValidSSID', serverUrl: 'not-a-url' },
  ];

  for (const body of badBodies) {
    const r = await h.api('PUT', '/api/settings/gateway-config', body, officialAuth);
    assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(body)}`);
  }
});

test('PUT /api/settings/gateway-config saves config, redacts password in settings, and preserves password when omitted', async () => {
  const put1 = await h.api(
    'PUT',
    '/api/settings/gateway-config',
    {
      wifiSsid: 'BarangayHall_5G',
      wifiPassword: 'SuperSecretPassword123',
      serverUrl: 'https://zamboalert-backend.onrender.com/api/telemetry',
    },
    officialAuth
  );
  assert.equal(put1.status, 200);
  assert.equal(put1.body.wifiSsid, 'BarangayHall_5G');
  assert.equal(put1.body.hasPassword, true);
  assert.equal(put1.body.serverUrl, 'https://zamboalert-backend.onrender.com/api/telemetry');
  assert.ok(put1.body.configVersion > 0);
  assert.equal(put1.body.serialPushed, false);

  // Generic /api/settings must never leak gateway_wifi_password
  const allSettings = await h.api('GET', '/api/settings', undefined, officialAuth);
  assert.equal(allSettings.status, 200);
  assert.equal(allSettings.body.gateway_wifi_password, undefined);

  // Dedicated endpoint returns metadata without raw password
  const getCfg = await h.api('GET', '/api/settings/gateway-config', undefined, officialAuth);
  assert.equal(getCfg.status, 200);
  assert.equal(getCfg.body.wifiSsid, 'BarangayHall_5G');
  assert.equal(getCfg.body.hasPassword, true);
  assert.equal(getCfg.body.wifiPassword, undefined);

  // Updating SSID without passing wifiPassword preserves the existing password
  const put2 = await h.api(
    'PUT',
    '/api/settings/gateway-config',
    {
      wifiSsid: 'BarangayHall_Backup',
      serverUrl: 'http://192.168.1.50:3000/api/telemetry',
    },
    officialAuth
  );
  assert.equal(put2.status, 200);
  assert.equal(put2.body.wifiSsid, 'BarangayHall_Backup');
  assert.equal(put2.body.hasPassword, true);
  assert.ok(put2.body.configVersion > put1.body.configVersion);

  // Gateway HTTP sync endpoint returns full config when version is older
  const gwOld = await h.api('GET', '/api/gateway/config?version=0', undefined, {
    'X-Gateway-Key': GATEWAY_KEY,
  });
  assert.equal(gwOld.status, 200);
  assert.equal(gwOld.body.upToDate, false);
  assert.equal(gwOld.body.ssid, 'BarangayHall_Backup');
  assert.equal(gwOld.body.password, 'SuperSecretPassword123');
  assert.equal(gwOld.body.serverUrl, 'http://192.168.1.50:3000/api/telemetry');

  // Gateway HTTP sync endpoint returns upToDate when version matches
  const gwCurrent = await h.api(
    'GET',
    `/api/gateway/config?version=${put2.body.configVersion}`,
    undefined,
    { 'X-Gateway-Key': GATEWAY_KEY }
  );
  assert.equal(gwCurrent.status, 200);
  assert.equal(gwCurrent.body.upToDate, true);
});

test('GET /api/gateway/config rejects missing or invalid X-Gateway-Key', async () => {
  const noKey = await h.api('GET', '/api/gateway/config');
  assert.equal(noKey.status, 401);

  const badKey = await h.api('GET', '/api/gateway/config', undefined, {
    'X-Gateway-Key': 'wrong-key',
  });
  assert.equal(badKey.status, 401);
});

test('POST /api/settings rejects direct writes to gateway config keys', async () => {
  for (const key of ['gateway_wifi_ssid', 'gateway_wifi_password', 'gateway_server_url', 'gateway_config_version']) {
    const r = await h.api('POST', '/api/settings', { key, value: 'x' }, officialAuth);
    assert.equal(r.status, 400);
  }
});

test('gateway config check is a heartbeat: dashboard sees the gateway online with its Wi-Fi and version', async () => {
  const poll = await h.api(
    'GET',
    '/api/gateway/config?version=123&gatewayId=GW-abc123&ssid=' + encodeURIComponent('Hall WiFi'),
    undefined,
    { 'X-Gateway-Key': GATEWAY_KEY }
  );
  assert.equal(poll.status, 200);

  const cfg = await h.api('GET', '/api/settings/gateway-config', undefined, officialAuth);
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.gateway.online, true);
  assert.equal(cfg.body.gateway.gatewayId, 'GW-abc123');
  assert.equal(cfg.body.gateway.wifiSsid, 'Hall WiFi');
  assert.equal(cfg.body.gateway.configVersion, 123);
  assert.equal(cfg.body.gateway.via, 'wifi');
  assert.ok(Date.now() - Date.parse(cfg.body.gateway.lastSeenAt) < 5000);
});

test('gateway heartbeat ignores a malformed gatewayId and a too-long ssid', async () => {
  const poll = await h.api(
    'GET',
    '/api/gateway/config?version=124&gatewayId=' + encodeURIComponent('<script>') + '&ssid=' + 'S'.repeat(40),
    undefined,
    { 'X-Gateway-Key': GATEWAY_KEY }
  );
  assert.equal(poll.status, 200);

  const cfg = await h.api('GET', '/api/settings/gateway-config', undefined, officialAuth);
  assert.equal(cfg.body.gateway.gatewayId, 'GW-abc123'); // kept from the last good check
  assert.equal(cfg.body.gateway.wifiSsid, 'Hall WiFi');
  assert.equal(cfg.body.gateway.configVersion, 124);
});

test('a rejected gateway key does not count as the gateway being seen', async () => {
  const before = await h.api('GET', '/api/settings/gateway-config', undefined, officialAuth);
  await h.api('GET', '/api/gateway/config?gatewayId=GW-intruder', undefined, { 'X-Gateway-Key': 'wrong-key' });
  const after = await h.api('GET', '/api/settings/gateway-config', undefined, officialAuth);
  assert.equal(after.body.gateway.gatewayId, before.body.gateway.gatewayId);
});
