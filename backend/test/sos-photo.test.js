const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
let rawServer;      // second listener on the same app, for reading binary responses
let rawBase;
let officialAuth;   // dashboard JWT header
let rescuerAuth;    // approved rescuer mobile JWT header
before(async () => {
  h = await startApp();
  // h.api reads bodies as text, so photo bytes are fetched from our own listener.
  rawServer = await new Promise(resolve => { const s = h.app.listen(0, '127.0.0.1', () => resolve(s)); });
  rawBase = `http://127.0.0.1:${rawServer.address().port}`;
  const official = await h.approvedOfficialToken('photo.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  const rescuer = await h.createRescuer('photo.rescuer@example.com', official);
  rescuerAuth = { Authorization: `Bearer ${rescuer.token}` };
});
after(async () => {
  if (rawServer.closeAllConnections) rawServer.closeAllConnections();
  await new Promise(resolve => rawServer.close(() => resolve()));
  await h.close();
});

const bearer = token => ({ Authorization: `Bearer ${token}` });
const key = ownerKey => ({ 'X-SOS-Key': ownerKey });

// Tiny byte strings that start with each format's magic bytes.
const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(60, 0x11), Buffer.from([0xFF, 0xD9])]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(40, 0x22)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(24, 0x33)]);

/** A fresh citizen with one open SOS; returns { id, ownerKey }. */
let n = 0;
async function openSos() {
  const who = await h.citizenSession(`photo.c${++n}@example.com`, { firstName: 'Ana', lastName: `Reyes${n}` });
  const r = await h.api('POST', '/api/sos', { clientId: `photo-phone-${n}`, disasterType: 'flood', lat: 6.9, lng: 122.0 }, bearer(who.token));
  assert.equal(r.status, 201, r.text);
  return { id: r.body.id, ownerKey: r.body.ownerKey };
}

const upload = (id, ownerKey, photo, mimeType = 'image/jpeg') =>
  h.api('PUT', `/api/sos/${id}/photo`, { photo, mimeType }, ownerKey ? key(ownerKey) : {});

const listItem = async (id, auth = officialAuth) =>
  (await h.api('GET', '/api/sos', undefined, auth)).body.find(s => s.id === id);

/** GET the photo as raw bytes. */
async function fetchPhoto(id, headers = {}) {
  const resp = await fetch(`${rawBase}/api/sos/${id}/photo`, { headers });
  return { status: resp.status, headers: resp.headers, bytes: Buffer.from(await resp.arrayBuffer()) };
}

test('upload needs the SOS owner key', async () => {
  const { id, ownerKey } = await openSos();
  const photo = JPEG.toString('base64');
  assert.equal((await upload(id, null, photo)).status, 403);
  assert.equal((await upload(id, 'f'.repeat(64), photo)).status, 403);
  // A dashboard session is not a substitute for the key.
  assert.equal((await h.api('PUT', `/api/sos/${id}/photo`, { photo }, officialAuth)).status, 403);
  assert.equal((await upload('SOS-00000000', ownerKey, photo)).status, 404);
  assert.equal(await h.dbGet('SELECT sos_id FROM citizen_sos_photos WHERE sos_id=?', [id]), undefined);
});

test('a JPEG upload is stored, listed, and served back byte for byte', async () => {
  const { id, ownerKey } = await openSos();
  const r = await upload(id, ownerKey, JPEG.toString('base64'), 'image/png');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { id, hasPhoto: true });

  const row = await h.dbGet('SELECT mime, data, created_at FROM citizen_sos_photos WHERE sos_id=?', [id]);
  assert.equal(row.mime, 'image/jpeg', 'type comes from the magic bytes, not mimeType');
  assert.ok(Buffer.from(row.data).equals(JPEG));

  const item = await listItem(id);
  assert.equal(item.hasPhoto, true);
  assert.equal(item.photoAt, row.created_at);
  assert.ok(!Number.isNaN(Date.parse(item.photoAt)));
  assert.equal((await listItem(id, rescuerAuth)).hasPhoto, true);

  for (const auth of [officialAuth, rescuerAuth]) {
    const p = await fetchPhoto(id, auth);
    assert.equal(p.status, 200);
    assert.equal(p.headers.get('content-type'), 'image/jpeg');
    assert.equal(p.headers.get('cache-control'), 'private, no-store');
    assert.equal(p.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(p.bytes.equals(JPEG));
  }

  // The phone's own status view does not change shape.
  const s = await h.api('GET', `/api/sos/${id}/status`, undefined, key(ownerKey));
  assert.equal(s.body.hasPhoto, undefined);
  assert.equal(s.body.photoAt, undefined);
});

