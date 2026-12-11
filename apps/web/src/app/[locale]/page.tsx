'use client';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { CATEGORIES, SEARCH_SORTS } from '@tickets/shared';
import { api, call } from '@/api/client';
import { Badge, Button, Card, Empty, ErrorBox, Input, Select, Spinner } from '@/components/ui';
import { Link, usePathname, useRouter } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';

type Sort = (typeof SEARCH_SORTS)[number];
type Category = (typeof CATEGORIES)[number];

function SearchPage() {
  const t = useTranslations('search');
  const tc = useTranslations('categories');
  const ts = useTranslations('eventStatus');
  const money = useMoney();
  const date = useDate();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [q, setQ] = useState(sp.get('q') ?? '');

  const set = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!('page' in patch)) next.delete('page');
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };
  useEffect(() => {
    const id = setTimeout(() => (q !== (sp.get('q') ?? '') ? set({ q: q || undefined }) : undefined), 300);
    return () => clearTimeout(id);
  }, [q]);

  const toKop = (v: string | null) => (v && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) : undefined);
  const query = {
    q: sp.get('q') || undefined,
    city: sp.get('city') || undefined,
    category: (sp.get('category') || undefined) as Category | undefined,
    dateFrom: sp.get('dateFrom') ? new Date(sp.get('dateFrom')!).toISOString() : undefined,
    dateTo: sp.get('dateTo') ? new Date(`${sp.get('dateTo')}T23:59:59`).toISOString() : undefined,
    priceMin: toKop(sp.get('priceMin')),
    priceMax: toKop(sp.get('priceMax')),
    available: sp.get('available') === 'true' ? true : undefined,
    sort: (sp.get('sort') || 'date_asc') as Sort,
    page: Number(sp.get('page') ?? 1),
    pageSize: 20,
  };
  const res = useQuery({
    queryKey: ['events', query],
    queryFn: () => call(api.GET('/api/events', { params: { query } })),
    placeholderData: keepPreviousData,
  });
  const pages = res.data ? Math.max(1, Math.ceil(res.data.total / res.data.pageSize)) : 1;

  return (
    <div className="grid gap-6 lg:grid-cols-[280px_1fr]">
      <Card title={t('filters')} className="h-fit">
        <form className="space-y-3" role="search" onSubmit={(e) => e.preventDefault()}>
          <div>
            <label className="text-sm font-medium" htmlFor="q">{t('query')}</label>
            <Input id="q" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('queryPlaceholder')} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="city">{t('city')}</label>
            <Input id="city" defaultValue={sp.get('city') ?? ''} onBlur={(e) => set({ city: e.target.value || undefined })} />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="category">{t('category')}</label>
            <Select id="category" value={sp.get('category') ?? ''} onChange={(e) => set({ category: e.target.value || undefined })}>
              <option value="">{t('any')}</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{tc(c)}</option>
              ))}
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-sm font-medium" htmlFor="dateFrom">{t('dateFrom')}</label>
              <Input id="dateFrom" type="date" value={sp.get('dateFrom') ?? ''} onChange={(e) => set({ dateFrom: e.target.value || undefined })} />
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor="dateTo">{t('dateTo')}</label>
              <Input id="dateTo" type="date" value={sp.get('dateTo') ?? ''} onChange={(e) => set({ dateTo: e.target.value || undefined })} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-sm font-medium" htmlFor="priceMin">{t('priceMin')}</label>
              <Input id="priceMin" type="number" min={0} inputMode="decimal" defaultValue={sp.get('priceMin') ?? ''} onBlur={(e) => set({ priceMin: e.target.value || undefined })} />
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor="priceMax">{t('priceMax')}</label>
              <Input id="priceMax" type="number" min={0} inputMode="decimal" defaultValue={sp.get('priceMax') ?? ''} onBlur={(e) => set({ priceMax: e.target.value || undefined })} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={sp.get('available') === 'true'} onChange={(e) => set({ available: e.target.checked ? 'true' : undefined })} />
            {t('onlyAvailable')}
          </label>
          <Button type="button" variant="secondary" className="w-full" onClick={() => { setQ(''); router.replace(pathname); }}>
            {t('reset')}
          </Button>
        </form>
      </Card>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-slate-600" aria-live="polite" data-testid="search-total">
            {res.data && t('found', { count: res.data.total, ms: res.data.tookMs })}
          </p>
          <div className="flex items-center gap-2">
            <label htmlFor="sort" className="text-sm">{t('sort')}</label>
            <Select id="sort" className="w-auto" value={query.sort} onChange={(e) => set({ sort: e.target.value })}>
              {SEARCH_SORTS.map((s) => (
                <option key={s} value={s}>{t(`sorts.${s}`)}</option>
              ))}
            </Select>
          </div>
        </div>
        <ErrorBox error={res.error} />
        {res.isLoading && <Spinner />}
        {res.data && res.data.items.length === 0 && <Empty>{t('nothing')}</Empty>}
        <ul className="grid gap-3 md:grid-cols-2">
          {res.data?.items.map((e) => (
            <li key={e.id}>
              <Link href={`/events/${e.id}`} className="block rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-indigo-300 hover:shadow" data-testid="event-card">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold text-slate-900">{e.title}</h3>
                  <Badge tone={e.status === 'on_sale' ? 'green' : e.status === 'sold_out' ? 'red' : e.status === 'cancelled' ? 'red' : 'slate'}>{ts(e.status)}</Badge>
                </div>
                <p className="mt-1 text-sm text-slate-600">{date(e.startsAt)} · {e.venueName}, {e.city}</p>
                <div className="mt-2 flex items-center justify-between text-sm">
                  <span className="text-slate-500">{tc(e.category)}</span>
                  <span className="font-semibold">{e.minPrice === e.maxPrice ? money(e.minPrice) : t('priceRange', { min: money(e.minPrice), max: money(e.maxPrice) })}</span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
        {pages > 1 && (
          <nav className="flex items-center justify-center gap-2" aria-label={t('pagination')}>
            <Button variant="secondary" disabled={query.page <= 1} onClick={() => set({ page: String(query.page - 1) })}>←</Button>
            <span className="text-sm">{t('page', { page: query.page, pages })}</span>
            <Button variant="secondary" disabled={query.page >= pages} onClick={() => set({ page: String(query.page + 1) })}>→</Button>
          </nav>
        )}
      </div>
    </div>
  );
}

export default function Page() {
  return (
    <Suspense>
      <SearchPage />
    </Suspense>
  );
}
