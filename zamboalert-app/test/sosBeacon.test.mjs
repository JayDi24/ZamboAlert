import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BEACON_REFRESH_MIN_MS,
  beaconDistanceM,
  beaconName,
  beaconNeedsScanResponse,
  beaconNameForUser,
  describeSosBeacon,
  encodeBeaconAccuracy,
  isBeaconSession,
  newBeaconSession,
  parseSosBeaconPayload,
  sameSosCitizen,
  shouldRefreshBeaconFix,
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
const noFix = { lat: null, lng: null, accuracy: null };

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
    assert.deepEqual(parsed, { name, disasterType: type, session: null, ...noFix });
  }
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12])), { name: '', disasterType: 'flood', session: null, ...noFix });
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x10, 0x41])), { name: 'A', disasterType: null, session: null, ...noFix });
});

test('the parser ignores beacons that are not ZamboAlert payloads', () => {
  assert.equal(parseSosBeaconPayload(null), null);
  assert.equal(parseSosBeaconPayload([0xff, 0xff]), null); // plain beacon (old app)
  assert.equal(parseSosBeaconPayload([0x4c, 0x00, 0x12]), null); // another company
  assert.equal(parseSosBeaconPayload(withCompany([0x32, 0x41])), null); // unknown version
  assert.equal(parseSosBeaconPayload(withCompany([0x22, 0x90, 1, 2, 3])), null); // v2 cut short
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
    assert.deepEqual(parsed, { name, disasterType: type, session, ...noFix });
  }
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12, 0x90])), { name: '', disasterType: 'flood', session: 0x90, ...noFix });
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

// ─── Version 2: GPS position in the beacon ──────────────────────────────────

const ZAMBO = { lat: 6.921406, lng: 122.079013, accuracy: 7.2 };

test('with a fix and a session, GPS (v2) variants come first, then the v1 ones', () => {
  const variants = sosBeaconPayloads('Juan Paolo', 'flood', 0xa7, ZAMBO);
  assert.deepEqual(variants.map((v) => v.length), [19, 15, 11, 10, 9, 6, 2, 0]);
  assert.deepEqual(variants.map(beaconNeedsScanResponse), [true, true, true, false, false, false, false, false]);
  for (const v of variants.slice(0, 3)) {
    assert.equal(v[0], 0x22); // version 2, flood
    assert.equal(v[1], 0xa7); // session
    assert.ok(v.length <= 19);
  }
  // v1 variants are exactly the ones sent without a fix.
  assert.deepEqual(variants.slice(3), sosBeaconPayloads('Juan Paolo', 'flood', 0xa7));
  // Short names do not repeat a variant.
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, ZAMBO).map((v) => v.length), [13, 11, 4, 2, 0]);
});

test('no GPS variants without a session or a usable fix', () => {
  const v1 = sosBeaconPayloads('Jp', 'flood', 0xa7);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, null), v1);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, { lat: 0, lng: 0 }), v1);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, { lat: 91, lng: 122 }), v1);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, { lat: 6.9, lng: -181 }), v1);
  assert.deepEqual(sosBeaconPayloads('Jp', 'flood', 0xa7, { lat: NaN, lng: 122 }), v1);
  assert.equal(sosBeaconPayloads('Jp', 'flood', null, ZAMBO).some(beaconNeedsScanResponse), false);
  assert.equal(beaconNeedsScanResponse([]), false);
});

test('v2 layout: meta, session, lat/lng int32 LE x 1e6, accuracy, name', () => {
  const [full] = sosBeaconPayloads('Jp', 'earthquake', 0x80, { lat: 1.5, lng: -2.000001, accuracy: 8 });
  assert.deepEqual(full, [
    0x21, 0x80,
    0x60, 0xe3, 0x16, 0x00, // 1500000
    0x7f, 0x7b, 0xe1, 0xff, // -2000001
    8,
    0x4a, 0x70,
  ]);
});

test('a v2 payload round-trips through the parser, negative coordinates too', () => {
  const cases = [
    ['JuanPaol', 'flood', 0xa7, ZAMBO, 8],
    ['Ana', 'landslide', 0x80, { lat: -33.868820, lng: -151.209295, accuracy: 3 }, 3],
    ['', 'earthquake', 0xff, { lat: 90, lng: -180, accuracy: null }, null],
    ['Jp', null, 0x91, { lat: -0.000001, lng: 0.000001, accuracy: 0.4 }, 1],
  ];
  for (const [name, type, session, fix, accuracy] of cases) {
    const parsed = parseSosBeaconPayload(withCompany(sosBeaconPayloads(name, type, session, fix)[0]));
    assert.equal(parsed.name, name);
    assert.equal(parsed.disasterType, type);
    assert.equal(parsed.session, session);
    assert.equal(parsed.lat, Math.round(fix.lat * 1e6) / 1e6);
    assert.equal(parsed.lng, Math.round(fix.lng * 1e6) / 1e6);
    assert.equal(parsed.accuracy, accuracy);
  }
  // The no-name variant still has the position.
  const variants = sosBeaconPayloads('JuanPaol', 'flood', 0xa7, ZAMBO);
  const bare = parseSosBeaconPayload(new Uint8Array(withCompany(variants[2])));
  assert.deepEqual(bare, { name: '', disasterType: 'flood', session: 0xa7, lat: 6.921406, lng: 122.079013, accuracy: 8 });
});

