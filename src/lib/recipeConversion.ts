import type {
  ExtractedLineItem,
  RecipeExtraction,
  RecipeIngredient,
} from './gemini.js';
import {
  convertSrcAmountToBase,
  getBaseAndCurrentUnit,
} from './supermarket/conversion.js';

function convertIngredient(ingredient: RecipeIngredient): RecipeIngredient {
  const unresolved = { ...ingredient, baseUnit: null, baseUnitAmount: null };
  const { quantity, rawSrcUnit } = ingredient;
  if (
    quantity === null ||
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    !rawSrcUnit?.trim()
  ) {
    return unresolved;
  }

  const unit = rawSrcUnit.trim();
  if (!/^[\p{L}"'״׳]+[.,]?$/u.test(unit) || /^מארז(?:ים)?[.,]?$/u.test(unit)) {
    return unresolved;
  }
  const found = getBaseAndCurrentUnit(unit);
  const converted = convertSrcAmountToBase<
    Pick<
      ExtractedLineItem,
      'srcUnit' | 'srcUnitAmount' | 'baseUnit' | 'baseUnitAmount'
    >
  >({
    srcUnit: found.current,
    srcUnitAmount: quantity,
    baseUnit: found.base,
    baseUnitAmount: null,
  });
  if (
    converted.baseUnitAmount === null ||
    !Number.isFinite(converted.baseUnitAmount)
  ) {
    return unresolved;
  }
  return {
    ...ingredient,
    baseUnit: converted.baseUnit,
    baseUnitAmount: converted.baseUnitAmount,
  };
}

export function convertRecipeToBaseUnits<T extends RecipeExtraction>(
  recipe: T,
): T {
  return { ...recipe, ingredients: recipe.ingredients.map(convertIngredient) };
}
