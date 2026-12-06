import test from 'node:test';
import assert from 'node:assert/strict';

import { decodeBleTelemetryFrame } from '../src/rescuer/services/bleFrameDecoder.ts';

function buildFrame({
  magic = 0xaa,
  msgType = 1,
  nodeId = 0x1a2b3c4d,
  seq = 42,
  lat = 6.9214,
  lng = 122.079,
  sats = 7,
  gpsFix = 1,
  bleVictims = 2,
  nearestRssi = -64,
  victimId = 'AB12CD34',
  victimStatus = 3,
  hopCount = 3,
  uptimeSec = 900,
  loraRssi = -82,
  loraSnr = 8,
  isLocal = 0,
  disasterType, // undefined = old 40-byte frame (pods flashed before disasterType)
} = {}) {
  const hasDisaster = disasterType !== undefined;
  const buf = Buffer.alloc(hasDisaster ? 41 : 40);
  const tail = hasDisaster ? 37 : 36;
  buf.writeUInt8(magic, 0);
  buf.writeUInt8(msgType, 1);
  buf.writeUInt32LE(nodeId, 2);
  buf.writeUInt32LE(seq, 6);
  buf.writeInt32LE(Math.round(lat * 1e6), 10);
  buf.writeInt32LE(Math.round(lng * 1e6), 14);
  buf.writeUInt8(sats, 18);
  buf.writeUInt8(gpsFix, 19);
  buf.writeUInt8(bleVictims, 20);
  buf.writeInt8(nearestRssi, 21);
  buf.write(victimId.slice(0, 8), 22, 'ascii');
  buf.writeUInt8(victimStatus, 30);
  buf.writeUInt8(hopCount, 31);
  buf.writeUInt32LE(uptimeSec, 32);
  if (hasDisaster) buf.writeUInt8(disasterType, 36);
  buf.writeInt16LE(loraRssi, tail);
  buf.writeInt8(loraSnr, tail + 2);
  buf.writeUInt8(isLocal, tail + 3);
  return buf.toString('base64');
}

test('decodes a 40-byte LoRa-relayed BleTelemetryFrame', () => {
  const b64 = buildFrame();
  const parsed = decodeBleTelemetryFrame(b64, '2026-12-04T08:00:00.000Z');
  assert.ok(parsed);
  assert.equal(parsed.nodeId, '1A2B3C4D');
  assert.equal(parsed.gatewayId, 'BLE-POD-LORA');
  assert.equal(parsed.msgType, 1);
  assert.equal(parsed.seq, 42);
  assert.equal(parsed.fix, true);
  assert.ok(Math.abs(parsed.lat - 6.9214) < 1e-6);
  assert.ok(Math.abs(parsed.lng - 122.079) < 1e-6);
  assert.equal(parsed.sats, 7);
  assert.equal(parsed.bleVictims, 2);
  assert.equal(parsed.nearestRssi, -64);
  assert.equal(parsed.nearestVictimId, 'AB12CD34');
  assert.equal(parsed.victimStatus, 3);
  assert.equal(parsed.hopCount, 3);
  assert.equal(parsed.loraRssi, -82);
  assert.equal(parsed.loraSnr, 8);
  assert.equal(parsed.receivedAt, '2026-12-04T08:00:00.000Z');
});

test('marks local pod frames with BLE-POD-LOCAL and null coords when no GPS fix', () => {
  const b64 = buildFrame({ gpsFix: 0, sats: 0, isLocal: 1, msgType: 0, bleVictims: 0 });
  const parsed = decodeBleTelemetryFrame(b64, '2026-12-04T08:00:00.000Z');
  assert.ok(parsed);
  assert.equal(parsed.gatewayId, 'BLE-POD-LOCAL');
  assert.equal(parsed.fix, false);
  assert.equal(parsed.lat, null);
  assert.equal(parsed.lng, null);
});

test('rejects short or invalid-magic frames', () => {
  assert.equal(decodeBleTelemetryFrame(Buffer.alloc(20).toString('base64')), null);
  assert.equal(decodeBleTelemetryFrame(buildFrame({ magic: 0x55 })), null);
});

test('decodes the 41-byte frame with the SOS name and disaster type', () => {
  const parsed = decodeBleTelemetryFrame(
    buildFrame({ victimId: 'Jp', disasterType: 2, loraRssi: -77, loraSnr: -3, isLocal: 1 }),
    '2026-12-04T08:00:00.000Z',
  );
  assert.ok(parsed);
  assert.equal(parsed.nearestVictimId, 'Jp');
  assert.equal(parsed.disasterType, 'flood');
  assert.equal(parsed.loraRssi, -77);
  assert.equal(parsed.loraSnr, -3);
  assert.equal(parsed.gatewayId, 'BLE-POD-LOCAL');
  assert.equal(parsed.uptime, undefined);
});

test('old 40-byte frames still decode, with no disaster type', () => {
  const parsed = decodeBleTelemetryFrame(buildFrame({ loraRssi: -90 }));
  assert.ok(parsed);
  assert.equal(parsed.disasterType, null);
  assert.equal(parsed.loraRssi, -90);
});

test('unknown disaster codes decode as null', () => {
  assert.equal(decodeBleTelemetryFrame(buildFrame({ disasterType: 0 })).disasterType, null);
  assert.equal(decodeBleTelemetryFrame(buildFrame({ disasterType: 9 })).disasterType, null);
  assert.equal(decodeBleTelemetryFrame(buildFrame({ disasterType: 1 })).disasterType, 'earthquake');
  assert.equal(decodeBleTelemetryFrame(buildFrame({ disasterType: 3 })).disasterType, 'landslide');
});
