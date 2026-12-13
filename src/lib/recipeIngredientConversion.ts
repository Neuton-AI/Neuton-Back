import {
  INGREDIENT_CONVERSION_UNITS,
  type IngredientConversionUnit,
} from '../db/schema/enums.js';
import type { RecipeIngredient } from './gemini.js';

export const MEASUREMENT_CONVENTION = 'us_customary_ml';

export interface MatchedProductDescriptor {
  name?: string | null;
  rawMaterialName?: string | null;
  canonicalIngredient?: string | null;
  baseUnit?: string | null;
}

export type ProductMatchEvaluation =
  | {
      status: 'matched';
      canonicalIngredient: string | null;
      clarifiedByProduct: boolean;
    }
  | {
      status: 'contradicted';
      reason: string;
    };

type IngredientFamily = 'flour' | 'sugar' | 'oil' | 'milk' | 'cream' | 'rice' | 'chocolate';

interface ClassifiedIdentity {
  family: IngredientFamily;
  canonical: string;
  isGeneric: boolean;
  /** Broad parent terms (e.g. wheat_flour) that are compatible with specific members of a sub-group. */
  compatibleChildren?: readonly string[];
}

const GENERIC_CANONICAL_INGREDIENTS = new Set<string>([
  'flour',
  'generic_flour',
  'sugar',
  'generic_sugar',
  'oil',
  'generic_oil',
  'milk',
  'generic_milk',
  'cream',
  'generic_cream',
  'rice',
  'generic_rice',
  'chocolate',
  'generic_chocolate',
  'cheese',
  'generic_cheese',
  'vinegar',
  'generic_vinegar',
]);

const WHEAT_FLOUR_SUBTYPES: readonly string[] = [
  'all_purpose_flour',
  'whole_wheat_flour',
  'bread_flour',
  'cake_flour',
  'pastry_flour',
  'self_rising_flour',
  'white_flour',
];

interface FamilyRule {
  family: IngredientFamily;
  canonical: string;
  isGeneric?: boolean;
  compatibleChildren?: readonly string[];
  pattern: RegExp;
}

