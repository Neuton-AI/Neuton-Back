import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  inventoryItems,
  type recipeIngredients,
} from '../../db/schema/index.js';
import type { DatabaseTransaction } from '../../db/types.js';
import type { RecipeExtraction } from '../../lib/gemini.js';
import { quantity } from '../../lib/money.js';
import { resolveCachedConversion } from '../../lib/recipeConversionCache.js';
import { resolveIngredientConversionPlan } from '../../lib/recipeIngredientConversion.js';
import {
  normalizePriceName,
  type PreparedRecipePrices,
  persistRecipeFallbackPrices,
} from '../../lib/recipePriceFallback.js';
import type { ProcessingDocument } from './contracts.js';

export async function resolveRecipeLines(
  tx: DatabaseTransaction,
  data: ProcessingDocument,
  recipe: RecipeExtraction,
  inventoryIds: (string | null)[],
  fallbackPrices: PreparedRecipePrices,
  countryCode: string,
) {
  const matchedIds = [...new Set(inventoryIds.filter((id) => id !== null))];
  const inventory =
    matchedIds.length === 0
      ? []
      : await tx
          .select({
            id: inventoryItems.id,
            name: inventoryItems.name,
            rawMaterialName: inventoryItems.rawMaterialName,
            baseUnit: inventoryItems.baseUnit,
            cost: inventoryItems.baseUnitAverageCost,
          })
          .from(inventoryItems)
          .where(
            and(
              eq(inventoryItems.shopId, data.shopId),
              inArray(inventoryItems.id, matchedIds),
            ),
          )
          .orderBy(asc(inventoryItems.id))
          .for('share');
  const stockById = new Map(inventory.map((item) => [item.id, item]));
  const pending = [];
  const events: Record<string, unknown>[] = [];
  const acceptedPrices = new Map<
    string,
    NonNullable<ReturnType<PreparedRecipePrices['get']>>
  >();

  const lines = recipe.ingredients.map((ingredient, index) => {
    if (ingredient.quantity === null) {
      throw new Error(
        'Cannot save an extracted recipe ingredient without a numeric quantity',
      );
    }
    const matchedId = inventoryIds[index] ?? null;
    const stock = matchedId === null ? undefined : stockById.get(matchedId);
    const query = normalizePriceName(ingredient.rawMaterialName);
    const price = matchedId === null ? fallbackPrices.get(query) : null;
    const product = stock ?? (price ? { name: price.rawName } : null);
    const priceUnit = stock?.baseUnit ?? price?.baseUnit;
    const cost = stock?.cost ?? price?.baseUnitCost;
    const targetBaseUnit =
      cost != null && Number.isFinite(Number(cost)) && Number(cost) >= 0
        ? priceUnit
        : null;
    const plan = resolveIngredientConversionPlan({
      countryCode,
      ingredient,
      product,
      targetBaseUnit,
    });

    const row: typeof recipeIngredients.$inferInsert = {
      shopId: data.shopId,
      recipeId: data.documentId,
      inventoryItemId:
        plan.status === 'contradicted' ? null : (stock?.id ?? null),
      extractedName: ingredient.extractedName,
      rawMaterialName: ingredient.rawMaterialName,
      quantity: quantity(ingredient.quantity),
      rawSrcUnit: ingredient.rawSrcUnit ?? 'unit',
      baseUnit: null,
      baseUnitAmount: null,
    };
    const acceptedQuery =
      price && plan.status !== 'contradicted' ? query : null;
    if (acceptedQuery !== null && price)
      acceptedPrices.set(acceptedQuery, price);
    return { row, plan, acceptedQuery };
  });

  for (const { row, plan } of lines) {
    if (plan.status === 'compatible') {
      row.baseUnit = plan.baseUnit;
      row.baseUnitAmount = plan.baseUnitAmount.toFixed(3);
    } else if (plan.status === 'needs_conversion') {
      pending.push({ row, plan, sortKey: JSON.stringify(plan.key) });
    } else {
      const reason =
        plan.status === 'contradicted' ? 'product_contradiction' : plan.reason;
      events.push({ outcome: 'unresolved', reason });
    }
  }

  pending.sort((a, b) => {
    if (a.sortKey < b.sortKey) return -1;
    return Number(a.sortKey > b.sortKey);
  });
  for (const { row, plan } of pending) {
    const resolved = await resolveCachedConversion(
      tx,
      plan.key,
      plan.sourceBaseAmount,
      plan.freshEstimate,
      recipe.modelVersion ?? null,
    );
    const conversion = resolved.conversion;
    events.push({
      outcome: resolved.outcome,
      factorId: conversion?.conversionFactorId,
    });
    if (resolved.outcome === 'hit' && resolved.discrepancy) {
      events.push({ outcome: 'discrepancy', ...resolved.discrepancy });
    }
    if (!conversion) {
      events.push({ outcome: 'unresolved', reason: 'no_usable_factor' });
      continue;
    }
    Object.assign(row, {
      ...conversion,
      baseUnit: plan.key.toUnit,
      baseUnitAmount: conversion.baseUnitAmount.toFixed(3),
    });
  }

  const prices = await persistRecipeFallbackPrices(
    tx,
    countryCode,
    acceptedPrices,
  );
  for (const { row, acceptedQuery } of lines) {
    if (acceptedQuery !== null)
      row.generalPriceId = prices.get(acceptedQuery) ?? null;
  }
  return { bill: lines.map(({ row }) => row), events };
}
