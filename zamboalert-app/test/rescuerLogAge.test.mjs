import test from 'node:test';
import assert from 'node:assert/strict';

import { logAge } from '../src/rescuer/services/rescuerLogs.ts';

const NOW = Date.parse('2026-12-14T00:10:00Z');

test('a log carries how long ago it was made', () => {
  assert.deepEqual(logAge('2026-12-14T00:00:00Z', NOW), { age_ms: 600_000 });
});

test('a log time after now (clock changed) counts as just made', () => {
  assert.deepEqual(logAge('2026-12-14T00:20:00Z', NOW), { age_ms: 0 });
});

test('an unreadable log time sends no age', () => {
  assert.deepEqual(logAge(undefined, NOW), {});
  assert.deepEqual(logAge('soon', NOW), {});
});