const FAMILY_RULES: readonly FamilyRule[] = [
  // Flour family (most specific first)
  {
    family: 'flour',
    canonical: 'almond_flour',
    pattern: /(?:^|[\s_])almond[\s_]+flour(?=$|[\s_])|קמח\s*שקדים/iu,
  },
  {
    family: 'flour',
    canonical: 'whole_wheat_flour',
    pattern: /(?:^|[\s_])whole[\s_-]*wheat[\s_]+flour(?=$|[\s_])|קמח\s*(?:חיטה\s*)?מלא/iu,
  },
  {
    family: 'flour',
    canonical: 'all_purpose_flour',
    pattern:
      /(?:^|[\s_])(?:all[\s_-]*purpose(?:[\s_]+wheat)?|plain)[\s_]+flour(?=$|[\s_])|קמח\s*(?:לבן\s*)?רב[\s-]*תכליתי/iu,
  },
  {
    family: 'flour',
    canonical: 'bread_flour',
    pattern: /(?:^|[\s_])bread[\s_]+flour(?=$|[\s_])|קמח\s*לחם/iu,
  },
  {
    family: 'flour',
    canonical: 'cake_flour',
    pattern: /(?:^|[\s_])cake[\s_]+flour(?=$|[\s_])|קמח\s*עוגות/iu,
  },
  {
    family: 'flour',
    canonical: 'self_rising_flour',
    pattern: /(?:^|[\s_])self[\s_-]*(?:rising|raising)[\s_]+flour(?=$|[\s_])|קמח\s*תופח/iu,
  },
  {
    family: 'flour',
    canonical: 'rye_flour',
    pattern: /(?:^|[\s_])rye[\s_]+flour(?=$|[\s_])|קמח\s*שיפון/iu,
  },
  {
    family: 'flour',
    canonical: 'spelt_flour',
    pattern: /(?:^|[\s_])spelt[\s_]+flour(?=$|[\s_])|קמח\s*כוסמין/iu,
  },
  {
    family: 'flour',
    canonical: 'oat_flour',
    pattern: /(?:^|[\s_])oat[\s_]+flour(?=$|[\s_])|קמח\s*שיבולת\s*שועל/iu,
  },
  {
    family: 'flour',
    canonical: 'coconut_flour',
    pattern: /(?:^|[\s_])coconut[\s_]+flour(?=$|[\s_])|קמח\s*קוקוס/iu,
  },
  {
    family: 'flour',
    canonical: 'rice_flour',
    pattern: /(?:^|[\s_])rice[\s_]+flour(?=$|[\s_])|קמח\s*אורז/iu,
  },
  {
    family: 'flour',
    canonical: 'buckwheat_flour',
    pattern: /(?:^|[\s_])buckwheat[\s_]+flour(?=$|[\s_])|קמח\s*כוסמת/iu,
  },
  {
    family: 'flour',
    canonical: 'cornstarch',
    pattern: /(?:^|[\s_])(?:corn[\s_]*starch|corn[\s_]+flour)(?=$|[\s_])|קורנפלור|קמח\s*תירס/iu,
  },
  {
    family: 'flour',
    canonical: 'wheat_flour',
    compatibleChildren: WHEAT_FLOUR_SUBTYPES,
    pattern: /(?:^|[\s_])wheat[\s_]+flour(?=$|[\s_])|קמח\s*חיטה/iu,
  },
  {
    family: 'flour',
    canonical: 'flour',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?flour(?=$|[\s_])|קמח/iu,
  },

  // Sugar family
  {
    family: 'sugar',
    canonical: 'powdered_sugar',
    pattern:
      /(?:^|[\s_])(?:powdered|icing|confectioners?)[\s_]+sugar(?=$|[\s_])|אבקת\s*סוכר/iu,
  },
  {
    family: 'sugar',
    canonical: 'brown_sugar',
    pattern: /(?:^|[\s_])(?:light[\s_]+|dark[\s_]+)?brown[\s_]+sugar(?=$|[\s_])|סוכר\s*חום/iu,
  },
  {
    family: 'sugar',
    canonical: 'granulated_sugar',
    pattern: /(?:^|[\s_])(?:granulated|white|caster)[\s_]+sugar(?=$|[\s_])|סוכר\s*לבן/iu,
  },
  {
    family: 'sugar',
    canonical: 'coconut_sugar',
    pattern: /(?:^|[\s_])coconut[\s_]+sugar(?=$|[\s_])|סוכר\s*קוקוס/iu,
  },
  {
    family: 'sugar',
    canonical: 'demerara_sugar',
    pattern: /(?:^|[\s_])demerara[\s_]+sugar(?=$|[\s_])|סוכר\s*דמררה/iu,
  },
  {
    family: 'sugar',
    canonical: 'sugar',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?sugar(?=$|[\s_])|סוכר/iu,
  },

  // Oil family
  {
    family: 'oil',
    canonical: 'olive_oil',
    pattern: /(?:^|[\s_])(?:extra[\s_]+virgin[\s_]+)?olive[\s_]+oil(?=$|[\s_])|שמן\s*זית/iu,
  },
  {
    family: 'oil',
    canonical: 'canola_oil',
    pattern: /(?:^|[\s_])canola[\s_]+oil(?=$|[\s_])|שמן\s*קנולה/iu,
  },
  {
    family: 'oil',
    canonical: 'vegetable_oil',
    pattern: /(?:^|[\s_])vegetable[\s_]+oil(?=$|[\s_])|שמן\s*צמחי/iu,
  },
  {
    family: 'oil',
    canonical: 'sunflower_oil',
    pattern: /(?:^|[\s_])sunflower[\s_]+oil(?=$|[\s_])|שמן\s*חמניות/iu,
  },
  {
    family: 'oil',
    canonical: 'coconut_oil',
    pattern: /(?:^|[\s_])coconut[\s_]+oil(?=$|[\s_])|שמן\s*קוקוס/iu,
  },
  {
    family: 'oil',
    canonical: 'sesame_oil',
    pattern: /(?:^|[\s_])sesame[\s_]+oil(?=$|[\s_])|שמן\s*שומשום/iu,
  },
  {
    family: 'oil',
    canonical: 'oil',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?oil(?=$|[\s_])|שמן/iu,
  },

  // Milk family
  {
    family: 'milk',
    canonical: 'almond_milk',
    pattern: /(?:^|[\s_])almond[\s_]+milk(?=$|[\s_])|חלב\s*שקדים/iu,
  },
  {
    family: 'milk',
    canonical: 'oat_milk',
    pattern: /(?:^|[\s_])oat[\s_]+milk(?=$|[\s_])|חלב\s*שיבולת\s*שועל/iu,
  },
  {
    family: 'milk',
    canonical: 'soy_milk',
    pattern: /(?:^|[\s_])soy[\s_]+milk(?=$|[\s_])|חלב\s*סויה/iu,
  },
  {
    family: 'milk',
    canonical: 'coconut_milk',
    pattern: /(?:^|[\s_])coconut[\s_]+milk(?=$|[\s_])|חלב\s*קוקוס/iu,
  },
  {
    family: 'milk',
    canonical: 'whole_milk',
    pattern: /(?:^|[\s_])whole[\s_]+milk(?=$|[\s_])|חלב\s*מלא/iu,
  },
  {
    family: 'milk',
    canonical: 'skim_milk',
    pattern: /(?:^|[\s_])skim(?:med)?[\s_]+milk(?=$|[\s_])|חלב\s*רזה/iu,
  },
  {
    family: 'milk',
    canonical: 'milk',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?milk(?=$|[\s_])|חלב/iu,
  },

  // Rice family
  {
    family: 'rice',
    canonical: 'brown_rice',
    pattern: /(?:^|[\s_])brown[\s_]+rice(?=$|[\s_])|אורז\s*מלא/iu,
  },
  {
    family: 'rice',
    canonical: 'basmati_rice',
    pattern: /(?:^|[\s_])basmati[\s_]+rice(?=$|[\s_])|אורז\s*בסמטי/iu,
  },
  {
    family: 'rice',
    canonical: 'jasmine_rice',
    pattern: /(?:^|[\s_])jasmine[\s_]+rice(?=$|[\s_])|אורז\s*יסמין/iu,
  },
  {
    family: 'rice',
    canonical: 'white_rice',
    pattern: /(?:^|[\s_])white[\s_]+rice(?=$|[\s_])|אורז\s*לבן/iu,
  },
  {
    family: 'rice',
    canonical: 'rice',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?rice(?=$|[\s_])|אורז/iu,
  },

  // Chocolate family
  {
    family: 'chocolate',
    canonical: 'dark_chocolate',
    pattern: /(?:^|[\s_])dark[\s_]+chocolate(?=$|[\s_])|שוקולד\s*מריר/iu,
  },
  {
    family: 'chocolate',
    canonical: 'milk_chocolate',
    pattern: /(?:^|[\s_])milk[\s_]+chocolate(?=$|[\s_])|שוקולד\s*חלב/iu,
  },
  {
    family: 'chocolate',
    canonical: 'white_chocolate',
    pattern: /(?:^|[\s_])white[\s_]+chocolate(?=$|[\s_])|שוקולד\s*לבן/iu,
  },
  {
    family: 'chocolate',
    canonical: 'chocolate_chips',
    pattern: /(?:^|[\s_])chocolate[\s_]+chips?(?=$|[\s_])|שוקולד\s*צ'?יפס/iu,
  },
  {
    family: 'chocolate',
    canonical: 'chocolate',
    isGeneric: true,
    pattern: /(?:^|[\s_])(?:generic[\s_]+)?chocolate(?=$|[\s_])|שוקולד/iu,
  },
];

