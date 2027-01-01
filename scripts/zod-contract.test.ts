import './support/testEnv.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import {
  parseRequest,
  RequestValidationError,
} from '../src/http/parse-request.js';
import { dateTimeSchema } from '../src/lib/dateTimeSchema.js';
import { inventoryAdjustmentSchema } from '../src/lib/inventoryAdjustments.js';
import { httpsUrlSchema, urlSchema } from '../src/lib/urlSchema.js';
import {
  existingPasswordSchema,
  newPasswordSchema,
} from '../src/modules/identity/password-policy.js';
import { verifySchema } from '../src/modules/receipts/contracts.js';
import {
  recipePatchSchema,
  recipeSchema,
} from '../src/modules/recipes/contracts.js';
import { updateProfileSchema } from '../src/modules/shops/contracts.js';

test('recipe creation applies defaults and recipe patches retain omitted fields', () => {
  const name = 'Bread';
  const created = recipeSchema.parse({
    name,
    ingredients: [
      {
        extractedName: 'Flour',
        rawMaterialName: 'Flour',
        quantity: 2,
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

test('URL validation preserves the supplied URL text and httpsUrlSchema requires HTTPS without credentials', () => {
  const url = ' https://example.test/path ';
  assert.equal(urlSchema.parse(url), url);
  assert.equal(urlSchema.safeParse('http://localhost:3000').success, true);
  assert.equal(urlSchema.safeParse('not a URL').success, false);

  assert.equal(
    httpsUrlSchema.safeParse('https://customer-portal.paddle.com/?token=1')
      .success,
    true,
  );
  for (const invalid of [
    'http://example.test',
    'javascript:alert(1)',
    'https://user:pass@example.test',
    'not a URL',
  ]) {
    assert.equal(httpsUrlSchema.safeParse(invalid).success, false, invalid);
  }

  const parsedRecipe = recipeSchema.parse({
    name: 'Cake',
    imageUrl: 'https://evil.example/x.png',
    ingredients: [
      {
        extractedName: 'Flour',
        rawMaterialName: 'flour',
        quantity: 1,
        rawSrcUnit: 'kg',
      },
    ],
  });
  assert.equal('imageUrl' in parsedRecipe, false);
  const parsedPatch = recipePatchSchema.parse({
    name: 'Cake',
    imageUrl: 'https://evil.example/x.png',
  });
  assert.equal('imageUrl' in parsedPatch, false);
  const parsedProfile = updateProfileSchema.parse({
    fullName: 'Ari',
    avatarUrl: 'https://evil.example/a.png',
  });
  assert.equal('avatarUrl' in parsedProfile, false);
});

test('parseRequest rejects null bytes in top-level, nested objects, and arrays without leaking input', () => {
  const querySchema = z.object({
    search: z.string().optional(),
    nested: z
      .object({
        items: z.array(z.string()),
      })
      .optional(),
  });

  for (const payload of [
    { search: 'milk\u0000' },
    { nested: { items: ['ok', 'bad\u0000value'] } },
  ]) {
    assert.throws(
      () => parseRequest(querySchema, payload),
      (error: unknown) => {
        assert.ok(error instanceof RequestValidationError);
        assert.ok(error.details.length > 0);
        for (const detail of error.details) {
          assert.equal('input' in detail, false);
        }
        for (const issue of error.issues) {
          assert.equal('input' in issue, false);
        }
        return true;
      },
    );
  }

  assert.throws(
    () => parseRequest(z.string(), 'raw\u0000secret'),
    (error: unknown) => {
      assert.ok(error instanceof RequestValidationError);
      assert.equal(JSON.stringify(error.details).includes('raw'), false);
      return true;
    },
  );
});

test('JSON body numeric fields enforce strict numbers and PostgreSQL numeric(p,s) bounds', () => {
  const validId = '11111111-1111-4111-8111-111111111111';
  for (const bad of [
    '',
    null,
    true,
    false,
    '2',
    0,
    1_000_000_000,
    -1_000_000_000,
  ]) {
    assert.equal(
      inventoryAdjustmentSchema.safeParse({
        adjustments: [{ inventoryItemId: validId, deltaQuantity: bad }],
      }).success,
      false,
      `deltaQuantity=${JSON.stringify(bad)}`,
    );
  }
  assert.equal(
    inventoryAdjustmentSchema.safeParse({
      adjustments: [
        { inventoryItemId: validId, deltaQuantity: 999_999_999.999 },
      ],
    }).success,
    true,
  );

  for (const bad of ['', null, true, false, '1']) {
    assert.equal(
      verifySchema.safeParse({
        items: [{ id: validId, accepted: true, quantity: bad }],
      }).success,
      false,
    );
    assert.equal(
      verifySchema.safeParse({
        items: [{ id: validId, accepted: true, unitPrice: bad }],
      }).success,
      false,
    );
    assert.equal(
      verifySchema.safeParse({
        items: [{ id: validId, accepted: true, totalPrice: bad }],
      }).success,
      false,
    );
    assert.equal(
      recipeSchema.safeParse({
        name: 'Strict Recipe',
        ingredients: [
          {
            extractedName: 'Flour',
            rawMaterialName: 'flour',
            quantity: bad,
            rawSrcUnit: 'kg',
          },
        ],
      }).success,
      false,
    );
  }

  assert.equal(
    verifySchema.safeParse({
      items: [
        {
          id: validId,
          accepted: true,
          quantity: 999_999_999.999,
          unitPrice: 99_999_999.9999,
          totalPrice: 9_999_999_999.99,
        },
      ],
    }).success,
    true,
  );
  assert.equal(
    verifySchema.safeParse({
      items: [{ id: validId, accepted: true, quantity: 1_000_000_000 }],
    }).success,
    false,
  );
  assert.equal(
    verifySchema.safeParse({
      items: [{ id: validId, accepted: true, unitPrice: 100_000_000 }],
    }).success,
    false,
  );
  assert.equal(
    verifySchema.safeParse({
      items: [{ id: validId, accepted: true, totalPrice: 10_000_000_000 }],
    }).success,
    false,
  );
  assert.equal(
    recipeSchema.safeParse({
      name: 'Overflow Recipe',
      ingredients: [
        {
          extractedName: 'Flour',
          rawMaterialName: 'flour',
          quantity: 1_000_000_000,
          rawSrcUnit: 'kg',
        },
      ],
    }).success,
    false,
  );
});
