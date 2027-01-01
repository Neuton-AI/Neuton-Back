import { GoogleGenAI, type Part } from '@google/genai';
import type { MediaKind } from '../db/schema/enums.js';
import { env } from '../env.js';
import { isSupportedCurrency } from '../modules/shops/contracts.js';
import {
  activeServiceLogger,
  type DependencyResultMetadata,
  extractMeasuredTokens,
  observeDependencyCall,
} from '../telemetry/dependency.js';
import { recordProcessingFallback } from '../telemetry/processing.js';
import { asNumber } from './extractionNumbers.js';
import {
  ExtractionTimeoutError,
  isPermanentError,
  isUnknownModelError,
} from './jobErrors.js';
import type { LogContext } from './logger/types.js';
import { stripControlChars, stripHtml } from './safeText.js';
import { type BaseUnits, VOLUME_UNIT_ML } from './supermarket/conversion.js';

export { asNumber } from './extractionNumbers.js';

const MODELS = env.GEMINI_MODELS.split(',')
  .map((m) => m.trim())
  .filter(Boolean);

if (MODELS.length === 0) {
  throw new Error('GEMINI_MODELS resolved to an empty model list');
}

export interface ExtractedLineItem {
  rawName: string;
  rawMaterialName: string;
  rawSku: string | null;
  isSkuEnriched: boolean;
  quantity: number | null;
  rawSrcUnit: string | null;
  srcUnit: string | null;
  srcUnitAmount: number | null;
  baseUnit: BaseUnits | null;
  baseUnitAmount: number | null;
  unitPrice: number | null;
  totalPrice: number | null;
  confidence: number | null;
}

export interface ReceiptExtraction {
  merchantName: string | null;
  receiptDate: string | null;
  totalAmount: number | null;
  taxAmount: number | null;
  currency: string | null;
  items: ExtractedLineItem[];
}

interface RecipeEstimatedEquivalents {
  g?: number;
  ml?: number;
  each?: number;
}

export interface RecipeIngredient {
  extractedName: string;
  rawMaterialName: string;
  quantity: number | null;
  rawSrcUnit: string | null;
  baseUnit: string | null;
  baseUnitAmount: number | null;
  canonicalIngredient?: string | null;
  preparation?: string | null;
  pieceDescriptor?: string | null;
  estimateAssumedIngredient?: string | null;
  estimateAssumedPreparation?: string | null;
  estimatedEquivalents?: RecipeEstimatedEquivalents | null;
}

export interface RecipeExtraction {
  name: string | null;
  description: string | null;
  prepTimeMinutes: number | null;
  yieldQuantity: number | null;
  yieldUnit: string | null;
  allergens: string[];
  steps: { stepNumber: number; instruction: string }[];
  ingredients: RecipeIngredient[];
  modelVersion?: string | null;
}

const RECEIPT_SCHEMA = `{
  "type": "object",
  "properties": {
    "merchantName": { "type": "string" },
    "merchantAddress": { "type": "string", "description": "Full store address or city or street" },
    "receiptDate": { "type": "string", "description": "ISO date YYYY-MM-DD" },
    "totalAmount": { "type": "number" },
    "paymentMethod": { "type": "string" },
    "taxAmount": { "type": "number" },
    "currency": { "type": "string", "description": "ISO 4217, 3 letters" },
    "items": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "rawName": { "type": "string", "description": "The name of the item as it appears on the receipt" },
          "rawMaterialName": { "type": "string", "description": "The name of the raw material the item is made of" },
          "rawSku": {"type": "string", "description": "The SKU or barcode of the item(item UID)"},
          "quantity": { "type": "number" },
          "rawSrcUnit": { "type": "string", "description": "The unit of measure of the item(g, kg, lb, oz, piece, etc)" },
          "totalPrice": { "type": "number" },
          "confidence": { "type": "number" }
        },
        "required": ["rawName", "rawMaterialName", "rawSku", "quantity", "rawSrcUnit", "totalPrice", "confidence"]
      }
    }
  },
  "required": ["items", "receiptDate", "merchantName", "totalAmount", "taxAmount", "currency"]
}`;

