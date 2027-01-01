import { z } from 'zod';
import { asyncTestResult } from './support/asyncTestResult.js';
import './support/testEnv.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { VOLUME_UNIT_ML } from '../src/lib/supermarket/conversion.js';

process.env.GEMINI_MODELS = 'gemini-primary-test,gemini-fallback-test';
const {
  asNumber,
  EXTRACT_RECIPE_PROMPT,
  extractRecipe,
  parseReceiptExtraction,
  parseRecipeExtraction,
  RECIPE_SCHEMA,
} = await import('../src/lib/gemini.js');
const { verifySchema } = await import('../src/modules/receipts/contracts.js');
const { recipeSchema } = await import('../src/modules/recipes/contracts.js');

// Regression cover for N-101: the vision model frequently answers numerics as
// strings despite `responseSchema`, and the old `typeof === 'number'` check
// nulled every one of them — which the UI then rendered as $0.00 per line.
test('asNumber: real numbers pass through untouched', () => {
  assert.equal(asNumber(3.5), 3.5);
  assert.equal(asNumber(0), 0);
  assert.equal(asNumber(-12.9), -12.9);
});

test('asNumber: non-finite numbers are null, never stored', () => {
  assert.equal(asNumber(NaN), null);
  assert.equal(asNumber(Infinity), null);
});

test('asNumber: plain numeric strings coerce', () => {
  assert.equal(asNumber('3.00'), 3);
  assert.equal(asNumber(' 1.50 '), 1.5);
  assert.equal(asNumber('-12.9'), -12.9);
});

test('asNumber: currency symbols and grouping commas are stripped', () => {
  assert.equal(asNumber('₪12.90'), 12.9);
  assert.equal(asNumber('$1,290.50'), 1290.5);
  assert.equal(asNumber('ILS 7'), 7);
});

test('asNumber: the unknowable stays null', () => {
  assert.equal(asNumber(null), null);
  assert.equal(asNumber(undefined), null);
  assert.equal(asNumber(''), null);
  assert.equal(asNumber('—'), null);
  assert.equal(asNumber('n/a'), null);
  assert.equal(asNumber({}), null);
  assert.equal(asNumber(true), null);
});

test('asNumber: fractions and decimal commas normalize without guessing ambiguous quantities', () => {
  assert.equal(asNumber('1/2'), 0.5);
  assert.equal(asNumber('1½'), 1.5);
  assert.equal(asNumber('12,90'), 12.9);
  assert.equal(asNumber('1.290,50 €'), 1290.5);
  assert.equal(asNumber('1,234'), null);
  assert.equal(asNumber('1.2.3'), null);
  assert.equal(asNumber('1/0'), null);
});

test('EXTRACT_RECIPE_PROMPT embeds shared volume conversion ratios', () => {
  assert.match(
    EXTRACT_RECIPE_PROMPT,
    new RegExp(`1 cup\\s*=\\s*${VOLUME_UNIT_ML.cup}\\s*ml`),
  );
  assert.match(
    EXTRACT_RECIPE_PROMPT,
    new RegExp(`1 tbsp\\s*=\\s*${VOLUME_UNIT_ML.tbsp}\\s*ml`),
  );
  assert.match(
    EXTRACT_RECIPE_PROMPT,
    new RegExp(`1 tsp\\s*=\\s*${VOLUME_UNIT_ML.tsp}\\s*ml`),
  );
});

test('RECIPE_SCHEMA requires at least one non-null numeric equivalent for each ingredient', () => {
  const schema = z
    .object({
      properties: z.object({
        ingredients: z.object({
          items: z.object({
            properties: z.record(z.string(), z.unknown()),
            required: z.array(z.string()),
          }),
        }),
      }),
    })
    .parse(JSON.parse(RECIPE_SCHEMA));
  const ingredientItems = schema.properties.ingredients.items;

  assert.deepEqual(ingredientItems.required, [
    'extractedName',
    'rawMaterialName',
    'quantity',
    'rawSrcUnit',
    'estimatedEquivalents',
  ]);
  assert.ok(ingredientItems.properties.canonicalIngredient);
  assert.ok(ingredientItems.properties.preparation);
  assert.ok(ingredientItems.properties.pieceDescriptor);
  assert.ok(ingredientItems.properties.estimateAssumedIngredient);
  assert.ok(ingredientItems.properties.estimateAssumedPreparation);
  const equivalents = z
    .object({
      type: z.string(),
      nullable: z.boolean().optional(),
      minProperties: z.string(),
      properties: z.record(
        z.string(),
        z.object({
          type: z.string(),
          nullable: z.boolean().optional(),
        }),
      ),
    })
    .parse(ingredientItems.properties.estimatedEquivalents);
  assert.equal(equivalents.type, 'object');
  assert.notEqual(equivalents.nullable, true);
  assert.equal(equivalents.minProperties, '1');
  assert.deepEqual(Object.keys(equivalents.properties), ['g', 'ml', 'each']);
  for (const equivalent of Object.values(equivalents.properties)) {
    assert.equal(equivalent.type, 'number');
    assert.notEqual(equivalent.nullable, true);
  }
});

