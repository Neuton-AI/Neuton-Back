import { toNumber } from '../../lib/money.js';
import { calculateOrderPricing, calculateRetailPrice, calculateUnitCost, ingredientLineCost, checkBatchStock } from '../../lib/pricing.js';
import type { OrderPricingResult } from '../../lib/pricing.js';
import { readRecipeCostIngredients } from './recipe.persistence.js';
import type { ReadDatabase } from '../../db/types.js';
import type { RecipeCostingInput, RecipeCostingDto } from './contracts.js';

/** One costing implementation shared by recipe transports and application use cases. */
export async function costRecipe(
  shopId: string,
  recipe: RecipeCostingInput,
  shopMargin: string,
  hourlyLaborCost: string,
  database?: ReadDatabase,
): Promise<RecipeCostingDto & OrderPricingResult> {
  const ingredientRows = await readRecipeCostIngredients(shopId, recipe.id, database);
  const lineCosts = ingredientRows.map((i) => ingredientLineCost({
    quantity: i.baseUnitAmount, averageUnitCost: i.averageUnitCost,
  }));
  const linkedIngredients = ingredientRows.filter((_, index) => lineCosts[index] !== null);
  const totalCount = ingredientRows.length;
  const linkedCount = linkedIngredients.length;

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
    const retail = calculateRetailPrice(breakdown.unitCost, shopMargin, recipe.targetMarginPct);
    finalRetailPrice = retail.retailPrice;
    appliedMarginPercent = retail.appliedMarginPercent;
  }

  const batchAvailable =
    fullyLinked &&
    linkedIngredients.every((ingredient) => {
      const stock = checkBatchStock({
        requiredQuantity: toNumber(ingredient.quantity),
        currentQuantity: toNumber(ingredient.currentQuantity ?? '0'),
      });
      return stock.inStock;
    });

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
    inStock: batchAvailable,
    linkedCount,
    totalCount,
    ingredients: ingredientRows.map((ingredient, index) => ({
      id: ingredient.id,
      retrievedName: ingredient.retrievedName ?? ingredient.extractedName,
      quantity: toNumber(ingredient.quantity),
      rawSrcUnit: ingredient.rawSrcUnit,
      rawMaterialName: ingredient.rawMaterialName,
      baseUnit: ingredient.baseUnit,
      baseUnitAmount: ingredient.baseUnitAmount,
      averageUnitCost: ingredient.averageUnitCost == null ? null : toNumber(ingredient.averageUnitCost),
      lineCost: lineCosts[index] == null ? null : Math.round(lineCosts[index]! * 10_000) / 10_000,
      currentQuantity: ingredient.currentQuantity ? toNumber(ingredient.currentQuantity) : 0,
      inventoryItemId: ingredient.inventoryItemId,
      generalPriceId: ingredient.generalPriceId,
      extractedName: ingredient.extractedName,
      linked: lineCosts[index] !== null,
    })),
  };
}