export const RECIPE_SCHEMA = `{
  "type": "object",
  "properties": {
    "name": { "type": "string" },
    "description": { "type": "string" },
    "prepTimeMinutes": { "type": "number" },
    "yieldQuantity": { "type": "number" },
    "yieldUnit": { "type": "string" },
    "allergens": { "type": "array", "items": { "type": "string" } },
    "steps": {
      "type": "array", 
      "items": { 
        "type": "object", 
        "properties": {
          "stepNumber": { "type": "integer", "description": "The step number" },
          "instruction": { "type": "string", "description": "The instruction for the step" }
        },  
        "required": ["stepNumber", "instruction"]
      } 
    },
    "ingredients": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "extractedName": { "type": "string", "description": "The name of the ingredient as it appears on the recipe" },
          "rawMaterialName": { "type": "string", "description": "The name of the raw material the ingredient is made of" },
          "quantity": { "type": "number" },
          "rawSrcUnit": { "type": "string", "description": "The unit of measure of the ingredient(g, kg, lb, oz, piece, etc)" },
          "canonicalIngredient": { "type": "string", "description": "Optional normalized English canonical ingredient identity (e.g. all_purpose_flour, almond_flour, yellow_onion)" },
          "preparation": { "type": "string", "description": "Optional normalized English form at time of measurement (e.g. standard, sifted, packed, chopped, cooked)" },
          "pieceDescriptor": { "type": "string", "description": "Optional normalized English piece or portion descriptor for counted items (e.g. medium, large, clove, head)" },
          "estimateAssumedIngredient": { "type": "string", "description": "Optional normalized English canonical ingredient identity assumed for estimatedEquivalents" },
          "estimateAssumedPreparation": { "type": "string", "description": "Optional normalized English preparation assumed for estimatedEquivalents" },
          "estimatedEquivalents": {
            "type": "object",
            "description": "At least one positive whole-line equivalent in another base unit. Prefer printed equivalents, otherwise give the best estimate for the ingredient and its measured form. Omit inapplicable units.",
            "minProperties": "1",
            "properties": {
              "g": { "type": "number", "description": "Total grams for a line measured by volume or by count" },
              "ml": { "type": "number", "description": "Total milliliters for a line measured by weight or by count" },
              "each": { "type": "number", "description": "Total pieces for a line measured by weight or volume, when the piece is identifiable" }
            }
          }
        },
        "required": ["extractedName", "rawMaterialName", "quantity", "rawSrcUnit", "estimatedEquivalents"]
      }
    }
  },
  "required": ["name", "ingredients", "steps", "prepTimeMinutes","yieldQuantity", "yieldUnit", "allergens"]
}`;

const EXTRACT_RECEIPT_PROMPT = `Extract this shopping receipt.
Return all numeric fields as JSON numbers using a decimal point. Convert fractions and mixed numbers to decimals (for example, 1/2 or ½ becomes 0.5, and 1 1/2 becomes 1.5).
Return all the data in the receipt that we need in our response schema.
the rawMaterialName is the raw material the item is made of without any additional words, no units no weigths or any additional information.
for example: "Butter unsalted sweet" becomes "Butter", "Ribeye 15% fat seasoned" becomes "Ribeye". 
Use null for anything you cannot read. Never invent values.`;