test('parseRecipeExtraction sanitizes optional conversion fields and preserves local names', () => {
  const parsed = parseRecipeExtraction({
    name: 'עוגה',
    ingredients: [
      {
        extractedName: '2 כוסות קמח רב תכליתי מנופה',
        rawMaterialName: 'קמח רב תכליתי',
        quantity: '2',
        rawSrcUnit: 'כוסות',
        canonicalIngredient: ' <b>all_purpose_flour</b> ',
        preparation: ' <i>sifted</i> ',
        pieceDescriptor: '  medium  ',
        estimateAssumedIngredient: '<span>all_purpose_flour</span>',
        estimateAssumedPreparation: 'sifted',
        estimatedEquivalents: {
          g: '240',
          ml: 473.176,
          each: null,
          kg: 0.24,
        },
      },
    ],
  });

  assert.deepEqual(parsed.ingredients[0], {
    extractedName: '2 כוסות קמח רב תכליתי מנופה',
    rawMaterialName: 'קמח רב תכליתי',
    quantity: 2,
    rawSrcUnit: 'כוסות',
    baseUnit: null,
    baseUnitAmount: null,
    canonicalIngredient: 'all_purpose_flour',
    preparation: 'sifted',
    pieceDescriptor: 'medium',
    estimateAssumedIngredient: 'all_purpose_flour',
    estimateAssumedPreparation: 'sifted',
    estimatedEquivalents: { g: 240, ml: 473.176 },
  });
});

test('parseRecipeExtraction omits missing or malformed optional conversion fields cleanly', () => {
  const parsed = parseRecipeExtraction({
    name: 'Bread',
    ingredients: [
      {
        extractedName: '2 cups flour',
        rawMaterialName: 'flour',
        quantity: 2,
        rawSrcUnit: 'cups',
        canonicalIngredient: '   ',
        preparation: 42,
        pieceDescriptor: null,
        estimateAssumedIngredient: '<b></b>',
        estimateAssumedPreparation: '',
        estimatedEquivalents: { g: 0, ml: -10, each: 'n/a' },
      },
      {
        extractedName: '1 egg',
        rawMaterialName: 'egg',
        quantity: 1,
        rawSrcUnit: 'each',
        estimatedEquivalents: '50g',
      },
      {
        extractedName: '1 onion',
        rawMaterialName: 'onion',
        quantity: 1,
        rawSrcUnit: 'each',
        estimatedEquivalents: [110],
      },
    ],
  });

  assert.deepEqual(parsed.ingredients[0], {
    extractedName: '2 cups flour',
    rawMaterialName: 'flour',
    quantity: 2,
    rawSrcUnit: 'cups',
    baseUnit: null,
    baseUnitAmount: null,
  });
  assert.deepEqual(parsed.ingredients[1], {
    extractedName: '1 egg',
    rawMaterialName: 'egg',
    quantity: 1,
    rawSrcUnit: 'each',
    baseUnit: null,
    baseUnitAmount: null,
  });
  assert.deepEqual(parsed.ingredients[2], {
    extractedName: '1 onion',
    rawMaterialName: 'onion',
    quantity: 1,
    rawSrcUnit: 'each',
    baseUnit: null,
    baseUnitAmount: null,
  });
});