/**
 * `recipe_ingredients.base_unit_amount` is `numeric(24, 3)` -> 21 integer digits (< 1e21).
 * `ingredient_conversions.factor` is `numeric(24, 12)` -> 12 integer digits (< 1e12).
 */
const MAX_BASE_UNIT_AMOUNT_EXCLUSIVE = 1e21;
const MAX_FACTOR_EXCLUSIVE = 1e12;

export function isConversionUnit(value: unknown): value is IngredientConversionUnit {
  return (
    typeof value === 'string'
    && (INGREDIENT_CONVERSION_UNITS as readonly string[]).includes(value)
  );
}

export function normalizeCountryCode(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(normalized) ? normalized : null;
}

export function normalizeCanonicalToken(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized.length > 0 ? normalized : null;
}

export function isPositiveFinite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isValidConversionFactor(factor: number | null | undefined): factor is number {
  if (!isPositiveFinite(factor) || factor >= MAX_FACTOR_EXCLUSIVE) {
    return false;
  }
  const persisted = Number(factor.toFixed(12));
  return Number.isFinite(persisted) && persisted > 0 && persisted < MAX_FACTOR_EXCLUSIVE;
}

export function roundBaseUnitAmount(amount: number | null | undefined): number | null {
  if (!isPositiveFinite(amount) || amount >= MAX_BASE_UNIT_AMOUNT_EXCLUSIVE) {
    return null;
  }
  const fixed = amount.toFixed(3);
  if (/e/i.test(fixed)) {
    return null;
  }
  const rounded = Number(fixed);
  if (!Number.isFinite(rounded) || rounded <= 0 || rounded >= MAX_BASE_UNIT_AMOUNT_EXCLUSIVE) {
    return null;
  }
  return rounded;
}