export const EXTRACT_RECIPE_PROMPT = `Extract the recipe data from the provided document, all the ingredients, amounts and steps to make.
Return all numeric fields as JSON numbers using a decimal point. Convert fractions and mixed numbers to decimals (for example, 1/2 or ½ becomes 0.5, and 1 1/2 becomes 1.5).
For each ingredient we extract we need to clear it for search in supermaket apis, we need to standartize the ingredient name - this will be our rawMaterialName.
the rawMaterialName is the raw material the item is made of without any additional words, no ambiguity no units no weigths or any additional information.
for example: "Butter unsalted sweet" becomes "Butter", "Ribeye 15% fat seasoned" becomes "Ribeye", "chocolate chips 28% unsweetened or chopped chocolate" becomes "chocolate chips". 
Keep extractedName and rawMaterialName in the recipe's original language for display and product search.
When the recipe gives a primary measurement and an alternative in parentheses, keep the primary quantity and rawSrcUnit (e.g., 1 cup). Put the alternative in estimatedEquivalents.
Provide normalized English conversion fields for each identifiable ingredient:
- canonicalIngredient: normalized English canonical ingredient name in snake_case, normalizing clear synonyms (e.g., plain flour / all-purpose flour -> all_purpose_flour) while keeping distinct ingredients separate (e.g., almond_flour, whole_wheat_flour).
- preparation: normalized English form at the time of measurement (e.g., sifted for "1 cup sifted flour", standard for "1 cup flour, then sift", chopped for "1 cup chopped almonds", standard for "1 cup almonds, then chop", packed for "1 cup packed brown sugar", cooked for "1 cup cooked rice"). Use standard when no special preparation applies at measurement time.
- pieceDescriptor: explicit normalized English size or portion descriptor for counted pieces (e.g., medium, large, clove, head), omitted or null when unspecified or not a counted piece.
- estimatedEquivalents: provide at least one positive numeric equivalent for the ENTIRE ingredient line. Copy a printed equivalent exactly (e.g., "1 cup (200 g) white sugar" gives {"g":200}). Otherwise use typical density for the ingredient in its measured form to estimate grams for a volume line or milliliters for a weight line. For counted ingredients, estimate the total grams or milliliters from a typical piece. Include each only for an identifiable piece when converting from weight or volume. Omit the source base unit and inapplicable units. Never return an empty object, null, or zero as a substitute for an estimate. Use these exact volume ratios: 1 cup = ${VOLUME_UNIT_ML.cup} ml, 1 tbsp = ${VOLUME_UNIT_ML.tbsp} ml, 1 tsp = ${VOLUME_UNIT_ML.tsp} ml.
- estimateAssumedIngredient and estimateAssumedPreparation: the exact normalized English ingredient and preparation assumed for estimatedEquivalents.
Do not invent source measurements or other recipe details. The equivalents above are estimates unless printed in the recipe.
`;

const PROMPTS: Record<MediaKind, { instruction: string; schema: string }> = {
  receipt: {
    instruction: EXTRACT_RECEIPT_PROMPT,
    schema: RECEIPT_SCHEMA,
  },
  recipe: {
    instruction: EXTRACT_RECIPE_PROMPT,
    schema: RECIPE_SCHEMA,
  },
};

const client = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

function extractionNumberReader(
  kind: 'receipt' | 'recipe',
  context?: LogContext,
) {
  const logger = activeServiceLogger().child({ ...context, kind });
  return (value: unknown, field: string): number | null => {
    const number = asNumber(value);
    if (
      typeof value === 'string' &&
      number !== null &&
      value !== String(number)
    ) {
      logger.info(
        {
          event: 'extraction_number_normalized',
          field,
          before: value,
          after: number,
        },
        'OCR numeric text normalized',
      );
    }
    return number;
  };
}

const MAX_RECEIPT_ITEMS = 500;
const MAX_RECIPE_INGREDIENTS = 200;
const MAX_RECIPE_STEPS = 100;
const MAX_RECIPE_ALLERGENS = 20;
const MAX_QUANTITY_12_3 = 999_999_999.999;
const MAX_UNIT_PRICE_12_4 = 99_999_999.9999;
const MAX_MONEY_12_2 = 9_999_999_999.99;
const MAX_BASE_UNIT_AMOUNT = 999_999_999_999.999;
const MAX_PREP_TIME_MINUTES = 10_000;
const MAX_YIELD_QUANTITY = 100_000;

function asString(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = stripControlChars(stripHtml(value)).trim();
  if (cleaned.length === 0) return null;
  const truncated = cleaned.slice(0, maxLength).trim();
  return truncated.length > 0 ? truncated : null;
}

function asIsoDate(value: unknown): string | null {
  const text = asString(value, 10);
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [yearPart, monthPart, dayPart] = text.split('-');
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return text;
}

function asSupportedCurrency(value: unknown): string | null {
  const code = asString(value, 16);
  if (!code) return null;
  const upper = code.toUpperCase();
  if (upper.length !== 3 || !isSupportedCurrency(upper)) return null;
  return upper;
}

function asNonNegativeBounded(
  value: number | null,
  max: number,
): number | null {
  if (value === null || !Number.isFinite(value) || value < 0 || value > max) {
    return null;
  }
  return value;
}

function asPositiveBounded(value: number | null, max: number): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0 || value > max) {
    return null;
  }
  return value;
}

