'use client';
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, call } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Badge, Button, Card, Empty, ErrorBox, Spinner } from '@/components/ui';
import { Link } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';

function Dashboard() {
  const t = useTranslations('organizer');
  const ts = useTranslations('eventStatus');
  const money = useMoney();
  const date = useDate();
  const [page, setPage] = useState(1);
  const events = useQuery({ queryKey: ['org-events', page], queryFn: () => call(api.GET('/api/organizer/events', { params: { query: { page, pageSize: 20 } } })) });
  const venues = useQuery({ queryKey: ['venues'], queryFn: () => call(api.GET('/api/organizer/venues')) });
  const payouts = useQuery({ queryKey: ['payouts'], queryFn: () => call(api.GET('/api/organizer/payouts')) });
  const pages = events.data ? Math.max(1, Math.ceil(events.data.total / 20)) : 1;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <div className="flex gap-2">
          <Link href="/organizer/venues/new" className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold">{t('newVenue')}</Link>
          <Link href="/organizer/events/new" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white">{t('newEvent')}</Link>
        </div>
      </div>
      <Card title={t('events')}>
        <ErrorBox error={events.error} />
        {events.isLoading && <Spinner />}
        {events.data?.items.length === 0 && <Empty>{t('noEvents')}</Empty>}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase text-slate-500">
              <tr><th className="py-2">{t('event')}</th><th>{t('date')}</th><th>{t('status')}</th><th className="text-right">{t('sold')}</th></tr>
            </thead>
            <tbody className="divide-y">
              {events.data?.items.map((e) => (
                <tr key={e.id}>
                  <td className="py-2"><Link className="font-medium text-indigo-700 hover:underline" href={`/organizer/events/${e.id}`}>{e.title}</Link><div className="text-xs text-slate-500">{e.venueName}, {e.city}</div></td>
                  <td>{date(e.startsAt, 'short')}</td>
                  <td><Badge tone={e.status === 'on_sale' ? 'green' : e.status === 'cancelled' ? 'red' : 'slate'}>{ts(e.status)}</Badge></td>
                  <td className="text-right">{e.soldCount} / {e.capacity}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="mt-3 flex items-center justify-center gap-2">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>←</Button>
            <span className="text-sm">{page} / {pages}</span>
            <Button variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>→</Button>
          </div>
        )}
      </Card>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={t('venues')}>
          <ul className="divide-y text-sm">
            {venues.data?.items.map((v) => (
              <li key={v.id} className="flex justify-between py-2"><span>{v.name}, {v.city}</span><span className="text-slate-500">{t('places', { count: v.capacity })}</span></li>
            ))}
          </ul>
        </Card>
        <Card title={t('payouts')}>
          {payouts.data?.items.length === 0 && <Empty>{t('noPayouts')}</Empty>}
          <ul className="divide-y text-sm">
            {payouts.data?.items.map((p) => (
              <li key={p.eventId} className="py-2">
                <div className="flex justify-between"><span className="truncate">{p.eventTitle}</span><span className="font-semibold">{money(p.amount)}</span></div>
                <p className="text-xs text-slate-500">{t('payoutBreakdown', { sales: money(p.sales), refunds: money(p.refunds), commission: money(p.commission) })} · {date(p.createdAt, 'short')}</p>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

export default function OrganizerPage() {
  return (
    <RequireRole roles={['organizer']}>
      <Dashboard />
    </RequireRole>
  );
}