export function computeConversionFactor(
  sourceBaseAmount: number | null | undefined,
  targetAmount: number | null | undefined,
): number | null {
  if (!isPositiveFinite(sourceBaseAmount) || !isPositiveFinite(targetAmount)) {
    return null;
  }
  const factor = targetAmount / sourceBaseAmount;
  return isValidConversionFactor(factor) ? factor : null;
}

export function applyConversionFactor(
  sourceBaseAmount: number | null | undefined,
  factor: number | null | undefined,
): number | null {
  if (!isPositiveFinite(sourceBaseAmount) || !isValidConversionFactor(factor)) {
    return null;
  }
  return roundBaseUnitAmount(sourceBaseAmount * factor);
}

export function calculateDiscrepancyPct(
  cachedFactor: number | null | undefined,
  freshFactor: number | null | undefined,
): number | null {
  if (!isValidConversionFactor(cachedFactor) || !isValidConversionFactor(freshFactor)) {
    return null;
  }
  const pct = (100 * Math.abs(freshFactor - cachedFactor)) / cachedFactor;
  if (!Number.isFinite(pct) || pct < 0) {
    return null;
  }
  return pct;
}

export function isGenericCanonicalIngredient(canonical: string | null | undefined): boolean {
  const normalized = normalizeCanonicalToken(canonical);
  if (normalized === null) return true;
  return GENERIC_CANONICAL_INGREDIENTS.has(normalized);
}

function classifyIdentityText(text: string | null | undefined): ClassifiedIdentity | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  for (const rule of FAMILY_RULES) {
    if (rule.pattern.test(trimmed)) {
      return {
        family: rule.family,
        canonical: rule.canonical,
        isGeneric: rule.isGeneric === true,
        compatibleChildren: rule.compatibleChildren,
      };
    }
  }
  return null;
}

function classifyFirst(texts: readonly (string | null | undefined)[]): ClassifiedIdentity | null {
  let genericMatch: ClassifiedIdentity | null = null;
  for (const text of texts) {
    const classified = classifyIdentityText(text);
    if (classified === null) continue;
    if (!classified.isGeneric) {
      return classified;
    }
    if (genericMatch === null) {
      genericMatch = classified;
    }
  }
  return genericMatch;
}

function areClassifiedIdentitiesCompatible(
  recipeIdentity: ClassifiedIdentity,
  productIdentity: ClassifiedIdentity,
): boolean {
  if (recipeIdentity.family !== productIdentity.family) {
    return false;
  }
  if (recipeIdentity.isGeneric || productIdentity.isGeneric) {
    return true;
  }
  if (recipeIdentity.canonical === productIdentity.canonical) {
    return true;
  }
  if (
    productIdentity.compatibleChildren !== undefined
    && productIdentity.compatibleChildren.includes(recipeIdentity.canonical)
  ) {
    return true;
  }
  if (
    recipeIdentity.compatibleChildren !== undefined
    && recipeIdentity.compatibleChildren.includes(productIdentity.canonical)
  ) {
    return true;
  }
  return false;
}

type RecipeIdentityInput = Pick<
  RecipeIngredient,
  'extractedName' | 'rawMaterialName' | 'canonicalIngredient'
>;

