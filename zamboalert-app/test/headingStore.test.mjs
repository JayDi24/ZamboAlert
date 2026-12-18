import test from 'node:test';
import assert from 'node:assert/strict';

import { createHeadingStore } from '../src/rescuer/services/headingStore.ts';

test('heading store: tells listeners about changes only, until they stop listening', () => {
  const store = createHeadingStore();
  const seen = [];
  const stop = store.subscribe((s) => seen.push({ ...s }));
  store.setHeading(90);
  store.setHeading(90);
  store.setNeedsCalibration(true);
  store.setHeading(91.5);
  assert.deepEqual(seen, [
    { heading: 90, needsCalibration: false },
    { heading: 90, needsCalibration: true },
    { heading: 91.5, needsCalibration: true },
  ]);
  store.reset();
  assert.deepEqual(store.get(), { heading: null, needsCalibration: false });
  stop();
  store.setHeading(10);
  assert.equal(seen.length, 4);
});
