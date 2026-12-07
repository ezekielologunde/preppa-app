import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { NO_AREA, nearArea } from '../src/lib/area';

const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

test('no chosen area reads "near you", never the picker prompt', () => {
  assert.equal(nearArea(NO_AREA), 'near you');
  assert.equal(nearArea(''), 'near you');
  assert.equal(nearArea('   '), 'near you');
  assert.equal(nearArea(null), 'near you');
  assert.equal(nearArea(undefined), 'near you');
});

test('a chosen area is named', () => {
  assert.equal(nearArea('Huntsville, AL'), 'near Huntsville, AL');
});

test('the store default and the launch card share the NO_AREA sentinel', () => {
  const store = read('src/store/store.tsx');
  assert.ok(!store.includes("'Choose your area'"), 'store must use NO_AREA, not a second copy of the string');
  assert.ok(/useState\(NO_AREA\)/.test(store));
  const card = read('src/components/LaunchingSoon.tsx');
  assert.ok(card.includes('nearArea(area)'), 'LaunchingSoon must phrase the area through nearArea');
  assert.ok(!/opening near \{area\}/.test(card));
});
