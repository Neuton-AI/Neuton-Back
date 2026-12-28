import type { ExtractedLineItem } from '../gemini.js';
import type { PriceResult } from './product-search.js';

export type BaseUnits = keyof typeof CONVERSION;

export const VOLUME_UNIT_ML = {
  ml: 1,
  l: 1000,
  tsp: 4.92892,
  tbsp: 14.7868,
  cup: 236.588,
} as const;

const CONVERSION = {
  g: { mg: 0.001, g: 1, kg: 1000, oz: 28.3495, lb: 453.592 },
  ml: VOLUME_UNIT_ML,
  each: { each: 1, dozen: 12 },
};

const HEBREW_MASS_REGEX = {
  g: /(?:^|\s)(?:גרם|גרמ(?:ים)?|ג[״"']?),?(?!\p{L})/u,
  kg: /(?:^|\s)(?:קילוגרם|קילוגרמ(?:ים)?|ק["'״]?ג),?(?!\p{L})/u,
  mg: /(?:^|\s)(?:מיליגרם|מיליגרמ(?:ים)?|מ["'״]?ג),?(?!\p{L})/u,
};

const HEBREW_VOLUME_REGEX = {
  ml: /(?:^|\s)(?:מיליליטר(?:ים)?|מ["'י]?ל|סמ"ק|מל),?(?!\p{L})/u,
  l: /(?:^|\s)(?:ליטר(?:ים)?|ל),?(?!\p{L})/u,
  tsp: /(?:^|\s)(?:כפית|כפיות),?(?!\p{L})/u,
  tbsp: /(?:^|\s)(?:כף|כפות),?(?!\p{L})/u,
  cup: /(?:^|\s)(?:כוס|כוסות),?(?!\p{L})/u,
};

const HEBREW_EACH_REGEX = {
  each: /(?:^|\s)(?:יחיד(?:ה|ות)|יחד(?:ה|ות)|מארז(?:ים)?|יח['״"]?)[,]?(?!\p{L})/u,
};

const ENGLISH_MASS_REGEX = {
  g: /(?:^|\s)(?:g|gr|grams?)\.?,?(?![\p{L}\d])/iu,
  kg: /(?:^|\s)(?:kg|kgs|kilograms?)\.?,?(?![\p{L}\d])/iu,
  mg: /(?:^|\s)(?:mg|milligrams?)\.?,?(?![\p{L}\d])/iu,
  oz: /(?:^|\s)(?:oz|ounces?)\.?,?(?![\p{L}\d])/iu,
  lb: /(?:^|\s)(?:lbs?|pounds?)\.?,?(?![\p{L}\d])/iu,
};

const ENGLISH_VOLUME_REGEX = {
  ml: /(?:^|\s)(?:ml|millilit(?:er|re)s?)\.?,?(?![\p{L}\d])/iu,
  l: /(?:^|\s)(?:l|lit(?:er|re)s?)\.?,?(?![\p{L}\d])/iu,
  tsp: /(?:^|\s)(?:tsp|tsps|teaspoons?)\.?,?(?![\p{L}\d])/iu,
  tbsp: /(?:^|\s)(?:tbsp|tbsps|tbs|tablespoons?)\.?,?(?![\p{L}\d])/iu,
  cup: /(?:^|\s)cups?\.?,?(?![\p{L}\d])/iu,
};

const ENGLISH_EACH_REGEX = {
  each: /(?:^|\s)(?:each|ea|units?|pieces?|pcs?)\.?,?(?![\p{L}\d])/iu,
  dozen: /(?:^|\s)(?:dozens?|doz)\.?,?(?![\p{L}\d])/iu,
};

function addEnglishRegexes(
  hebrew: Record<string, RegExp>,
  english: Record<string, RegExp>,
) {
  const combined = { ...hebrew };
  for (const [unit, regex] of Object.entries(english)) {
    combined[unit] = hebrew[unit]
      ? new RegExp(`${hebrew[unit].source}|${regex.source}`, 'iu')
      : regex;
  }
  return combined;
}

const MASS_REGEX = addEnglishRegexes(HEBREW_MASS_REGEX, ENGLISH_MASS_REGEX);
const VOLUME_REGEX = addEnglishRegexes(
  HEBREW_VOLUME_REGEX,
  ENGLISH_VOLUME_REGEX,
);
const EACH_REGEX = addEnglishRegexes(HEBREW_EACH_REGEX, ENGLISH_EACH_REGEX);

const measuresRegexes = {
  mass: MASS_REGEX,
  volume: VOLUME_REGEX,
  each: EACH_REGEX,
};

const BASE_UNIT = { mass: 'g', volume: 'ml', each: 'each' } as const;

export const getBaseAndCurrentUnit = (input: string) => {
  const categories = ['mass', 'volume', 'each'] as const;

  for (const category of categories) {
    for (const [unit, regex] of Object.entries(measuresRegexes[category])) {
      if (regex.test(input)) {
        return { current: unit, base: BASE_UNIT[category] };
      }
    }
  }

  return { current: input, base: null };
};

const getScoredUnits = (
  itemEnrichment: PriceResult[],
  item: ExtractedLineItem,
) => {
  const scoredUnits: {
    base: Record<string, number>;
    current: Record<string, number>;
  } = {
    base: {},
    current: {},
  };

  const recordScore = (
    found: { current: string; base: string | null } | null,
  ) => {
    if (!found) return;
    if (found.base) {
      scoredUnits.base[found.base] = (scoredUnits.base[found.base] || 0) + 1;
    }
    if (found.current) {
      scoredUnits.current[found.current] =
        (scoredUnits.current[found.current] || 0) + 1;
    }
  };

  if (item.srcUnit) {
    recordScore(getBaseAndCurrentUnit(item.srcUnit));
  }
  if (item.baseUnit) {
    recordScore(getBaseAndCurrentUnit(item.baseUnit));
  }
  for (const enrichmentItem of itemEnrichment) {
    if (enrichmentItem.unitQty) {
      recordScore(getBaseAndCurrentUnit(enrichmentItem.unitQty));
    }
  }

  const getMaxEntry = (record: Record<string, number>): string | null => {
    return Object.entries(record).sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
  };

  const maxBase = getMaxEntry(scoredUnits.base);
  const maxCurrent = getMaxEntry(scoredUnits.current);

  return { base: maxBase, current: maxCurrent };
};

const setSrcUnitAmount = (
  enrichedList: {
    item: ExtractedLineItem;
    itemEnrichment: PriceResult[] | null;
  }[],
) => {
  return enrichedList.map(({ item, itemEnrichment }) => {
    const amount = Number(itemEnrichment?.[0]?.quantity);
    item.srcUnitAmount = Number.isFinite(amount) && amount > 0 ? amount : null;
    return { item, itemEnrichment };
  });
};

export const setUnitsData = (
  enrichedList: {
    item: ExtractedLineItem;
    itemEnrichment: PriceResult[] | null;
  }[],
) => {
  enrichedList.map(({ item, itemEnrichment }) => {
    let foundUnits:
      | ReturnType<typeof getBaseAndCurrentUnit>
      | ReturnType<typeof getScoredUnits>
      | null;
    const firstMatch = itemEnrichment?.at(0);
    if (itemEnrichment && firstMatch) {
      foundUnits = item.isSkuEnriched
        ? getBaseAndCurrentUnit(firstMatch.unitQty ?? '')
        : getScoredUnits(itemEnrichment, item);
    } else {
      foundUnits = item.srcUnit ? getBaseAndCurrentUnit(item.srcUnit) : null;
    }
    const base = foundUnits?.base;
    item.baseUnit =
      base === 'g' || base === 'ml' || base === 'each' ? base : null;
    item.srcUnit = foundUnits?.current ?? item.srcUnit;
    return { item, itemEnrichment };
  });
  const listWithAmounts = setSrcUnitAmount(enrichedList);
  listWithAmounts.forEach(({ item }) => {
    convertSrcAmountToBase(item);
  });
  return listWithAmounts;
};

export const convertSrcAmountToBase = <
  T extends Pick<
    ExtractedLineItem,
    'srcUnit' | 'srcUnitAmount' | 'baseUnit' | 'baseUnitAmount'
  >,
>(
  item: T,
): T => {
  const { srcUnit, srcUnitAmount, baseUnit } = item;
  if (!srcUnit || !srcUnitAmount || !baseUnit) return item;
  const conversions: Record<string, number> = CONVERSION[baseUnit];
  const ratio = conversions[srcUnit] ?? null;
  item.baseUnitAmount = ratio ? srcUnitAmount * ratio : null;
  return item;
};
