import test from 'node:test';
import assert from 'node:assert/strict';

import {
  beaconName,
  beaconNameForUser,
  describeSosBeacon,
  isBeaconSession,
  newBeaconSession,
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
  assert.deepEqual(variants.map((v) => v.length), [9, 8, 5, 1, 0]);
  // No name: type only, then the plain beacon.
  assert.deepEqual(sosBeaconPayloads('', 'flood'), [[0x12], []]);
  // Short names do not repeat the same variant.
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood').map((v) => v.length), [3, 1, 0]);
});

test('a payload round-trips through the parser', () => {
  for (const [name, type] of [['Jp', 'flood'], ['JuanPaol', 'earthquake'], ['Ana', 'landslide']]) {
    const parsed = parseSosBeaconPayload(withCompany(sosBeaconPayloads(name, type)[0]));
    assert.deepEqual(parsed, { name, disasterType: type, session: null });
  }
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12])), { name: '', disasterType: 'flood', session: null });
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x10, 0x41])), { name: 'A', disasterType: null, session: null });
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

test('the session byte follows the meta byte, in every variant but the plain beacon', () => {
  const variants = sosBeaconPayloads('Juan Paolo', 'flood', 0xa7);
  assert.deepEqual(variants.map((v) => v.length), [10, 9, 6, 2, 0]);
  for (const v of variants.slice(0, -1)) assert.deepEqual(v.slice(0, 2), [0x12, 0xa7]);
  // Not a session byte: left out.
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0x41)[0], [0x12, 0x4a, 0x70]);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', null)[0], [0x12, 0x4a, 0x70]);
});

test('a payload with a session round-trips; the name is read after it', () => {
  for (const [name, type, session] of [['JuanPaol', 'flood', 0x80], ['Ana', 'earthquake', 0xff]]) {
    const parsed = parseSosBeaconPayload(withCompany(sosBeaconPayloads(name, type, session)[0]));
    assert.deepEqual(parsed, { name, disasterType: type, session });
  }
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12, 0x90])), { name: '', disasterType: 'flood', session: 0x90 });
});

test('a reader that skips non-letters (pods, older apps) still gets the name', () => {
  const payload = sosBeaconPayloads('JuanPaol', 'flood', 0xc3)[0];
  const oldName = payload.slice(1).map((b) => String.fromCharCode(b)).filter((c) => /[A-Za-z0-9]/.test(c)).join('');
  assert.equal(oldName, 'JuanPaol');
});

test('a new session is a valid byte and never the last one sent', () => {
  for (let i = 0; i < 200; i++) {
    const prev = 0x80 + (i % 128);
    const next = newBeaconSession(prev);
    assert.equal(isBeaconSession(next), true);
    assert.notEqual(next, prev);
  }
  // The random pick landing on the last session moves to the next value.
  assert.equal(newBeaconSession(0x80, () => 0), 0x81);
  assert.equal(newBeaconSession(0xff, () => 0.9999), 0x80);
  assert.equal(isBeaconSession(newBeaconSession(null, () => 1)), true);
  assert.equal(isBeaconSession(0x7f), false);
  assert.equal(isBeaconSession(0x100), false);
});
