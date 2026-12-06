import test from 'node:test';
import assert from 'node:assert/strict';

import {
  beaconName,
  beaconNameForUser,
  describeSosBeacon,
  parseSosBeaconPayload,
  sameSosCitizen,
  sosBeaconPayloads,
} from '../src/services/sosBeacon.ts';

test('the same citizen is matched across server name and short beacon name', () => {
  // Server full name vs beacon first name / 4-letter fallback.
  assert.equal(sameSosCitizen('Jacob Caleb', 'landslide', 'Jacob', 'landslide'), true);
  assert.equal(sameSosCitizen('Jacob Caleb', 'LANDSLIDE', 'Jaco', null), true);
  assert.equal(sameSosCitizen('Jacob', null, 'Jacob', 'flood'), true);
  // Different SOS type, different name, or no name: not the same.
  assert.equal(sameSosCitizen('Jacob Caleb', 'flood', 'Jacob', 'landslide'), false);
  assert.equal(sameSosCitizen('Jacob Caleb', 'flood', 'Ana', 'flood'), false);
  assert.equal(sameSosCitizen('', 'flood', '', 'flood'), false);
  assert.equal(sameSosCitizen(null, 'flood', 'Jacob', 'flood'), false);
});

const withCompany = (payload) => [0xff, 0xff, ...payload];

test('the name is letters and digits only, accents dropped, at most 8 characters', () => {
  assert.equal(beaconName('Jp'), 'Jp');
  assert.equal(beaconName('Peña'), 'Pena');
  assert.equal(beaconName('Juan Paolo'), 'JuanPaol');
  assert.equal(beaconName("O'Neil-2"), 'ONeil2');
  assert.equal(beaconName('  '), '');
  assert.equal(beaconName(null), '');
});

test('the beacon uses the first name, else the full name', () => {
  assert.equal(beaconNameForUser({ firstName: 'Jp', name: 'Jp Enriquez' }), 'Jp');
  assert.equal(beaconNameForUser({ firstName: '', name: 'Ana Cruz' }), 'AnaCruz');
  assert.equal(beaconNameForUser(null), '');
});

test('payload: version 1 + disaster code, then the name', () => {
  const [full] = sosBeaconPayloads('Jp', 'flood');
  assert.deepEqual(full, [0x12, 0x4a, 0x70]); // 0x1_ version, _2 flood, "Jp"
  assert.equal(sosBeaconPayloads('Jp', 'earthquake')[0][0], 0x11);
  assert.equal(sosBeaconPayloads('Jp', 'LANDSLIDE')[0][0], 0x13);
  assert.equal(sosBeaconPayloads('Jp', 'tsunami')[0][0], 0x10);
});

test('payload variants shrink so the advertisement can always start', () => {
  const variants = sosBeaconPayloads('Juan Paolo', 'flood');
  assert.deepEqual(variants.map((v) => v.length), [9, 5, 1, 0]);
  // No name: type only, then the plain beacon.
  assert.deepEqual(sosBeaconPayloads('', 'flood'), [[0x12], []]);
  // Short names do not repeat the same variant.
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood').map((v) => v.length), [3, 1, 0]);
});

test('a payload round-trips through the parser', () => {
  for (const [name, type] of [['Jp', 'flood'], ['JuanPaol', 'earthquake'], ['Ana', 'landslide']]) {
    const parsed = parseSosBeaconPayload(withCompany(sosBeaconPayloads(name, type)[0]));
    assert.deepEqual(parsed, { name, disasterType: type });
  }
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12])), { name: '', disasterType: 'flood' });
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x10, 0x41])), { name: 'A', disasterType: null });
});

test('the parser ignores beacons that are not ZamboAlert payloads', () => {
  assert.equal(parseSosBeaconPayload(null), null);
  assert.equal(parseSosBeaconPayload([0xff, 0xff]), null); // plain beacon (old app)
  assert.equal(parseSosBeaconPayload([0x4c, 0x00, 0x12]), null); // another company
  assert.equal(parseSosBeaconPayload(withCompany([0x22, 0x41])), null); // unknown version
});

test('labels', () => {
  assert.equal(describeSosBeacon('Jp', 'flood'), 'Jp · FLOOD');
  assert.equal(describeSosBeacon('Jp', null), 'Jp');
  assert.equal(describeSosBeacon('', 'earthquake'), 'EARTHQUAKE');
  assert.equal(describeSosBeacon(null, null), '');
});