function asConfidence(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0 || value > 1) {
    return null;
  }
  return value;
}

function asPrepTimeMinutes(value: number | null): number | null {
  if (
    value === null ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_PREP_TIME_MINUTES
  ) {
    return null;
  }
  return Math.round(value);
}

function parseJson(text: string): unknown {
  const cleaned = text
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function extractionObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected an extraction object');
  }
  return Object.fromEntries(Object.entries(value));
}

function extractionItems(
  value: unknown,
  optional = false,
): Record<string, unknown>[] {
  if (optional && value == null) return [];
  if (!Array.isArray(value)) throw new Error('Expected an extraction array');
  return value.map(extractionObject);
}

function asBaseUnit(value: unknown): BaseUnits | null {
  return value === 'g' || value === 'ml' || value === 'each' ? value : null;
}

function parseEstimatedEquivalents(
  value: unknown,
  field: string,
  readNumber: ReturnType<typeof extractionNumberReader>,
): RecipeEstimatedEquivalents | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const raw = extractionObject(value);
  const equivalents: RecipeEstimatedEquivalents = {};
  for (const unit of ['g', 'ml', 'each'] as const) {
    const amount = asPositiveBounded(
      readNumber(raw[unit], `${field}.${unit}`),
      MAX_BASE_UNIT_AMOUNT,
    );
    if (amount !== null) equivalents[unit] = amount;
  }

  return Object.keys(equivalents).length > 0 ? equivalents : null;
}

class UnusableResponseError extends Error {
  readonly model: string;
  readonly reason: string;

  constructor(model: string, reason: string) {
    super(`model ${model} ${reason}`);
    this.name = 'UnusableResponseError';
    this.model = model;
    this.reason = reason;
  }
}

export async function walkModels<T>(
  models: readonly string[],
  call: (
    model: string,
    recordMetadata: (meta: DependencyResultMetadata) => void,
  ) => Promise<T>,
  context: LogContext = {},
  signal?: AbortSignal,
  operation: 'receipt.extract' | 'recipe.extract' = 'receipt.extract',
): Promise<T> {
  let lastError: unknown;
  let everyFailureWasUnknownModel = true;

  for (const [index, model] of models.entries()) {
    signal?.throwIfAborted();
    const attempt = index + 1;
    try {
      const result = await observeDependencyCall(
        {
          dependency: 'document_extraction',
          provider: 'google',
          operation,
          attempt,
          technology: 'generative_ai',
          model,
          fallback: attempt > 1,
          context,
        },
        async (recordMetadata) => {
          const value = await call(model, recordMetadata);
          signal?.throwIfAborted();
          return value;
        },
      );
      if (attempt > 1) recordProcessingFallback();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      const fatal = isPermanentError(error);
      if (fatal) throw error;

      lastError = error;
      if (!isUnknownModelError(error)) everyFailureWasUnknownModel = false;
    }
  }

  if (everyFailureWasUnknownModel) {
    throw new Error(
      `No available vision model. Tried and rejected as unavailable: ${[...models].join(', ')}. Update GEMINI_MODELS.`,
    );
  }
  throw lastError;
}

async function runStructured<T>(
  kind: MediaKind,
  parts: Part[],
  normalize: (value: unknown, modelVersion: string) => T,
  context?: LogContext,
): Promise<T> {
  const { instruction, schema } = PROMPTS[kind];
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = new ExtractionTimeoutError(env.EXTRACTION_TIMEOUT_MS);
  const timer = setTimeout(() => {
    controller.abort(timeout);
  }, env.EXTRACTION_TIMEOUT_MS);
  try {
    return await walkModels(
      MODELS,
      async (model, recordMetadata) => {
        const response = await client.models.generateContent({
          model,
          contents: [
            { role: 'user', parts: [...parts, { text: instruction }] },
          ],
          config: {
            abortSignal: signal,
            responseMimeType: 'application/json',
            responseSchema: extractionObject(JSON.parse(schema)),
            temperature: 0.1,
          },
        });
        recordMetadata(extractMeasuredTokens('google', response));

        const text = response.text;
        if (!text) throw new UnusableResponseError(model, 'returned no text');
        try {
          return normalize(parseJson(text), model);
        } catch (error) {
          if (error instanceof UnusableResponseError) throw error;
          throw new UnusableResponseError(
            model,
            'returned invalid extraction JSON',
          );
        }
      },
      context,
      signal,
      kind === 'receipt' ? 'receipt.extract' : 'recipe.extract',
    );
  } finally {
    clearTimeout(timer);
  }
}

