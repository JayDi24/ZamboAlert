import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LOCATION_KEEPALIVE_MS,
  LOCATION_MAX_UPLOAD_AGE_MS,
  locationUploadBody,
  locationUploadDecision,
  normalizeTargetSosId,
  uploadFixFrom,
} from '../src/rescuer/services/rescuerLocation.ts';

const NOW = 1_700_000_000_000;

test('the phone cached position (no receivedAt) is never uploaded', () => {
  assert.equal(uploadFixFrom(null), null);
  assert.equal(uploadFixFrom({ lat: 6.9, lng: 122.07, accuracy: 20 }), null);
  assert.equal(uploadFixFrom({ lat: 6.9, lng: 122.07, accuracy: 20, receivedAt: null }), null);
  assert.deepEqual(
    uploadFixFrom({ lat: 6.9, lng: 122.07, accuracy: 20, receivedAt: NOW }),
    { lat: 6.9, lng: 122.07, accuracy: 20, receivedAt: NOW },
  );
});

test('the first fix is sent at once', () => {
  assert.equal(locationUploadDecision({ receivedAt: NOW - 1000 }, null, NOW), 'send');
});

test('nothing to send: skip', () => {
  assert.equal(locationUploadDecision(null, null, NOW), 'skip');
});

test('a newer fix is sent at once, even right after the last send', () => {
  const lastSent = { receivedAt: NOW - 3000, at: NOW - 1000 };
  assert.equal(locationUploadDecision({ receivedAt: NOW - 500 }, lastSent, NOW), 'send');
});

test('the same fix is sent again only after 15 s (keeps the rescuer online)', () => {
  const lastSent = { receivedAt: NOW - 20_000, at: NOW - 3000 };
  assert.equal(locationUploadDecision({ receivedAt: NOW - 20_000 }, lastSent, NOW), 'skip');
  const due = { receivedAt: NOW - 20_000, at: NOW - LOCATION_KEEPALIVE_MS };
  assert.equal(locationUploadDecision({ receivedAt: NOW - 20_000 }, due, NOW), 'send');
});

test('a fix older than 9 min is not sent, not even as a keep-alive', () => {
  const old = { receivedAt: NOW - LOCATION_MAX_UPLOAD_AGE_MS - 1 };
  assert.equal(locationUploadDecision(old, null, NOW), 'skip');
  assert.equal(locationUploadDecision(old, { receivedAt: old.receivedAt, at: NOW - 60_000 }, NOW), 'skip');
  const edge = { receivedAt: NOW - LOCATION_MAX_UPLOAD_AGE_MS };
  assert.equal(locationUploadDecision(edge, null, NOW), 'send');
});

test('a fix the server refused is not sent again; a newer one is', () => {
  const refused = NOW - 5000;
  assert.equal(locationUploadDecision({ receivedAt: refused }, null, NOW, refused), 'skip');
  assert.equal(locationUploadDecision({ receivedAt: refused + 3000 }, null, NOW, refused), 'send');
});

test('upload body carries accuracy, heading, speed and the fix age at send time', () => {
  const fix = { lat: 6.9, lng: 122.07, accuracy: 8.5, heading: 270, speed: 1.4, receivedAt: NOW - 2000 };
  assert.deepEqual(
    locationUploadBody(fix, NOW),
    { lat: 6.9, lng: 122.07, accuracy: 8.5, heading: 270, speed: 1.4, ageMs: 2000, targetSosId: null },
  );
  assert.equal(locationUploadBody(fix, NOW + 15_000).ageMs, 17_000, 'a resend carries the larger age');
  assert.equal('receivedAt' in locationUploadBody(fix, NOW), false, 'the phone clock time is not sent');
});

test('upload age is clamped to 0..600000 ms', () => {
  const fix = { lat: 6.9, lng: 122.07, accuracy: 10, receivedAt: NOW };
  assert.equal(locationUploadBody(fix, NOW - 5000).ageMs, 0);
  assert.equal(locationUploadBody(fix, NOW + 700_000).ageMs, 600_000);
});

test('upload body nulls values the server would refuse', () => {
  const body = locationUploadBody({ lat: 6.9, lng: 122.07, accuracy: 20_000, heading: -1, speed: -1, receivedAt: NOW }, NOW);
  assert.equal(body.accuracy, null);
  assert.equal(body.heading, null);
  assert.equal(body.speed, null);
  assert.equal(locationUploadBody({ lat: 0, lng: 0, accuracy: null, speed: 250, receivedAt: NOW }, NOW).speed, null);
  assert.equal(locationUploadBody({ lat: 0, lng: 0, accuracy: null, receivedAt: NOW }, NOW).heading, null);
  assert.equal(locationUploadBody({ lat: 0, lng: 0, accuracy: null, heading: 360, receivedAt: NOW }, NOW).heading, 0);
});

test('upload body carries the SOS the rescuer heads to, trimmed; none or invalid is null', () => {
  const fix = { lat: 6.9, lng: 122.07, accuracy: 10, receivedAt: NOW };
  assert.equal(locationUploadBody(fix, NOW, 'sos-123').targetSosId, 'sos-123');
  assert.equal(locationUploadBody(fix, NOW, '  sos-9 ').targetSosId, 'sos-9');
  assert.equal(locationUploadBody(fix, NOW).targetSosId, null);
  assert.equal(locationUploadBody(fix, NOW, null).targetSosId, null);
  assert.equal(locationUploadBody(fix, NOW, '   ').targetSosId, null);
  assert.equal(locationUploadBody(fix, NOW, 'x'.repeat(65)).targetSosId, null, 'the server refuses over 64 chars');
  assert.equal(normalizeTargetSosId('x'.repeat(64)), 'x'.repeat(64));
  assert.equal(normalizeTargetSosId(42), null);
  assert.equal(normalizeTargetSosId(undefined), null);
});

test('a changed target is sent on the next tick; the same target waits for the keep-alive', () => {
  const fix = { receivedAt: NOW - 20_000 };
  const sentNone = { receivedAt: fix.receivedAt, at: NOW - 3000, targetSosId: null };
  assert.equal(locationUploadDecision(fix, sentNone, NOW, null, null), 'skip');
  assert.equal(locationUploadDecision(fix, sentNone, NOW, null, 'sos-1'), 'send', 'picked an SOS');
  const sentOne = { ...sentNone, targetSosId: 'sos-1' };
  assert.equal(locationUploadDecision(fix, sentOne, NOW, null, 'sos-1'), 'skip');
  assert.equal(locationUploadDecision(fix, sentOne, NOW, null, ' sos-1 '), 'skip', 'compared after trimming');
  assert.equal(locationUploadDecision(fix, sentOne, NOW, null, 'sos-2'), 'send', 'switched SOS');
  assert.equal(locationUploadDecision(fix, sentOne, NOW, null, null), 'send', 'route closed');
  // A last send without the field (older state) counts as no target.
  assert.equal(locationUploadDecision(fix, { receivedAt: fix.receivedAt, at: NOW - 3000 }, NOW), 'skip');
  // A target change still never sends a stale or refused fix.
  const old = { receivedAt: NOW - LOCATION_MAX_UPLOAD_AGE_MS - 1 };
  assert.equal(locationUploadDecision(old, { ...sentNone, receivedAt: old.receivedAt }, NOW, null, 'sos-1'), 'skip');
  assert.equal(locationUploadDecision(fix, sentNone, NOW, fix.receivedAt, 'sos-1'), 'skip');
});