function mockGeminiResponses(t: TestContext, payloads: unknown[]) {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () =>
    asyncTestResult(() => {
      assert.ok(calls < payloads.length, 'unexpected model attempt');
      const text = JSON.stringify(payloads[calls++]);
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
        { headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return () => calls;
}

test('extractRecipe surfaces the winning modelVersion on primary success', async (t) => {
  const calls = mockGeminiResponses(t, [
    {
      name: 'Bread',
      ingredients: [
        {
          extractedName: '2 cups flour',
          rawMaterialName: 'flour',
          quantity: 2,
          rawSrcUnit: 'cups',
          canonicalIngredient: 'all_purpose_flour',
          preparation: 'standard',
          estimatedEquivalents: { g: 240 },
        },
      ],
    },
  ]);

  const recipe = await extractRecipe({
    mimeType: 'image/png',
    data: 'dGVzdA==',
  });

  assert.equal(calls(), 1);
  assert.ok(recipe);
  assert.equal(recipe.modelVersion, 'gemini-primary-test');
  assert.equal(
    recipe.ingredients.at(0)?.canonicalIngredient,
    'all_purpose_flour',
  );
  assert.deepEqual(recipe.ingredients.at(0)?.estimatedEquivalents, { g: 240 });
});

test('extractRecipe surfaces the fallback winning modelVersion after a primary failure', async (t) => {
  const calls = mockGeminiResponses(t, [
    { ingredients: 'not-an-array' },
    {
      name: 'Fallback Bread',
      ingredients: [
        {
          extractedName: '1 onion',
          rawMaterialName: 'onion',
          quantity: 1,
          rawSrcUnit: 'each',
          canonicalIngredient: 'yellow_onion',
          preparation: 'standard',
          estimatedEquivalents: { g: 110, each: 1 },
        },
      ],
    },
  ]);

  const recipe = await extractRecipe({
    mimeType: 'image/png',
    data: 'dGVzdA==',
  });

  assert.equal(calls(), 2);
  assert.ok(recipe);
  assert.equal(recipe.modelVersion, 'gemini-fallback-test');
  assert.equal(recipe.name, 'Fallback Bread');
  assert.deepEqual(recipe.ingredients.at(0)?.estimatedEquivalents, {
    g: 110,
    each: 1,
  });
});

const oilIngredient = {
  extractedName: '90 g olive oil',
  rawMaterialName: 'olive oil',
  quantity: 90,
  rawSrcUnit: 'g',
};

for (const invalid of [
  undefined,
  null,
  {},
  { g: null, ml: null, each: null },
  { ml: 0 },
]) {
  test(`extractRecipe falls back when an ingredient lacks a usable estimate (${JSON.stringify(invalid)})`, async (t) => {
    const calls = mockGeminiResponses(t, [
      { ingredients: [{ ...oilIngredient, estimatedEquivalents: invalid }] },
      {
        ingredients: [{ ...oilIngredient, estimatedEquivalents: { ml: 100 } }],
      },
    ]);

    const recipe = await extractRecipe({
      mimeType: 'image/png',
      data: 'dGVzdA==',
    });

    assert.equal(calls(), 2);
    assert.ok(recipe);
    assert.equal(recipe.modelVersion, 'gemini-fallback-test');
    assert.deepEqual(recipe.ingredients.at(0)?.estimatedEquivalents, {
      ml: 100,
    });
  });
}

test('extractRecipe rejects when all models leave a line without an estimate', async (t) => {
  const calls = mockGeminiResponses(t, [
    { ingredients: [oilIngredient] },
    { ingredients: [{ ...oilIngredient, estimatedEquivalents: { ml: null } }] },
  ]);

  await assert.rejects(
    extractRecipe({ mimeType: 'image/png', data: 'dGVzdA==' }),
  );
  assert.equal(calls(), 2);
});

test('parseReceiptExtraction clamps adversarial OCR payloads into valid verifySchema bounds', () => {
  const receipt = parseReceiptExtraction({
    merchantName: `<b>${'M'.repeat(300)}</b>\u0000\u0007`,
    receiptDate: '2026-02-30',
    currency: 'USD ($)',
    totalAmount: 1e15,
    taxAmount: -5,
    items: Array.from({ length: 550 }, () => ({
      rawName: `Item\u0000${'A'.repeat(260)}`,
      rawMaterialName: `Mat\u001F${'B'.repeat(200)}`,
      rawSku: '9'.repeat(160),
      quantity: 2,
      rawSrcUnit: 'k'.repeat(40),
      srcUnit: 'u'.repeat(40),
      totalPrice: 12.5,
      confidence: 95,
    })),
  });

  assert.equal(receipt.merchantName?.length, 200);
  assert.equal(receipt.receiptDate, null);
  assert.equal(receipt.currency, null);
  assert.equal(receipt.totalAmount, null);
  assert.equal(receipt.taxAmount, null);
  assert.equal(receipt.items.length, 500);
  const [firstItem] = receipt.items;
  assert.ok(firstItem);
  assert.equal(firstItem.rawName.length, 200);
  assert.equal(firstItem.rawMaterialName.length, 160);
  assert.equal(firstItem.rawSku?.length, 120);
  assert.equal(firstItem.srcUnit?.length, 20);
  assert.equal(firstItem.confidence, null);

  const validVerify = verifySchema.safeParse({
    items: receipt.items.map((item) => ({
      id: '11111111-1111-4111-8111-111111111111',
      accepted: true,
      rawName: item.rawName,
      rawMaterialName: item.rawMaterialName,
      rawSku: item.rawSku ?? undefined,
      srcUnit: item.srcUnit ?? undefined,
      quantity: item.quantity ?? undefined,
      unitPrice: item.unitPrice ?? undefined,
      totalPrice: item.totalPrice ?? undefined,
    })),
  });
  assert.equal(validVerify.success, true);

  const validDateReceipt = parseReceiptExtraction({
    merchantName: 'Corner Store',
    receiptDate: '2026-11-20',
    currency: 'ils',
    totalAmount: 42.5,
    taxAmount: 7.2,
    items: [
      {
        rawName: 'Milk',
        rawMaterialName: 'Milk',
        quantity: 2,
        totalPrice: 12,
        confidence: 0.92,
      },
    ],
  });
  assert.equal(validDateReceipt.receiptDate, '2026-11-20');
  assert.equal(validDateReceipt.currency, 'ILS');
  assert.equal(validDateReceipt.items[0]?.confidence, 0.92);
});

test('parseRecipeExtraction clamps adversarial OCR payloads into valid recipeSchema bounds', () => {
  const recipe = parseRecipeExtraction({
    name: `Cake\u0000${'X'.repeat(200)}`,
    description: `Desc\u0007${'D'.repeat(2500)}`,
    prepTimeMinutes: 99_999,
    yieldQuantity: -4,
    yieldUnit: 'p'.repeat(50),
    allergens: Array.from(
      { length: 30 },
      (_, index) => `allergen-${index}-${'a'.repeat(50)}`,
    ),
    steps: Array.from({ length: 120 }, (_, index) => ({
      stepNumber: index + 1,
      instruction: `Step\u0000\n${'S'.repeat(2500)}`,
    })),
    ingredients: Array.from({ length: 240 }, () => ({
      extractedName: `Ing\u0000${'I'.repeat(200)}`,
      rawMaterialName: `Mat\u0007${'M'.repeat(200)}`,
      quantity: 2,
      rawSrcUnit: 'u'.repeat(40),
      estimatedEquivalents: { g: 500 },
    })),
  });

  assert.equal(recipe.name?.length, 160);
  assert.equal(recipe.description?.length, 2_000);
  assert.equal(recipe.prepTimeMinutes, null);
  assert.equal(recipe.yieldQuantity, null);
  assert.equal(recipe.yieldUnit?.length, 24);
  assert.equal(recipe.allergens.length, 20);
  assert.equal(recipe.steps.length, 100);
  assert.equal(recipe.steps[0]?.instruction.length, 2_000);
  assert.equal(recipe.ingredients.length, 200);

  assert.ok(recipe.name);
  assert.ok(recipe.yieldUnit);
  const validRecipe = recipeSchema.safeParse({
    name: recipe.name,
    description: recipe.description,
    prepTimeMinutes: 0,
    yieldQuantity: 1,
    yieldUnit: recipe.yieldUnit,
    allergens: recipe.allergens,
    steps: recipe.steps,
    ingredients: recipe.ingredients.map((item) => ({
      extractedName: item.extractedName,
      rawMaterialName: item.rawMaterialName,
      quantity: item.quantity ?? 1,
      rawSrcUnit: item.rawSrcUnit ?? 'pcs',
    })),
  });
  assert.equal(validRecipe.success, true);
});