export interface DocumentInput {
  mimeType: string;
  data: string;
  sources?: { mimeType: string; data: string }[];
}

export const MULTI_SOURCE_INSTRUCTION =
  'These ordered sources form ONE document. Read every source in the given order, preserving the internal page order of each PDF. Include content from later sources in the single combined result. Adjacent photos may overlap: remove only the same physical line visible again in the overlapping region. Preserve legitimate repeated items, ingredient lines and steps at distinct document positions; never deduplicate by name, SKU or matching amounts alone.';

export function documentParts(input: DocumentInput): Part[] {
  const sources = input.sources ?? [
    { mimeType: input.mimeType, data: input.data },
  ];
  if (sources.length === 1) return [{ inlineData: sources[0] }];
  return [
    { text: MULTI_SOURCE_INSTRUCTION },
    ...sources.flatMap((source, index) => [
      { text: `Document source ${index + 1} of ${sources.length}` },
      { inlineData: source },
    ]),
  ];
}

export async function extractReceipt(
  inlineData: DocumentInput,
  context?: LogContext,
): Promise<ReceiptExtraction | null> {
  return runStructured(
    'receipt',
    documentParts(inlineData),
    (value) => parseReceiptExtraction(value, context),
    context,
  );
}

export function parseReceiptExtraction(
  value: unknown,
  context?: LogContext,
): ReceiptExtraction {
  const raw = extractionObject(value);
  const readNumber = extractionNumberReader('receipt', context);
  const items = extractionItems(raw.items).slice(0, MAX_RECEIPT_ITEMS);
  return {
    merchantName: asString(raw.merchantName, 200),
    receiptDate: asIsoDate(raw.receiptDate),
    totalAmount: asNonNegativeBounded(
      readNumber(raw.totalAmount, 'totalAmount'),
      MAX_MONEY_12_2,
    ),
    taxAmount: asNonNegativeBounded(
      readNumber(raw.taxAmount, 'taxAmount'),
      MAX_MONEY_12_2,
    ),
    currency: asSupportedCurrency(raw.currency),
    items: items.map((item, index) => {
      const field = `items[${index}]`;
      const quantity = asNonNegativeBounded(
        readNumber(item.quantity, `${field}.quantity`),
        MAX_QUANTITY_12_3,
      );
      const totalPrice = asNonNegativeBounded(
        readNumber(item.totalPrice, `${field}.totalPrice`),
        MAX_MONEY_12_2,
      );
      const ratio =
        quantity !== null && quantity > 0 && totalPrice !== null
          ? totalPrice / quantity
          : null;
      const unitPrice =
        ratio !== null && Number.isFinite(ratio)
          ? asNonNegativeBounded(+ratio.toFixed(2), MAX_UNIT_PRICE_12_4)
          : null;
      return {
        rawName: asString(item.rawName, 200) ?? 'Unknown item',
        rawMaterialName: asString(item.rawMaterialName, 160) ?? 'Unknown item',
        quantity,
        rawSrcUnit: asString(item.rawSrcUnit, 24),
        srcUnit: asString(item.srcUnit, 20),
        srcUnitAmount: asNonNegativeBounded(
          readNumber(item.srcUnitAmount, `${field}.srcUnitAmount`),
          MAX_QUANTITY_12_3,
        ),
        baseUnit: asBaseUnit(item.baseUnit),
        baseUnitAmount: asNonNegativeBounded(
          readNumber(item.baseUnitAmount, `${field}.baseUnitAmount`),
          MAX_QUANTITY_12_3,
        ),
        rawSku: asString(item.rawSku, 120),
        unitPrice,
        isSkuEnriched: false,
        totalPrice,
        confidence: asConfidence(
          readNumber(item.confidence, `${field}.confidence`),
        ),
      };
    }),
  };
}