test('a data URL, PNG and WEBP are accepted; a second upload replaces the first', async () => {
  const { id, ownerKey } = await openSos();
  let r = await upload(id, ownerKey, `data:image/jpeg;base64,${JPEG.toString('base64')}`);
  assert.equal(r.status, 200, r.text);
  assert.ok((await fetchPhoto(id, officialAuth)).bytes.equals(JPEG));

  r = await upload(id, ownerKey, PNG.toString('base64'));
  assert.equal(r.status, 200, r.text);
  let p = await fetchPhoto(id, officialAuth);
  assert.equal(p.headers.get('content-type'), 'image/png');
  assert.ok(p.bytes.equals(PNG));

  r = await upload(id, ownerKey, WEBP.toString('base64'));
  assert.equal(r.status, 200, r.text);
  p = await fetchPhoto(id, officialAuth);
  assert.equal(p.headers.get('content-type'), 'image/webp');
  assert.ok(p.bytes.equals(WEBP));

  assert.equal((await h.dbGet('SELECT COUNT(*) AS c FROM citizen_sos_photos WHERE sos_id=?', [id])).c, 1);
});

test('viewing a photo needs an official or approved rescuer', async () => {
  const { id, ownerKey } = await openSos();
  assert.equal((await upload(id, ownerKey, JPEG.toString('base64'))).status, 200);
  assert.equal((await fetchPhoto(id)).status, 401);
  assert.equal((await fetchPhoto(id, bearer('not-a-jwt'))).status, 401);
  // The owner key does not open the dashboard view.
  assert.equal((await fetchPhoto(id, key(ownerKey))).status, 401);
});

test('non-images and invalid base64 are rejected with 400', async () => {
  const { id, ownerKey } = await openSos();
  const text = Buffer.from('this is not an image at all').toString('base64');
  for (const photo of [text, '', '!!!not base64!!!', 'data:image/jpeg;base64,', undefined, 12345]) {
    const r = await upload(id, ownerKey, photo);
    assert.equal(r.status, 400, `photo=${String(photo)} -> ${r.text}`);
    assert.equal(typeof r.body.message, 'string');
  }
  assert.equal(await h.dbGet('SELECT sos_id FROM citizen_sos_photos WHERE sos_id=?', [id]), undefined);
});

test('a photo over 3 MB is rejected with 413', async () => {
  const { id, ownerKey } = await openSos();
  const big = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(3 * 1024 * 1024, 0x11)]);
  const r = await upload(id, ownerKey, big.toString('base64'));
  assert.equal(r.status, 413, r.text);
  assert.deepEqual(r.body, { message: 'Photo is too large.' });
  assert.equal(await h.dbGet('SELECT sos_id FROM citizen_sos_photos WHERE sos_id=?', [id]), undefined);

  // Exactly 3 MB is still accepted.
  const max = big.subarray(0, 3 * 1024 * 1024);
  assert.equal((await upload(id, ownerKey, max.toString('base64'))).status, 200);
});

test('uploading to a resolved or cancelled SOS answers 409 with its status', async () => {
  const resolved = await openSos();
  assert.equal((await h.api('POST', `/api/sos/${resolved.id}/resolve`, {}, officialAuth)).status, 200);
  let r = await upload(resolved.id, resolved.ownerKey, JPEG.toString('base64'));
  assert.equal(r.status, 409, r.text);
  assert.equal(r.body.id, resolved.id);
  assert.equal(r.body.status, 'resolved');

  const cancelled = await openSos();
  assert.equal((await h.api('DELETE', `/api/sos/${cancelled.id}`, undefined, key(cancelled.ownerKey))).status, 200);
  r = await upload(cancelled.id, cancelled.ownerKey, JPEG.toString('base64'));
  assert.equal(r.status, 409, r.text);
  assert.equal(r.body.status, 'cancelled');

  assert.equal((await h.dbGet('SELECT COUNT(*) AS c FROM citizen_sos_photos WHERE sos_id IN (?, ?)',
    [resolved.id, cancelled.id])).c, 0);
});

test('an SOS without a photo lists hasPhoto false and its photo is 404', async () => {
  const { id } = await openSos();
  const item = await listItem(id);
  assert.equal(item.hasPhoto, false);
  assert.equal(item.photoAt, null);
  const p = await fetchPhoto(id, officialAuth);
  assert.equal(p.status, 404);
  assert.equal(typeof JSON.parse(p.bytes.toString()).message, 'string');
  assert.equal((await fetchPhoto('SOS-00000000', officialAuth)).status, 404);
});
