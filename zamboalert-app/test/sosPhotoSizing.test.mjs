import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SOS_PHOTO_SERVER_LIMIT_BYTES,
  SOS_PHOTO_STEPS,
  SOS_PHOTO_TARGET_BYTES,
  encodeUnderTarget,
  estimateDecodedBytes,
  fitsSosPhotoTarget,
  resizeFor,
} from '../src/services/sosPhotoSizing.ts';

test('estimates decoded bytes from base64 length', () => {
  assert.equal(estimateDecodedBytes(''), 0);
  assert.equal(estimateDecodedBytes('QUJD'), 3);
  assert.equal(estimateDecodedBytes(Buffer.alloc(3000).toString('base64')), 3000);
});

test('the target leaves headroom under the server limit', () => {
  assert.equal(SOS_PHOTO_SERVER_LIMIT_BYTES, 3 * 1024 * 1024);
  assert.ok(SOS_PHOTO_TARGET_BYTES < SOS_PHOTO_SERVER_LIMIT_BYTES);
  const atTarget = 'A'.repeat(Math.floor(SOS_PHOTO_TARGET_BYTES * 4 / 3));
  assert.equal(fitsSosPhotoTarget(atTarget), true);
  assert.equal(fitsSosPhotoTarget(atTarget + 'AAAA'), false);
});

test('steps start at 1600 px / 0.7 and only get smaller', () => {
  assert.deepEqual(SOS_PHOTO_STEPS[0], { maxSide: 1600, compress: 0.7 });
  for (let i = 1; i < SOS_PHOTO_STEPS.length; i += 1) {
    assert.ok(SOS_PHOTO_STEPS[i].maxSide < SOS_PHOTO_STEPS[i - 1].maxSide);
    assert.ok(SOS_PHOTO_STEPS[i].compress < SOS_PHOTO_STEPS[i - 1].compress);
  }
});

test('resizes by the longer side only and never upscales', () => {
  assert.deepEqual(resizeFor(8160, 6120, 1600), { width: 1600 });
  assert.deepEqual(resizeFor(6120, 8160, 1600), { height: 1600 });
  assert.deepEqual(resizeFor(4000, 4000, 1600), { width: 1600 });
  assert.equal(resizeFor(1600, 1200, 1600), null);
  assert.equal(resizeFor(800, 600, 1600), null);
  assert.equal(resizeFor(undefined, undefined, 1600), null);
  assert.equal(resizeFor(0, 0, 1600), null);
});

test('stops at the first step that fits', async () => {
  const tried = [];
  const result = await encodeUnderTarget(async (step) => {
    tried.push(step.maxSide);
    return { base64: step.maxSide === 1280 ? 'QUJD' : 'A'.repeat(100), step };
  }, SOS_PHOTO_STEPS, 10);
  assert.deepEqual(tried, [1600, 1280]);
  assert.equal(result.step.maxSide, 1280);
});

test('the first step is enough for a normal photo', async () => {
  const tried = [];
  await encodeUnderTarget(async (step) => {
    tried.push(step.maxSide);
    return { base64: 'QUJD' };
  });
  assert.deepEqual(tried, [1600]);
});

test('returns the last attempt when nothing fits', async () => {
  const tried = [];
  const result = await encodeUnderTarget(async (step) => {
    tried.push(step.maxSide);
    return { base64: 'A'.repeat(100), step };
  }, SOS_PHOTO_STEPS, 10);
  assert.deepEqual(tried, SOS_PHOTO_STEPS.map((s) => s.maxSide));
  assert.equal(result.step, SOS_PHOTO_STEPS[SOS_PHOTO_STEPS.length - 1]);
});

test('an encode failure propagates so the caller can drop the photo', async () => {
  await assert.rejects(encodeUnderTarget(async () => {
    throw new Error('decode failed');
  }));
});