function parseRecipeSteps(value: unknown): RecipeExtraction['steps'] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry, index) => {
      const step =
        entry !== null && typeof entry === 'object' && !Array.isArray(entry)
          ? extractionObject(entry)
          : {};
      return {
        stepNumber: index + 1,
        instruction: asString(step.instruction, 2_000) ?? '',
      };
    })
    .filter((step) => step.instruction.length > 0)
    .slice(0, MAX_RECIPE_STEPS)
    .map((step, index) => ({ ...step, stepNumber: index + 1 }));
}

export async function extractRecipe(
  inlineData: DocumentInput,
  context?: LogContext,
): Promise<RecipeExtraction | null> {
  return runStructured(
    'recipe',
    documentParts(inlineData),
    (value, modelVersion) => {
      const recipe = parseRecipeExtraction(value, context);
      if (
        recipe.ingredients.some((ingredient) => ingredient.quantity === null)
      ) {
        throw new UnusableResponseError(
          modelVersion,
          'returned a recipe ingredient without a numeric quantity',
        );
      }
      if (
        recipe.ingredients.some(
          (ingredient) => !ingredient.estimatedEquivalents,
        )
      ) {
        throw new UnusableResponseError(
          modelVersion,
          'returned a recipe ingredient without a positive equivalent',
        );
      }
      return { ...recipe, modelVersion };
    },
    context,
  );
}

export function parseRecipeExtraction(
  value: unknown,
  context?: LogContext,
): RecipeExtraction {
  const raw = extractionObject(value);
  const readNumber = extractionNumberReader('recipe', context);
  const ingredients = extractionItems(raw.ingredients, true).slice(
    0,
    MAX_RECIPE_INGREDIENTS,
  );
  if (raw.steps != null) extractionItems(raw.steps);
  return {
    name: asString(raw.name, 160),
    description: asString(raw.description, 2_000),
    prepTimeMinutes: asPrepTimeMinutes(
      readNumber(raw.prepTimeMinutes, 'prepTimeMinutes'),
    ),
    yieldQuantity: asPositiveBounded(
      readNumber(raw.yieldQuantity, 'yieldQuantity'),
      MAX_YIELD_QUANTITY,
    ),
    yieldUnit: asString(raw.yieldUnit, 24),
    allergens: Array.isArray(raw.allergens)
      ? raw.allergens
          .flatMap((entry) => {
            const allergen = asString(entry, 40);
            return allergen ? [allergen] : [];
          })
          .slice(0, MAX_RECIPE_ALLERGENS)
      : [],
    steps: parseRecipeSteps(raw.steps),
    ingredients: ingredients.map((item, index) => {
      const field = `ingredients[${index}]`;
      const quantity = asPositiveBounded(
        readNumber(item.quantity, `${field}.quantity`),
        MAX_QUANTITY_12_3,
      );
      const ingredient: RecipeIngredient = {
        extractedName:
          asString(item.extractedName, 160) ?? 'Unknown ingredient',
        rawMaterialName:
          asString(item.rawMaterialName, 160) ?? 'Unknown material',
        quantity,
        rawSrcUnit: asString(item.rawSrcUnit, 24),
        baseUnit: null,
        baseUnitAmount: null,
      };
      const canonicalIngredient = asString(item.canonicalIngredient, 160);
      const preparation = asString(item.preparation, 160);
      const pieceDescriptor = asString(item.pieceDescriptor, 160);
      const estimateAssumedIngredient = asString(
        item.estimateAssumedIngredient,
        160,
      );
      const estimateAssumedPreparation = asString(
        item.estimateAssumedPreparation,
        160,
      );
      const estimatedEquivalents = parseEstimatedEquivalents(
        item.estimatedEquivalents,
        `${field}.estimatedEquivalents`,
        readNumber,
      );

      if (canonicalIngredient !== null)
        ingredient.canonicalIngredient = canonicalIngredient;
      if (preparation !== null) ingredient.preparation = preparation;
      if (pieceDescriptor !== null)
        ingredient.pieceDescriptor = pieceDescriptor;
      if (estimateAssumedIngredient !== null) {
        ingredient.estimateAssumedIngredient = estimateAssumedIngredient;
      }
      if (estimateAssumedPreparation !== null) {
        ingredient.estimateAssumedPreparation = estimateAssumedPreparation;
      }
      if (estimatedEquivalents !== null)
        ingredient.estimatedEquivalents = estimatedEquivalents;

      return ingredient;
    }),
  };
}
