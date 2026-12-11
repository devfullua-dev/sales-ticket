/** Money is always an integer number of kopecks (1 ₴ = 100 kop). */
export type Kop = number;

export function assertKop(value: number): Kop {
  if (!Number.isSafeInteger(value)) throw new Error(`Money must be an integer number of kopecks, got ${value}`);
  return value;
}

const LOCALE_TAGS: Record<string, string> = { uk: 'uk-UA', en: 'en-GB', pl: 'pl-PL' };

/**
 * Formats kopecks as hryvnia: `1 234,50 ₴` for uk/pl, `₴1,234.50` for en.
 * The symbol is always ₴ (assignment requirement), digits/separators follow the locale.
 */
export function formatMoney(kop: Kop, locale: string): string {
  const tag = LOCALE_TAGS[locale] ?? locale;
  const number = new Intl.NumberFormat(tag, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: 'always',
  }).format(kop / 100);
  return locale === 'en' ? `₴${number}` : `${number} ₴`;
}

/** Percentage of an amount, rounded down to a whole kopeck. */
export function percentFloor(amount: Kop, percent: number): Kop {
  return Math.floor((amount * percent) / 100);
}

/** Percentage of an amount, rounded half up to a whole kopeck. */
export function percentRound(amount: Kop, percent: number): Kop {
  return Math.round((amount * percent) / 100);
}