test('accuracy byte: rounded up, min 1, 255 = 255 m or worse, 0 = unknown', () => {
  assert.equal(encodeBeaconAccuracy(0), 1);
  assert.equal(encodeBeaconAccuracy(0.4), 1);
  assert.equal(encodeBeaconAccuracy(7.01), 8);
  assert.equal(encodeBeaconAccuracy(254), 254);
  assert.equal(encodeBeaconAccuracy(254.2), 255);
  assert.equal(encodeBeaconAccuracy(300), 255);
  assert.equal(encodeBeaconAccuracy(null), 0);
  assert.equal(encodeBeaconAccuracy(undefined), 0);
  assert.equal(encodeBeaconAccuracy(-1), 0);
  assert.equal(encodeBeaconAccuracy(NaN), 0);
  for (const [acc, read] of [[0, 1], [0.4, 1], [254.2, 255], [300, 255], [null, null]]) {
    const payload = sosBeaconPayloads('Jp', 'flood', 0x90, { ...ZAMBO, accuracy: acc })[0];
    assert.equal(parseSosBeaconPayload(withCompany(payload)).accuracy, read);
  }
});

test('a v2 beacon with an impossible position keeps the rest, position null', () => {
  const v2 = (lat, lng) => {
    const b = [0x22, 0x90];
    for (const v of [lat, lng]) b.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
    return withCompany([...b, 9, 0x4a, 0x70]);
  };
  for (const [lat, lng] of [[0, 0], [90_000_001, 0], [-90_000_001, 1], [1, 180_000_001], [1, -180_000_001]]) {
    assert.deepEqual(parseSosBeaconPayload(v2(lat, lng)), { name: 'Jp', disasterType: 'flood', session: 0x90, ...noFix });
  }
  assert.equal(parseSosBeaconPayload(v2(6_921_406, 122_079_013)).lat, 6.921406);
});

test('v1 beacons from older apps still parse, with no position', () => {
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x12, 0x4a, 0x70])), { name: 'Jp', disasterType: 'flood', session: null, ...noFix });
  assert.deepEqual(parseSosBeaconPayload(withCompany([0x13, 0xc0, 0x41, 0x6e, 0x61])), { name: 'Ana', disasterType: 'landslide', session: 0xc0, ...noFix });
});

test('distance between positions', () => {
  assert.equal(beaconDistanceM(ZAMBO, ZAMBO), 0);
  // 0.0001 deg of latitude is about 11.1 m.
  const d = beaconDistanceM(ZAMBO, { lat: ZAMBO.lat + 0.0001, lng: ZAMBO.lng });
  assert.ok(d > 11 && d < 11.2, String(d));
});

test('the beacon is refreshed for a first fix, a 10 m move or a much better accuracy, at most every 15 s', () => {
  const t0 = 1_000_000;
  const later = t0 + BEACON_REFRESH_MIN_MS;
  const near = (dLat, accuracy) => ({ lat: ZAMBO.lat + dLat, lng: ZAMBO.lng, accuracy });
  // No position in the beacon yet.
  assert.equal(shouldRefreshBeaconFix(null, ZAMBO, t0, later), true);
  assert.equal(shouldRefreshBeaconFix(null, ZAMBO, t0, later - 1), false);
  assert.equal(shouldRefreshBeaconFix(null, null, t0, later), false);
  assert.equal(shouldRefreshBeaconFix(ZAMBO, { lat: 0, lng: 0 }, t0, later), false);
  // Moved: 11 m yes, 5.5 m no.
  assert.equal(shouldRefreshBeaconFix(ZAMBO, near(0.0001, 7.2), t0, later), true);
  assert.equal(shouldRefreshBeaconFix(ZAMBO, near(0.00005, 7.2), t0, later), false);
  assert.equal(shouldRefreshBeaconFix(ZAMBO, near(0.0001, 7.2), t0, t0 + 5_000), false);
  // Accuracy: 40 m -> 20 m yes, 40 m -> 21 m no; unknown either side no.
  const rough = { ...ZAMBO, accuracy: 40 };
  assert.equal(shouldRefreshBeaconFix(rough, { ...ZAMBO, accuracy: 20 }, t0, later), true);
  assert.equal(shouldRefreshBeaconFix(rough, { ...ZAMBO, accuracy: 21 }, t0, later), false);
  assert.equal(shouldRefreshBeaconFix(rough, { ...ZAMBO, accuracy: null }, t0, later), false);
  assert.equal(shouldRefreshBeaconFix({ ...ZAMBO, accuracy: null }, { ...ZAMBO, accuracy: 3 }, t0, later), false);
  // Same position, same accuracy: no.
  assert.equal(shouldRefreshBeaconFix(ZAMBO, ZAMBO, t0, later + 60_000), false);
});
