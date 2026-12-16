import test from 'node:test';
import assert from 'node:assert/strict';

import { needMask, needsToLabelsByUrgency } from '../src/services/sosNeeds.ts';

test('needsToLabelsByUrgency: critical first, then high, then normal', () => {
  const mask =
    needMask('evacuation') | needMask('danger_rising') | needMask('trapped') | needMask('food_water');
  assert.deepEqual(needsToLabelsByUrgency(mask), [
    'Trapped / buried',
    'Danger getting worse',
    'Needs evacuation',
    'Food / water',
  ]);
});

test('needsToLabelsByUrgency: bit order inside a level, nothing for an invalid mask', () => {
  assert.deepEqual(needsToLabelsByUrgency(needMask('medicine') | needMask('cant_move')), [
    "Can't move",
    'Medicine / medical help',
  ]);
  assert.deepEqual(needsToLabelsByUrgency(0), []);
  assert.deepEqual(needsToLabelsByUrgency('x'), []);
});

test('needsToLabelsByUrgency: a card showing two labels keeps the most urgent ones', () => {
  const mask = needMask('evacuation') | needMask('food_water') | needMask('danger_rising');
  assert.deepEqual(needsToLabelsByUrgency(mask).slice(0, 2), ['Danger getting worse', 'Needs evacuation']);
});
