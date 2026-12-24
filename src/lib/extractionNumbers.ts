const currency = /^(?:\p{Sc}\s*|[A-Z]{3}\s+)|(?:\s*\p{Sc}|\s+[A-Z]{3})$/gu;

export function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  const text = value.trim().replace(currency, '');
  const fractionText = text.replace(/(\d)(?=[¼-¾⅐-⅞])/gu, '$1 ').normalize('NFKC');
  const fraction = /^([+-]?)(?:(\d+)\s+)?(\d+)\s*[/⁄]\s*(\d+)$/.exec(fractionText);
  if (fraction) {
    const [, sign, whole, numerator, denominator] = fraction;
    const amount = Number(whole ?? 0) + Number(numerator) / Number(denominator);
    if (!Number.isFinite(amount)) return null;
    return sign === '-' ? -amount : amount;
  }

  let decimal = text;
  if (/^[+-]?\d{1,3}(?:,\d{3})+\.\d+$/.test(text) || /^[+-]?\d{1,3}(?:,\d{3}){2,}$/.test(text)) {
    decimal = text.replaceAll(',', '');
  } else if (/^[+-]?\d{1,3}(?:\.\d{3})+,\d+$/.test(text)) {
    decimal = text.replaceAll('.', '').replace(',', '.');
  } else if (/^[+-]?\d+,\d+$/.test(text)) {
    if (/^[+-]?[1-9]\d{0,2},\d{3}$/.test(text)) return null;
    decimal = text.replace(',', '.');
  }

  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(decimal)) return null;
  const number = Number(decimal);
  return Number.isFinite(number) ? number : null;
}

export function originalQuantity(value: unknown, quantity: number | null) {
  if (quantity !== null || typeof value !== 'string' || !value.trim()) return {};
  return { ocrQuantityText: value };
}