export function evaluateProductMatch(
  ingredient: RecipeIdentityInput,
  product: MatchedProductDescriptor | null | undefined,
): ProductMatchEvaluation {
  const recipeCanonical = normalizeCanonicalToken(ingredient.canonicalIngredient);
  if (!product) {
    return {
      status: 'matched',
      canonicalIngredient: recipeCanonical,
      clarifiedByProduct: false,
    };
  }

  const recipeClassified = classifyFirst([
    recipeCanonical,
    ingredient.rawMaterialName,
    ingredient.extractedName,
  ]);
  const productCanonical = normalizeCanonicalToken(product.canonicalIngredient);
  const productClassified = classifyFirst([
    productCanonical,
    product.rawMaterialName,
    product.name,
  ]);

  if (recipeClassified !== null && productClassified !== null) {
    if (!areClassifiedIdentitiesCompatible(recipeClassified, productClassified)) {
      return {
        status: 'contradicted',
        reason: `product_${productClassified.canonical}_contradicts_${recipeClassified.canonical}`,
      };
    }

    const recipeIsGeneric = recipeCanonical === null
      || isGenericCanonicalIngredient(recipeCanonical)
      || recipeClassified.isGeneric;

    if (recipeIsGeneric && !productClassified.isGeneric && productClassified.compatibleChildren === undefined) {
      return {
        status: 'matched',
        canonicalIngredient: productClassified.canonical,
        clarifiedByProduct: true,
      };
    }
  }

  if (recipeCanonical !== null && productCanonical !== null && !isGenericCanonicalIngredient(recipeCanonical)) {
    if (!isGenericCanonicalIngredient(productCanonical) && recipeCanonical !== productCanonical) {
      return {
        status: 'contradicted',
        reason: `product_${productCanonical}_contradicts_${recipeCanonical}`,
      };
    }
  }

  return {
    status: 'matched',
    canonicalIngredient: recipeCanonical,
    clarifiedByProduct: false,
  };
}

export interface IngredientConversionKey {
  countryCode: string;
  canonicalIngredient: string;
  preparation: string;
  fromUnit: IngredientConversionUnit;
  toUnit: IngredientConversionUnit;
  measurementConvention: string;
}

export interface ValidatedEstimate {
  targetAmount: number;
  roundedBaseUnitAmount: number;
  factor: number;
}

export type EstimateEvaluation =
  | { eligible: true; estimate: ValidatedEstimate }
  | { eligible: false; reason: string };

export type IngredientConversionResolution =
  | {
      status: 'compatible';
      baseUnit: IngredientConversionUnit;
      baseUnitAmount: number;
    }
  | {
      status: 'needs_conversion';
      key: IngredientConversionKey;
      sourceBaseAmount: number;
      freshEstimate: EstimateEvaluation;
    }
  | {
      status: 'contradicted';
      reason: string;
    }
  | {
      status: 'unresolved';
      reason: string;
    };

export type ConversionIngredientInput = Pick<
  RecipeIngredient,
  | 'extractedName'
  | 'rawMaterialName'
  | 'quantity'
  | 'rawSrcUnit'
  | 'baseUnit'
  | 'baseUnitAmount'
  | 'canonicalIngredient'
  | 'preparation'
  | 'pieceDescriptor'
  | 'estimateAssumedIngredient'
  | 'estimateAssumedPreparation'
  | 'estimatedEquivalents'
>;

export interface ResolveIngredientConversionInput {
  countryCode: string | null | undefined;
  ingredient: ConversionIngredientInput;
  product?: MatchedProductDescriptor | null;
  targetBaseUnit: string | null | undefined;
  measurementConvention?: string;
}

const UNKNOWN_PACKAGE_UNIT_PATTERN =
  /^(?:packages?|packs?|pkgs?|bags?|box(?:es)?|cans?|jars?|bottles?|cartons?|containers?|tins?|tubs?|pouches?|tubes?|חביל(?:ה|ות)|אריז(?:ה|ות)|מארז(?:ים)?|שקית|שקיות|קופס(?:ה|אות)|פחית|פחיות|צנצנ(?:ת|ות)|בקבוק(?:ים)?)\.?$/iu;

const UNKNOWN_PACKAGE_DESCRIPTORS = new Set<string>([
  'package',
  'packages',
  'pack',
  'packs',
  'pkg',
  'bag',
  'bags',
  'box',
  'boxes',
  'can',
  'cans',
  'jar',
  'jars',
  'bottle',
  'bottles',
  'carton',
  'cartons',
  'container',
  'containers',
  'tin',
  'tins',
  'tub',
  'tubs',
  'pouch',
  'tube',
]);

