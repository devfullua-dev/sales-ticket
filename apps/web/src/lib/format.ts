'use client';
import { useFormatter, useLocale } from 'next-intl';
import { formatMoney } from '@tickets/shared';

export function useMoney(): (kop: number) => string {
  const locale = useLocale();
  return (kop) => formatMoney(kop, locale);
}

export function useDate(): (iso: string, style?: 'full' | 'short' | 'time') => string {
  const f = useFormatter();
  return (iso, style = 'full') => {
    const d = new Date(iso);
    if (style === 'time') return f.dateTime(d, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (style === 'short') return f.dateTime(d, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return f.dateTime(d, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
}
