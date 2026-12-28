const currency = /^(?:\p{Sc}\s*|[A-Z]{3}\s+)|(?:\s*\p{Sc}|\s+[A-Z]{3})$/gu;

function groupedInteger(
  text: string,
  separator: string,
  minimumGroups: number,
) {
  const [first, ...rest] = text.split(separator);
  return (
    rest.length + 1 >= minimumGroups &&
    /^[+-]?\d{1,3}$/.test(first ?? '') &&
    rest.every((group) => /^\d{3}$/.test(group))
  );
}

function groupedDecimal(text: string, groups: string, decimal: string) {
  const [whole, fraction, ...extra] = text.split(decimal);
  return (
    !extra.length &&
    fraction !== undefined &&
    /^\d+$/.test(fraction) &&
    groupedInteger(whole ?? '', groups, 2)
  );
}

export function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  const text = value.trim().replace(currency, '');
  const fractionText = text
    .replace(/(\d)(?=[¼-¾⅐-⅞])/gu, '$1 ')
    .normalize('NFKC');
  const [left, right, ...extra] = fractionText.split(/[/\u2044]/u);
  const fraction =
    right === undefined || left === undefined || extra.length
      ? null
      : /^([+-]?)(?:(\d+)\s+(\d+)|(\d+))$/.exec(left.trimEnd());
  if (fraction && right !== undefined && /^\d+$/.test(right.trimStart())) {
    const [, sign, whole, mixedNumerator, simpleNumerator] = fraction;
    const numerator = mixedNumerator ?? simpleNumerator;
    const denominator = right.trimStart();
    const amount = Number(whole ?? 0) + Number(numerator) / Number(denominator);
    if (!Number.isFinite(amount)) return null;
    return sign === '-' ? -amount : amount;
  }

  let decimal = text;
  if (groupedDecimal(text, ',', '.') || groupedInteger(text, ',', 3)) {
    decimal = text.replaceAll(',', '');
  } else if (groupedDecimal(text, '.', ',')) {
    decimal = text.replaceAll('.', '').replace(',', '.');
  } else if (/^[+-]?\d+,\d+$/.test(text)) {
    if (/^[+-]?[1-9]\d{0,2},\d{3}$/.test(text)) return null;
    decimal = text.replace(',', '.');
  }

  if (!/^[+-]?(?:\d+|\d+\.\d*|\.\d+)$/.test(decimal)) return null;
  const number = Number(decimal);
  return Number.isFinite(number) ? number : null;
}
