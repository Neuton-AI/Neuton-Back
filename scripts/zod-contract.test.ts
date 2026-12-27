import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { dateTimeSchema } from '../src/lib/dateTimeSchema.js';
import { urlSchema } from '../src/lib/urlSchema.js';
import {
  existingPasswordSchema,
  newPasswordSchema,
} from '../src/modules/identity/password-policy.js';
import {
  recipePatchSchema,
  recipeSchema,
} from '../src/modules/recipes/contracts.js';

test('recipe creation applies defaults and recipe patches retain omitted fields', () => {
  const name = 'Bread';
  const created = recipeSchema.parse({
    name,
    ingredients: [
      {
        extractedName: 'Flour',
        rawMaterialName: 'Flour',
        quantity: '2',
        rawSrcUnit: 'cup',
      },
    ],
  });
  assert.equal(created.prepTimeMinutes, 0);
  assert.equal(created.yieldQuantity, 1);
  assert.equal(created.yieldUnit, 'portion');
  assert.deepEqual(created.allergens, []);
  assert.equal(created.ingredients[0]?.quantity, 2);
  assert.deepEqual(recipePatchSchema.parse({ name }), { name });
  assert.deepEqual(recipePatchSchema.parse({ prepTimeMinutes: '15' }), {
    prepTimeMinutes: 15,
  });
});

test('timestamps still accept minute precision and offsets without a colon', () => {
  const utc = '2026-11-20T10:00Z';
  const offset = '2026-11-20T10:00:00+0200';
  assert.equal(dateTimeSchema().parse(utc), utc);
  assert.equal(dateTimeSchema({ offset: true }).parse(offset), offset);
  assert.equal(dateTimeSchema().safeParse(offset).success, false);
  assert.equal(dateTimeSchema().safeParse('2026-02-29T10:00Z').success, false);
});

test('password limits count UTF-16 units', () => {
  const emoji = '\u{1f600}';
  assert.equal(newPasswordSchema.safeParse(emoji.repeat(5)).success, true);
  assert.equal(newPasswordSchema.safeParse(emoji.repeat(4)).success, false);
  assert.equal(
    existingPasswordSchema.safeParse(emoji.repeat(64)).success,
    true,
  );
  assert.equal(
    existingPasswordSchema.safeParse(`${emoji.repeat(64)}a`).success,
    false,
  );
});

test('URL validation preserves the supplied URL text', () => {
  const url = ' https://example.test/path ';
  assert.equal(urlSchema.parse(url), url);
  assert.equal(urlSchema.safeParse('not a URL').success, false);
});
