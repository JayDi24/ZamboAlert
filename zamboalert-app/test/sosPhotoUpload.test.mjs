import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyPhotoUploadStatus,
  putSosPhoto,
  stripDataUrlPrefix,
} from '../src/services/sosPhotoUpload.ts';

const PHOTO = { uri: 'file:///photo.jpg', base64: 'QUJD', mimeType: 'image/jpeg' };

test('classifies server answers the way the backend contract defines them', () => {
  assert.equal(classifyPhotoUploadStatus(200), 'sent');
  for (const status of [400, 409, 413]) assert.equal(classifyPhotoUploadStatus(status), 'rejected');
  for (const status of [403, 404]) assert.equal(classifyPhotoUploadStatus(status), 'gone');
  for (const status of [500, 502, 503, 429]) assert.equal(classifyPhotoUploadStatus(status), 'retry');
});

test('strips a data URL prefix and leaves plain base64 alone', () => {
  assert.equal(stripDataUrlPrefix('data:image/jpeg;base64,QUJD'), 'QUJD');
  assert.equal(stripDataUrlPrefix('QUJD'), 'QUJD');
});

test('PUTs the photo as JSON with the owner key', async () => {
  let call;
  const outcome = await putSosPhoto(async (url, init) => {
    call = { url, init };
    return { status: 200 };
  }, 'https://api.example', 'sos 1', 'key-123', { ...PHOTO, base64: 'data:image/jpeg;base64,QUJD' });

  assert.equal(outcome, 'sent');
  assert.equal(call.url, 'https://api.example/api/sos/sos%201/photo');
  assert.equal(call.init.method, 'PUT');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  assert.equal(call.init.headers['X-SOS-Key'], 'key-123');
  assert.deepEqual(JSON.parse(call.init.body), { photo: 'QUJD', mimeType: 'image/jpeg' });
});

test('falls back to image/jpeg when the picker gave no MIME type', async () => {
  let body;
  await putSosPhoto(async (_url, init) => {
    body = JSON.parse(init.body);
    return { status: 200 };
  }, 'https://api.example', 'id', 'key', { ...PHOTO, mimeType: '' });
  assert.equal(body.mimeType, 'image/jpeg');
});

test('a network error means retry later', async () => {
  const outcome = await putSosPhoto(async () => {
    throw new TypeError('Network request failed');
  }, 'https://api.example', 'id', 'key', PHOTO);
  assert.equal(outcome, 'retry');
});

test('a photo with no image data is rejected without calling the server', async () => {
  let called = false;
  const outcome = await putSosPhoto(async () => {
    called = true;
    return { status: 200 };
  }, 'https://api.example', 'id', 'key', { ...PHOTO, base64: '' });
  assert.equal(outcome, 'rejected');
  assert.equal(called, false);
});

test('a request that never answers times out and is retried later', async () => {
  const outcome = await putSosPhoto((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }), 'https://api.example', 'id', 'key', PHOTO, 10);
  assert.equal(outcome, 'retry');
});
