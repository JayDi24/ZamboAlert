const test = require('node:test');
const assert = require('node:assert/strict');
const { parseGatewaySerialLine, pickGatewayPort, formatWifiSerialCommand } = require('../src/serialGateway');

test('parseGatewaySerialLine parses valid JSON: lines from gateway UART', () => {
  const line = 'JSON:{"gatewayId":"GW-28a879c9","nodeId":"04434ECA","msgType":1,"fix":true,"lat":6.910732,"lng":122.072375}\r\n';
  const parsed = parseGatewaySerialLine(line);
  assert.equal(parsed.gatewayId, 'GW-28a879c9');
  assert.equal(parsed.nodeId, '04434ECA');
  assert.equal(parsed.msgType, 1);
});

test('parseGatewaySerialLine ignores non-JSON or malformed lines', () => {
  assert.equal(parseGatewaySerialLine('HTTP forward: skipped (backoff)'), null);
  assert.equal(parseGatewaySerialLine('JSON:{not valid json'), null);
  assert.equal(parseGatewaySerialLine(''), null);
});

test('pickGatewayPort prefers known ESP32 USB-UART vendor IDs or configured path', () => {
  const ports = [
    { path: 'COM1' },
    { path: 'COM5', vendorId: '10C4' },
    { path: 'COM8', vendorId: '9999' },
  ];
  assert.equal(pickGatewayPort(ports).path, 'COM5');
  assert.equal(pickGatewayPort(ports, 'COM8').path, 'COM8');
  assert.equal(pickGatewayPort([{ path: 'COM1' }]), null);
});

test('formatWifiSerialCommand formats SET_WIFI JSON line for gateway UART', () => {
  const cmd = formatWifiSerialCommand({
    ssid: 'BarangayHall',
    password: 'secret"123',
    serverUrl: 'https://zamboalert.onrender.com/api/telemetry',
    version: 42,
  });
  assert.ok(cmd.startsWith('SET_WIFI:'));
  assert.ok(cmd.endsWith('\n'));
  const parsed = JSON.parse(cmd.slice('SET_WIFI:'.length).trim());
  assert.deepEqual(parsed, {
    ssid: 'BarangayHall',
    password: 'secret"123',
    serverUrl: 'https://zamboalert.onrender.com/api/telemetry',
    version: 42,
  });
});
