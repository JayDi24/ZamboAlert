import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMON_NEED_CHIPS,
  DISASTER_NEED_CHIPS,
  SOS_DESCRIPTION_MAX,
  SOS_NEEDS,
  chipsToNeeds,
  needChipsFor,
  needMask,
  needsLevel,
  needsToIds,
  needsToLabels,
  sanitizeDescription,
  sanitizeNeeds,
} from '../src/services/sosNeeds.ts';

test('the need table: one need per bit, with its level and label', () => {
  assert.deepEqual(
    SOS_NEEDS.map((n) => [n.bit, n.id, n.level, n.label]),
    [
      [0, 'injured_bleeding', 'critical', 'Bleeding / injured'],
      [1, 'trapped', 'critical', 'Trapped / buried'],
      [2, 'cant_move', 'high', "Can't move"],
      [3, 'medicine', 'high', 'Medicine / medical help'],
      [4, 'evacuation', 'normal', 'Needs evacuation'],
      [5, 'food_water', 'normal', 'Food / water'],
      [6, 'danger_rising', 'high', 'Danger getting worse'],
      [7, 'other', 'normal', 'Other'],
    ],
  );
  for (const n of SOS_NEEDS) assert.equal(n.mask, 1 << n.bit);
  assert.equal(needMask('trapped'), 0b10);
  assert.equal(needMask('other'), 0x80);
});

test('the mask is an integer 0-255, else 0', () => {
  for (const ok of [0, 1, 37, 255]) assert.equal(sanitizeNeeds(ok), ok);
  for (const bad of [-1, 256, 1.5, NaN, Infinity, '5', null, undefined, true, [], {}]) {
    assert.equal(sanitizeNeeds(bad), 0, String(bad));
  }
});

test('labels and ids in bit order; none for 0 or an invalid mask', () => {
  assert.deepEqual(needsToLabels(0b01000101), ['Bleeding / injured', "Can't move", 'Danger getting worse']);
  assert.deepEqual(needsToIds(0b10010000), ['evacuation', 'other']);
  assert.deepEqual(needsToLabels(0), []);
  assert.deepEqual(needsToLabels(999), []);
  assert.equal(needsToLabels(255).length, 8);
});

test('the level is the highest one present, null for no needs', () => {
  assert.equal(needsLevel(0), null);
  assert.equal(needsLevel(-3), null);
  assert.equal(needsLevel(needMask('food_water')), 'normal');
  assert.equal(needsLevel(needMask('food_water') | needMask('medicine')), 'high');
  assert.equal(needsLevel(needMask('evacuation') | needMask('danger_rising')), 'high');
  assert.equal(needsLevel(needMask('other') | needMask('trapped')), 'critical');
  assert.equal(needsLevel(255), 'critical');
});

test('the description is one line of plain text, at most 140 characters', () => {
  assert.equal(sanitizeDescription('  Two kids,\n\tone   elderly\r\n '), 'Two kids, one elderly');
  assert.equal(sanitizeDescription('a\u0000b\u007fc\u0085d\u2028e'), 'a b c d e');
  assert.equal(sanitizeDescription(''), '');
  assert.equal(sanitizeDescription('   \n '), '');
  for (const bad of [null, undefined, 12, {}, ['x']]) assert.equal(sanitizeDescription(bad), '');
  const long = 'x'.repeat(200);
  assert.equal(sanitizeDescription(long).length, SOS_DESCRIPTION_MAX);
  // Cut at 140 whole characters: an emoji is never split; no trailing space.
  const emoji = `${'a'.repeat(139)}\u{1F30A}tail`;
  assert.equal(sanitizeDescription(emoji), `${'a'.repeat(139)}\u{1F30A}`);
  assert.equal(sanitizeDescription(`${'b'.repeat(139)} more`), 'b'.repeat(139));
  // Markup is kept as text (shown escaped), not interpreted.
  assert.equal(sanitizeDescription('<b>help</b>'), '<b>help</b>');
});

test('chips per disaster: the common ones, then the disaster extras', () => {
  const ids = (chips) => chips.map((c) => c.id);
  const common = ['bleeding_injured', 'cant_move', 'children_elderly', 'medicine', 'food_water', 'other'];
  assert.deepEqual(ids(COMMON_NEED_CHIPS), common);
  assert.deepEqual(ids(needChipsFor('flood')), [...common, 'rooftop_high_ground', 'boat', 'water_rising_fast']);
  assert.deepEqual(ids(needChipsFor('EARTHQUAKE')), [...common, 'trapped_under_debris', 'building_damaged', 'gas_smell_fire']);
  assert.deepEqual(ids(needChipsFor('landslide')), [...common, 'buried_trapped', 'road_blocked', 'more_slides_coming']);
  assert.deepEqual(ids(needChipsFor('tsunami')), common);
  assert.deepEqual(ids(needChipsFor(null)), common);
  // Chip ids are unique across every chip.
  const all = [...COMMON_NEED_CHIPS, ...Object.values(DISASTER_NEED_CHIPS).flat()];
  assert.equal(new Set(ids(all)).size, all.length);
});

test('each chip sets its need bit; shared bits OR together', () => {
  const bits = (type) => Object.fromEntries(needChipsFor(type).map((c) => [c.label, c.mask]));
  assert.deepEqual(bits('flood'), {
    'Bleeding / injured': 1,
    "Can't move": 4,
    'Children / elderly': 4,
    Medicine: 8,
    'Food / water': 32,
    Other: 128,
    'Rooftop / high ground': 16,
    Boat: 16,
    'Water rising fast': 64,
  });
  assert.equal(bits('earthquake')['Trapped under debris'], 2);
  assert.equal(bits('earthquake')['Building damaged'], 16);
  assert.equal(bits('earthquake')['Gas smell / fire'], 64);
  assert.equal(bits('landslide')['Buried / trapped'], 2);
  assert.equal(bits('landslide')['Road blocked'], 16);
  assert.equal(bits('landslide')['More slides coming'], 64);

  assert.equal(chipsToNeeds(['cant_move', 'children_elderly']), 4);
  assert.equal(chipsToNeeds(['bleeding_injured', 'boat', 'water_rising_fast'], 'flood'), 1 | 16 | 64);
  // A chip of another disaster, or an unknown id, adds nothing.
  assert.equal(chipsToNeeds(['boat', 'nope'], 'earthquake'), 0);
  assert.equal(chipsToNeeds([]), 0);
  assert.equal(needsLevel(chipsToNeeds(['trapped_under_debris'], 'earthquake')), 'critical');
});
