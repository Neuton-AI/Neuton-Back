import type { ReadDatabase } from '../../db/types.js';
import { baseUnitsPerStockUnit } from '../../lib/inventoryBaseUnits.js';
import { toNumber } from '../../lib/money.js';
import type { OrderPricingResult } from '../../lib/pricing.js';
import {
  calculateOrderPricing,
  calculateRetailPrice,
  calculateUnitCost,
  checkBatchStock,
  ingredientLineCost,
} from '../../lib/pricing.js';
import type { RecipeCostingDto, RecipeCostingInput } from './contracts.js';
import { readRecipeCostIngredients } from './recipe.persistence.js';

function hasBatchStock(
  ingredients: Awaited<ReturnType<typeof readRecipeCostIngredients>>,
): boolean {
  if (!ingredients.length) return false;
  const stockByItem = new Map<
    string,
    { requiredQuantity: number; currentQuantity: number }
  >();
  for (const ingredient of ingredients) {
    const { inventoryItemId, inventoryUnit, inventoryBaseUnit, baseUnit } =
      ingredient;
    if (inventoryItemId === null) continue;
    const required = toNumber(ingredient.baseUnitAmount);
    if (
      !inventoryUnit ||
      !inventoryBaseUnit ||
      baseUnit !== inventoryBaseUnit ||
      required <= 0
    ) {
      return false;
    }
    const stock = stockByItem.get(inventoryItemId);
    if (stock) {
      stock.requiredQuantity += required;
      continue;
    }
    const current = toNumber(ingredient.currentQuantity);
    const ratio = baseUnitsPerStockUnit(
      inventoryUnit,
      inventoryBaseUnit,
      current,
      toNumber(ingredient.inventoryBaseUnitAmount),
    );
    if (ratio === null) return false;
    stockByItem.set(inventoryItemId, {
      requiredQuantity: required,
      currentQuantity: current * ratio,
    });
  }
  return [...stockByItem.values()].every(
    (stock) => checkBatchStock(stock).inStock,
  );
}

export async function costRecipe(
  shopId: string,
  recipe: RecipeCostingInput,
  shopMargin: string,
  hourlyLaborCost: string,
  database?: ReadDatabase,
): Promise<RecipeCostingDto & OrderPricingResult> {
  const ingredientRows = await readRecipeCostIngredients(
    shopId,
    recipe.id,
    database,
  );
  const lineCosts = ingredientRows.map((i) =>
    ingredientLineCost({
      quantity: i.baseUnitAmount,
      averageUnitCost: i.averageUnitCost,
    }),
  );
  const totalCount = ingredientRows.length;
  const linkedCount = lineCosts.filter((cost) => cost !== null).length;

  const breakdown = calculateUnitCost({
    ingredients: ingredientRows.map((i) => ({
      quantity: i.baseUnitAmount,
      averageUnitCost: i.averageUnitCost,
    })),
    prepTimeMinutes: recipe.prepTimeMinutes,
    hourlyLaborCost,
    yieldQuantity: recipe.yieldQuantity,
  });

  const fullyLinked = breakdown.costComplete;

  let finalRetailPrice: number | null = null;
  let appliedMarginPercent: number | '0.00' = '0.00';
  if (breakdown.costComplete) {
    const retail = calculateRetailPrice(
      breakdown.unitCost,
      shopMargin,
      recipe.targetMarginPct,
    );
    finalRetailPrice = retail.retailPrice;
    appliedMarginPercent = retail.appliedMarginPercent;
  }

  return {
    ...calculateOrderPricing(breakdown, shopMargin, recipe.targetMarginPct),
    costComplete: fullyLinked,
    unresolvedCount: breakdown.unresolvedCount,
    unitCost: fullyLinked ? breakdown.unitCost : null,
    ingredientsCost: breakdown.ingredientsCost,
    laborCost: breakdown.laborCost,
    batchCost: fullyLinked ? breakdown.batchCost : null,
    retailPrice: finalRetailPrice,
    appliedMarginPercent,
    yieldQuantity: toNumber(recipe.yieldQuantity),
    inStock: hasBatchStock(ingredientRows),
    linkedCount,
    totalCount,
    ingredients: ingredientRows.map((ingredient, index) => {
      const lineCost = lineCosts[index];
      return {
        id: ingredient.id,
        retrievedName: ingredient.retrievedName ?? ingredient.extractedName,
        quantity: toNumber(ingredient.quantity),
        rawSrcUnit: ingredient.rawSrcUnit,
        rawMaterialName: ingredient.rawMaterialName,
        baseUnit: ingredient.baseUnit,
        baseUnitAmount: ingredient.baseUnitAmount,
        averageUnitCost:
          ingredient.averageUnitCost == null
            ? null
            : toNumber(ingredient.averageUnitCost),
        lineCost:
          lineCost == null ? null : Math.round(lineCost * 10_000) / 10_000,
        currentQuantity: ingredient.currentQuantity
          ? toNumber(ingredient.currentQuantity)
          : 0,
        inventoryItemId: ingredient.inventoryItemId,
        generalPriceId: ingredient.generalPriceId,
        extractedName: ingredient.extractedName,
        linked: lineCost !== null,
      };
    }),
  };
}
