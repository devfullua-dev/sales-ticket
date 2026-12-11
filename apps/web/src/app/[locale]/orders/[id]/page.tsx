'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { use, useEffect } from 'react';
import { WS } from '@tickets/shared';
import { api, call } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Badge, Card, ErrorBox, Spinner } from '@/components/ui';
import { Link } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';
import { getSocket } from '@/lib/socket';

function OrderView({ id }: { id: string }) {
  const t = useTranslations('order');
  const tst = useTranslations('orderStatus');
  const money = useMoney();
  const date = useDate();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['order', id],
    queryFn: () => call(api.GET('/api/orders/{id}', { params: { path: { id } } })),
    // after returning from the payment page, the webhook may still be on its way
    refetchInterval: (query) => (query.state.data?.status === 'awaiting_payment' ? 2000 : false),
  });
  useEffect(() => {
    const s = getSocket();
    const on = (p: { orderId?: string }) => p.orderId === id && void qc.invalidateQueries({ queryKey: ['order', id] });
    s.on(WS.order, on);
    return () => void s.off(WS.order, on);
  }, [id, qc]);
  if (q.isLoading) return <Spinner />;
  if (!q.data) return <ErrorBox error={q.error} />;
  const o = q.data;
  const tone = o.status === 'paid' ? 'green' : o.status === 'expired' ? 'red' : o.status.includes('refund') ? 'amber' : 'indigo';
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">{o.eventTitle}</h1>
        <Badge tone={tone}><span data-testid="order-status">{tst(o.status)}</span></Badge>
      </div>
      {o.status === 'awaiting_payment' && (
        <Card>
          <p aria-live="polite">{t('waitingConfirmation')}</p>
          {o.payUrl && <a className="mt-2 inline-block text-indigo-700 underline" href={o.payUrl}>{t('backToPayment')}</a>}
        </Card>
      )}
      {o.status === 'paid' && (
        <Card>
          <p className="text-emerald-700">{t('paidText')}</p>
          <Link className="mt-2 inline-block text-indigo-700 underline" href="/account">{t('toTickets')}</Link>
        </Card>
      )}
      {o.status === 'holding' && <Link className="text-indigo-700 underline" href={`/events/${o.eventId}`}>{t('backToEvent')}</Link>}
      <Card title={t('items', { count: o.items.length })}>
        <ul className="divide-y text-sm">
          {o.items.map((i) => (
            <li key={i.seatId} className="flex justify-between py-1.5">
              <span>{i.kind === 'ga' ? i.zone : `${i.zone} · ${t('row')} ${i.row} · ${t('seat')} ${i.number}`}</span>
              <span>{money(i.price - i.discount)}</span>
            </li>
          ))}
        </ul>
        <dl className="mt-3 space-y-1 text-sm">
          <div className="flex justify-between"><dt>{t('fee')}</dt><dd>{money(o.serviceFee)}</dd></div>
          <div className="flex justify-between font-semibold"><dt>{t('total')}</dt><dd>{money(o.total)}</dd></div>
          {o.paidAmount > 0 && <div className="flex justify-between"><dt>{t('paid')}</dt><dd>{money(o.paidAmount)}</dd></div>}
          {o.refundedAmount > 0 && <div className="flex justify-between text-amber-700"><dt>{t('refunded')}</dt><dd>{money(o.refundedAmount)}</dd></div>}
        </dl>
      </Card>
      <Card title={t('history')}>
        <ol className="space-y-1 text-sm">
          {o.history.map((h, k) => (
            <li key={k} className="flex justify-between gap-2">
              <span>{t.has(`events.${h.kind}`) ? t(`events.${h.kind}` as 'events.checkout') : h.kind}</span>
              <span className="text-slate-500">{date(h.createdAt, 'short')}</span>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

export default function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <RequireRole roles={['buyer', 'finance']}>
      <OrderView id={id} />
    </RequireRole>
  );
}
