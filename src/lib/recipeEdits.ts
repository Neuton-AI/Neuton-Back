import type {
  IngredientConversionSource,
  RecipeConversionMode,
} from '../db/schema/enums.js';
import type { RecipeIngredient } from './gemini.js';
import { quantity, toNumber } from './money.js';
import { convertRecipeToBaseUnits } from './recipeConversion.js';

type EditedIngredient = {
  extractedName: string;
  rawMaterialName: string;
  quantity: number;
  rawSrcUnit: string;
};

export type EditableRecipeIngredient = EditedIngredient & {
  inventoryItemId?: string | null;
  generalPriceId?: string | null;
};

export interface SavedRecipeIngredientConversion {
  inventoryItemId: string | null;
  generalPriceId: string | null;
  extractedName: string;
  rawMaterialName: string;
  quantity: string;
  rawSrcUnit: string;
  baseUnit: string | null;
  baseUnitAmount: string | null;
  conversionFactorId: string | null;
  conversionSource: IngredientConversionSource | null;
  conversionMode: RecipeConversionMode | null;
  appliedConversionFactor: string | null;
}

export interface CatalogLinkBaseUnits {
  inventoryBaseUnits: ReadonlyMap<string, string | null>;
  generalPriceBaseUnits: ReadonlyMap<string, string | null>;
}

export function convertEditedIngredients<T extends EditedIngredient>(
  ingredients: readonly T[],
) {
  const converted = convertRecipeToBaseUnits({
    name: null,
    description: null,
    prepTimeMinutes: null,
    yieldQuantity: null,
    yieldUnit: null,
    allergens: [],
    steps: [],
    ingredients: ingredients.map(
      (ingredient): RecipeIngredient => ({
        extractedName: ingredient.extractedName,
        rawMaterialName: ingredient.rawMaterialName,
        quantity: ingredient.quantity,
        rawSrcUnit: ingredient.rawSrcUnit,
        baseUnit: null,
        baseUnitAmount: null,
      }),
    ),
  });
  return ingredients.map((ingredient, index) => {
    const conversion = converted.ingredients[index];
    if (!conversion) throw new Error('Missing converted recipe ingredient');
    return {
      ...ingredient,
      baseUnit: conversion.baseUnit,
      baseUnitAmount: conversion.baseUnitAmount,
    };
  });
}

function targetProductBaseUnit(
  ingredient: EditableRecipeIngredient,
  linkUnits: CatalogLinkBaseUnits,
): string | null {
  if (ingredient.inventoryItemId) {
    return linkUnits.inventoryBaseUnits.get(ingredient.inventoryItemId) ?? null;
  }
  if (ingredient.generalPriceId) {
    return (
      linkUnits.generalPriceBaseUnits.get(ingredient.generalPriceId) ?? null
    );
  }
  return null;
}

function matchesUnchangedLine(
  submitted: EditableRecipeIngredient,
  submittedQuantity: string,
  targetBaseUnit: string,
  saved: SavedRecipeIngredientConversion,
): boolean {
  if (saved.baseUnit === null || saved.baseUnitAmount === null) return false;
  if (saved.baseUnit !== targetBaseUnit) return false;
  const savedAmount = toNumber(saved.baseUnitAmount);
  if (!Number.isFinite(savedAmount) || savedAmount <= 0) return false;
  if (saved.extractedName !== submitted.extractedName) return false;
  if (saved.rawMaterialName !== submitted.rawMaterialName) return false;
  if (saved.rawSrcUnit !== submitted.rawSrcUnit) return false;
  return quantity(toNumber(saved.quantity)) === submittedQuantity;
}

function hasSameProductLink(
  submitted: EditableRecipeIngredient,
  saved: SavedRecipeIngredientConversion,
): boolean {
  const submittedInventoryId = submitted.inventoryItemId ?? null;
  const submittedPriceId = submitted.generalPriceId ?? null;
  return (
    saved.inventoryItemId === submittedInventoryId &&
    saved.generalPriceId === submittedPriceId
  );
}

function findPreservedLineIndex(
  submitted: EditableRecipeIngredient,
  targetBaseUnit: string | null,
  savedIngredients: readonly SavedRecipeIngredientConversion[],
  usedIndices: ReadonlySet<number>,
): number {
  if (targetBaseUnit === null) return -1;
  const submittedQuantity = quantity(submitted.quantity);
  let fallbackIndex = -1;
  for (const [index, saved] of savedIngredients.entries()) {
    if (usedIndices.has(index)) continue;
    if (
      !matchesUnchangedLine(submitted, submittedQuantity, targetBaseUnit, saved)
    )
      continue;
    if (hasSameProductLink(submitted, saved)) return index;
    if (fallbackIndex === -1) fallbackIndex = index;
  }
  return fallbackIndex;
}

export function resolveEditedIngredients<T extends EditableRecipeIngredient>(
  ingredients: readonly T[],
  savedIngredients: readonly SavedRecipeIngredientConversion[],
  linkUnits: CatalogLinkBaseUnits,
) {
  const deterministic = convertEditedIngredients(ingredients);
  const usedSavedIndices = new Set<number>();

  return deterministic.map((ingredient) => {
    const targetBaseUnit = targetProductBaseUnit(ingredient, linkUnits);
    const matchIndex = findPreservedLineIndex(
      ingredient,
      targetBaseUnit,
      savedIngredients,
      usedSavedIndices,
    );

    if (matchIndex !== -1) {
      usedSavedIndices.add(matchIndex);
      const saved = savedIngredients[matchIndex];
      if (!saved) throw new Error('Missing matched recipe ingredient');
      return {
        ...ingredient,
        baseUnit: saved.baseUnit,
        baseUnitAmount: saved.baseUnitAmount,
        conversionFactorId: saved.conversionFactorId ?? null,
        conversionSource: saved.conversionSource ?? null,
        conversionMode: saved.conversionMode ?? null,
        appliedConversionFactor: saved.appliedConversionFactor ?? null,
      };
    }

    return {
      ...ingredient,
      conversionFactorId: null,
      conversionSource: null,
      conversionMode: null,
      appliedConversionFactor: null,
    };
  });
}
