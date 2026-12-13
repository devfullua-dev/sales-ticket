import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { formatMoney } from '@tickets/shared';
import en from '../../messages/en.json';
import pl from '../../messages/pl.json';
import uk from '../../messages/uk.json';

const NBSP = /[\u00a0\u202f]/g;
const plain = (s: string) => s.replace(NBSP, ' ');

describe('money by locale', () => {
  it('formats kopecks as hryvnias with locale separators', () => {
    expect(plain(formatMoney(123450, 'uk'))).toBe('1 234,50 ₴');
    expect(plain(formatMoney(123450, 'pl'))).toBe('1 234,50 ₴');
    expect(plain(formatMoney(123450, 'en'))).toMatch(/1,234\.50/);
    expect(plain(formatMoney(0, 'uk'))).toBe('0,00 ₴');
  });
});

describe('plurals by locale', () => {
  const cases: [string, typeof uk, Record<number, string>][] = [
    ['uk', uk, { 1: '1 квиток', 3: '3 квитки', 5: '5 квитків', 21: '21 квиток', 22: '22 квитки', 11: '11 квитків' }],
    ['en', en, { 1: '1 ticket', 3: '3 tickets', 5: '5 tickets' }],
    ['pl', pl, { 1: '1 bilet', 3: '3 bilety', 5: '5 biletów', 22: '22 bilety', 12: '12 biletów' }],
  ];
  for (const [locale, messages, expected] of cases) {
    it(`${locale}: ticket counts`, () => {
      const t = createTranslator({ locale, messages, namespace: 'order' });
      for (const [n, text] of Object.entries(expected)) expect(plain(t('items', { count: Number(n) }))).toBe(text);
    });
  }

  it('every locale has the same message keys', () => {
    const keys = (o: object, p = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && v ? keys(v as object, `${p}${k}.`) : [`${p}${k}`]));
    const base = keys(uk).sort();
    expect(keys(en).sort()).toEqual(base);
    expect(keys(pl).sort()).toEqual(base);
  });
});