const PORTION_REQUIRED_FOR_COUNT = new Set<string>([
  'garlic',
  'butter',
  'flour',
  'sugar',
  'oil',
  'milk',
  'cream',
  'water',
  'salt',
  'rice',
  'chocolate',
  'cheese',
  'vinegar',
  'honey',
  'syrup',
  'broth',
  'stock',
]);

const POST_MEASUREMENT_PREPARATION_PATTERN =
  /(?:_after(?:wards?)?|_after_measuring|_later)$|^after_measuring$/;

const SOURCE_EQUIVALENT_CONFLICT_TOLERANCE = 0.01;

export function normalizePreparation(value: string | null | undefined): string {
  const token = normalizeCanonicalToken(value);
  if (token === null || token === 'none' || token === 'default' || token === 'plain') {
    return 'standard';
  }
  if (POST_MEASUREMENT_PREPARATION_PATTERN.test(token)) {
    return 'standard';
  }
  return token;
}

function isUnknownPackageRawUnit(rawSrcUnit: string | null | undefined): boolean {
  if (typeof rawSrcUnit !== 'string') return false;
  return UNKNOWN_PACKAGE_UNIT_PATTERN.test(rawSrcUnit.trim());
}

type PreparationResolution =
  | { ok: true; preparation: string }
  | { ok: false; reason: string };

function resolveMeasurementPreparation(
  canonicalIngredient: string,
  rawPreparation: string | null | undefined,
  rawPieceDescriptor: string | null | undefined,
  isCountConversion: boolean,
): PreparationResolution {
  const basePreparation = normalizePreparation(rawPreparation);
  if (!isCountConversion) {
    return { ok: true, preparation: basePreparation };
  }

  const pieceDescriptor = normalizeCanonicalToken(rawPieceDescriptor);
  if (pieceDescriptor !== null && UNKNOWN_PACKAGE_DESCRIPTORS.has(pieceDescriptor)) {
    return { ok: false, reason: 'unknown_package_size' };
  }

  let finalPreparation = basePreparation;
  if (pieceDescriptor !== null) {
    if (basePreparation === 'standard' || basePreparation === pieceDescriptor) {
      finalPreparation = pieceDescriptor;
    } else if (!basePreparation.includes(pieceDescriptor)) {
      finalPreparation = `${pieceDescriptor}_${basePreparation}`;
    }
  }

  if (PORTION_REQUIRED_FOR_COUNT.has(canonicalIngredient) && pieceDescriptor === null) {
    return { ok: false, reason: 'ambiguous_piece_portion' };
  }

  return { ok: true, preparation: finalPreparation };
}

export function evaluateFreshEstimate(params: {
  key: IngredientConversionKey;
  sourceBaseAmount: number;
  ingredient: ConversionIngredientInput;
  preClarificationCanonical: string | null;
  preClarificationPreparation: string;
}): EstimateEvaluation {
  const { key, sourceBaseAmount, ingredient, preClarificationCanonical, preClarificationPreparation } = params;
  const equivalents = ingredient.estimatedEquivalents;
  if (!equivalents) {
    return { eligible: false, reason: 'missing_estimate' };
  }

  const targetAmount = equivalents[key.toUnit];
  if (!isPositiveFinite(targetAmount)) {
    return { eligible: false, reason: 'missing_target_equivalent' };
  }

  const reportedSource = equivalents[key.fromUnit];
  if (reportedSource !== undefined) {
    if (!isPositiveFinite(reportedSource)) {
      return { eligible: false, reason: 'invalid_source_equivalent' };
    }
    const relativeDiff = Math.abs(reportedSource - sourceBaseAmount) / sourceBaseAmount;
    if (relativeDiff > SOURCE_EQUIVALENT_CONFLICT_TOLERANCE) {
      return { eligible: false, reason: 'conflicting_equivalents' };
    }
  }

  const explicitAssumedIngredient = normalizeCanonicalToken(ingredient.estimateAssumedIngredient);
  const assumedIngredient = explicitAssumedIngredient ?? preClarificationCanonical;
  if (assumedIngredient !== key.canonicalIngredient) {
    return { eligible: false, reason: 'estimate_ingredient_mismatch' };
  }

  const hasExplicitAssumedPrep =
    typeof ingredient.estimateAssumedPreparation === 'string'
    && ingredient.estimateAssumedPreparation.trim().length > 0;
  const assumedPreparation = hasExplicitAssumedPrep
    ? normalizePreparation(ingredient.estimateAssumedPreparation)
    : preClarificationPreparation;
  if (assumedPreparation !== key.preparation) {
    return { eligible: false, reason: 'estimate_preparation_mismatch' };
  }

  const roundedTarget = roundBaseUnitAmount(targetAmount);
  if (roundedTarget === null) {
    return { eligible: false, reason: 'target_amount_out_of_bounds' };
  }

  const factor = computeConversionFactor(sourceBaseAmount, targetAmount);
  if (factor === null) {
    return { eligible: false, reason: 'invalid_conversion_factor' };
  }

  const roundedBaseUnitAmount = applyConversionFactor(sourceBaseAmount, factor);
  if (roundedBaseUnitAmount === null) {
    return { eligible: false, reason: 'applied_amount_out_of_bounds' };
  }

  return {
    eligible: true,
    estimate: {
      targetAmount,
      roundedBaseUnitAmount,
      factor,
    },
  };
}

export function resolveIngredientConversionPlan(
  input: ResolveIngredientConversionInput,
): IngredientConversionResolution {
  const { ingredient, product, targetBaseUnit } = input;

  // Reject contradictory product matches even when units already match.
  const productMatch = evaluateProductMatch(ingredient, product);
  if (productMatch.status === 'contradicted') {
    return { status: 'contradicted', reason: productMatch.reason };
  }

  if (!isConversionUnit(targetBaseUnit)) {
    return { status: 'unresolved', reason: 'invalid_target_unit' };
  }

  if (isUnknownPackageRawUnit(ingredient.rawSrcUnit)) {
    return { status: 'unresolved', reason: 'unknown_package_size' };
  }

  if (!isConversionUnit(ingredient.baseUnit) || !isPositiveFinite(ingredient.baseUnitAmount)) {
    return { status: 'unresolved', reason: 'invalid_source_amount' };
  }

  const fromUnit = ingredient.baseUnit;
  const toUnit = targetBaseUnit;
  const sourceBaseAmount = ingredient.baseUnitAmount;

  if (fromUnit === toUnit) {
    if (fromUnit === 'each') {
      const prepResolution = resolveMeasurementPreparation(
        productMatch.canonicalIngredient ?? '',
        ingredient.preparation,
        ingredient.pieceDescriptor,
        true,
      );
      if (!prepResolution.ok) {
        return { status: 'unresolved', reason: prepResolution.reason };
      }
    }
    const rounded = roundBaseUnitAmount(sourceBaseAmount);
    if (rounded === null) {
      return { status: 'unresolved', reason: 'amount_out_of_bounds' };
    }
    return {
      status: 'compatible',
      baseUnit: toUnit,
      baseUnitAmount: rounded,
    };
  }

  const countryCode = normalizeCountryCode(input.countryCode);
  if (countryCode === null) {
    return { status: 'unresolved', reason: 'invalid_country_code' };
  }

  const finalCanonical = productMatch.canonicalIngredient;
  if (finalCanonical === null || isGenericCanonicalIngredient(finalCanonical)) {
    return { status: 'unresolved', reason: 'ambiguous_ingredient' };
  }

  const isCountConversion = fromUnit === 'each' || toUnit === 'each';
  const prepResolution = resolveMeasurementPreparation(
    finalCanonical,
    ingredient.preparation,
    ingredient.pieceDescriptor,
    isCountConversion,
  );
  if (!prepResolution.ok) {
    return { status: 'unresolved', reason: prepResolution.reason };
  }

  const measurementConvention = input.measurementConvention ?? MEASUREMENT_CONVENTION;
  const key: IngredientConversionKey = {
    countryCode,
    canonicalIngredient: finalCanonical,
    preparation: prepResolution.preparation,
    fromUnit,
    toUnit,
    measurementConvention,
  };

  const preClarificationCanonical = normalizeCanonicalToken(ingredient.canonicalIngredient);
  const freshEstimate = evaluateFreshEstimate({
    key,
    sourceBaseAmount,
    ingredient,
    preClarificationCanonical,
    preClarificationPreparation: prepResolution.preparation,
  });

  return {
    status: 'needs_conversion',
    key,
    sourceBaseAmount,
    freshEstimate,
  };
}
