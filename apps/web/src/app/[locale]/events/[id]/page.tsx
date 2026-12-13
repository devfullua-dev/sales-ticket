'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'next-intl';
import { use, useEffect, useMemo, useState } from 'react';
import { RULES, WS, type QueueUpdate } from '@tickets/shared';
import { api, ApiError, call, newIdempotencyKey, type Schemas } from '@/api/client';
import { gaAvailability, SeatCanvas, useLiveSeats } from '@/components/seat-map';
import { Badge, Button, Card, ErrorBox, Input, Spinner } from '@/components/ui';
import { Link, useRouter } from '@/i18n/navigation';
import { useAuth } from '@/lib/auth';
import { useDate, useMoney } from '@/lib/format';
import { getSocket } from '@/lib/socket';
import { serverNow, syncServerTime, useCountdown } from '@/lib/time';

type Order = Schemas['OrderOut'];

export default function EventPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations('event');
  const ts = useTranslations('eventStatus');
  const money = useMoney();
  const date = useDate();
  const { user, ready } = useAuth();
  const isBuyer = user?.role === 'buyer';
  const qc = useQueryClient();

  const details = useQuery({
    queryKey: ['event', id],
    queryFn: async () => {
      const d = await call(api.GET('/api/events/{id}', { params: { path: { id } } }));
      syncServerTime(d.serverNow);
      return d;
    },
  });
  const seats = useQuery({ queryKey: ['seats', id], queryFn: () => call(api.GET('/api/events/{id}/seats', { params: { path: { id } } })), staleTime: Infinity });
  const order = useQuery({
    queryKey: ['my-order', id],
    enabled: ready && isBuyer,
    queryFn: async (): Promise<Order | null> => {
      try {
        const o = await call(api.GET('/api/events/{id}/my-order', { params: { path: { id } } }));
        syncServerTime(o.serverNow);
        return o;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }
    },
  });
  // Every buyer who opens seat selection of an event on sale stands in its queue (join is
  // idempotent). While demand is below the threshold everybody is let in at once; above it the
  // queue engages and the panel below takes over. Ended slots are re-joined only by the button.
  const onSaleNow = !!details.data && ['on_sale', 'sold_out', 'rescheduled'].includes(details.data.status);
  const queue = useQuery({
    queryKey: ['queue', id],
    enabled: ready && (isBuyer ? onSaleNow : !!details.data?.queue.engaged),
    queryFn: async () => {
      const q = await call(api.GET('/api/events/{id}/queue', { params: { path: { id } } }));
      if (isBuyer && q.status === 'none' && Date.parse(details.data!.salesStartAt) <= serverNow()) {
        return call(api.POST('/api/events/{id}/queue', { params: { path: { id } } }));
      }
      return q;
    },
    refetchInterval: 5000,
  });
  const { store, version } = useLiveSeats(id, seats.data);

  // private updates: queue position, order changes (e.g. expiry by the worker)
  useEffect(() => {
    if (!isBuyer) return;
    const s = getSocket();
    const onQueue = (u: QueueUpdate) => {
      if (u.eventId !== id) return;
      syncServerTime(u.serverNow);
      qc.setQueryData(['queue', id], (old: Schemas['QueueOut'] | undefined) =>
        old ? { ...old, status: u.status, position: u.position, etaSeconds: u.etaSeconds, admittedUntil: u.admittedUntil, serverNow: u.serverNow } : old,
      );
    };
    const onOrder = () => void qc.invalidateQueries({ queryKey: ['my-order', id] });
    s.on(WS.queue, onQueue);
    s.on(WS.order, onOrder);
    return () => {
      s.off(WS.queue, onQueue);
      s.off(WS.order, onOrder);
    };
  }, [isBuyer, id, qc]);

  const [actionError, setActionError] = useState<unknown>(null);
  const refreshOrder = (o?: Order | null) => {
    if (o !== undefined) qc.setQueryData(['my-order', id], o);
    void qc.invalidateQueries({ queryKey: ['my-order', id] });
  };
  const hold = useMutation({
    mutationFn: (body: { seatIds?: number[]; ga?: { zoneKey: string; quantity: number } }) =>
      call(api.POST('/api/events/{id}/holds', { params: { path: { id }, header: { 'Idempotency-Key': newIdempotencyKey() } }, body: { seatIds: body.seatIds ?? [], ga: body.ga } })),
    onMutate: () => setActionError(null),
    onSuccess: (r) => {
      syncServerTime(r.serverNow);
      refreshOrder();
    },
    onError: (e) => {
      setActionError(e);
      if (e instanceof ApiError && (e.code === 'QUEUE_REQUIRED' || e.code === 'QUEUE_NOT_ADMITTED')) void qc.invalidateQueries({ queryKey: ['event', id] });
    },
  });
  const remove = useMutation({
    mutationFn: (seatId: number) => call(api.DELETE('/api/orders/{id}/seats/{seatId}', { params: { path: { id: order.data!.id, seatId } } })),
    onMutate: () => setActionError(null),
    onSuccess: () => refreshOrder(),
    onError: setActionError,
  });

  const mine = useMemo(() => new Set(order.data?.items.map((i) => i.seatId) ?? []), [order.data]);
  const d = details.data;
  const salesIn = useCountdown(d?.salesStartAt);
  if (details.isLoading || seats.isLoading) return <Spinner />;
  if (details.error || !d) return <ErrorBox error={details.error} />;

  const onSale = ['on_sale', 'sold_out', 'rescheduled'].includes(d.status);
  const salesOpen = onSale && salesIn.expired;
  const queueGate = isBuyer && !!queue.data?.required && queue.data.status !== 'admitted';
  const ga = seats.data && store ? gaAvailability(seats.data, store) : {};
  const anyFree = seats.data?.zones.some((z) => z.available > 0) ?? false;

  const onSeat = (seatId: number) => {
    if (!user) return setActionError(new ApiError('UNAUTHORIZED', '', 401));
    if (!isBuyer) return setActionError(new ApiError('FORBIDDEN', '', 403));
    if (order.data?.status === 'awaiting_payment') return setActionError(new ApiError('ORDER_NOT_MODIFIABLE', '', 409));
    if (mine.has(seatId)) remove.mutate(seatId);
    else hold.mutate({ seatIds: [seatId] });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">{d.title}</h1>
          <p className="text-slate-600">
            {date(d.startsAt)} · {d.venueName}, {d.city}
          </p>
          {d.rescheduledAt && <p className="text-sm text-amber-700">{t('rescheduled')}</p>}
        </div>
        <Badge tone={d.status === 'on_sale' ? 'green' : d.status === 'cancelled' || d.status === 'sold_out' ? 'red' : 'slate'}>{ts(d.status)}</Badge>
      </div>
      {d.description && <p className="max-w-3xl text-sm text-slate-700">{d.description}</p>}
      {d.status === 'cancelled' && <div className="rounded-lg bg-rose-50 p-3 text-rose-800" role="alert">{t('cancelledBanner')}</div>}
      {onSale && !salesIn.expired && (
        <div className="rounded-lg bg-indigo-50 p-3 text-indigo-900" data-testid="sales-countdown">
          {t('salesStartIn', { time: salesIn.label })} ({date(d.salesStartAt)})
        </div>
      )}
      {ready && !user && (<p className="text-sm text-slate-600"><Link href={`/login?next=/events/${id}`} className="text-indigo-700 underline">{t('loginToBuy')}</Link></p>)}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-3">
          {queueGate && queue.data ? (
            <QueuePanel eventId={id} q={queue.data} />
          ) : (
            seats.data &&
            store && <SeatCanvas map={seats.data} store={store} version={version} mine={mine} onSeat={onSeat} busy={hold.isPending || remove.isPending || !salesOpen} />
          )}
          {!queueGate && salesOpen && seats.data?.zones
            .filter((z) => z.kind === 'ga')
            .map((z) => <GaPicker key={z.key} zone={z} free={ga[z.key] ?? 0} disabled={!isBuyer || hold.isPending} onHold={(n) => hold.mutate({ ga: { zoneKey: z.key, quantity: n } })} />)}
          <ul className="flex flex-wrap gap-2 text-xs">
            {d.zones.map((z) => (
              <li key={z.key} className="rounded-full border px-2 py-1" style={{ borderColor: z.color }}>
                {z.name}: {money(z.price)}
              </li>
            ))}
          </ul>
        </div>
        <aside className="space-y-3">
          <ErrorBox error={actionError} />
          {isBuyer && order.data && <Cart order={order.data} onChanged={refreshOrder} />}
          {isBuyer && !order.data && salesOpen && !queueGate && (
            <Card>
              <p className="text-sm text-slate-600">{t('pickSeats', { max: RULES.maxSeatsPerOrder, limit: d.perUserLimit })}</p>
            </Card>
          )}
          {isBuyer && onSale && (d.status === 'sold_out' || !anyFree) && <WaitlistPanel eventId={id} />}
          {d.queue.engaged && <p className="text-xs text-slate-500">{t('queueOn')}</p>}
        </aside>
      </div>
    </div>
  );
}

function GaPicker({ zone, free, onHold, disabled }: { zone: Schemas['SeatMapOut']['zones'][number]; free: number; onHold: (n: number) => void; disabled: boolean }) {
  const t = useTranslations('event');
  const money = useMoney();
  const [n, setN] = useState(1);
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1">
          <p className="font-semibold">{zone.name}</p>
          <p className="text-sm text-slate-600" data-testid={`ga-free-${zone.key}`}>{t('gaFree', { count: free })} · {money(zone.price)}</p>
        </div>
        <label className="sr-only" htmlFor={`ga-${zone.key}`}>{t('quantity')}</label>
        <Input id={`ga-${zone.key}`} type="number" min={1} max={RULES.maxSeatsPerOrder} value={n} onChange={(e) => setN(Math.max(1, Math.min(RULES.maxSeatsPerOrder, Number(e.target.value) || 1)))} className="w-20" />
        <Button onClick={() => onHold(n)} disabled={disabled || free < n}>{t('addGa')}</Button>
      </div>
    </Card>
  );
}

function Cart({ order, onChanged }: { order: Order; onChanged: (o?: Order | null) => void }) {
  const t = useTranslations('event');
  const money = useMoney();
  const locale = useLocale() as 'uk' | 'en' | 'pl';
  const countdown = useCountdown(order.holdExpiresAt);
  const [code, setCode] = useState('');
  const promo = useMutation({
    mutationFn: () => call(api.POST('/api/orders/{id}/promo', { params: { path: { id: order.id } }, body: { code } })),
    onSuccess: (o) => onChanged(o),
  });
  const checkout = useMutation({
    mutationFn: () => call(api.POST('/api/orders/{id}/checkout', { params: { path: { id: order.id }, header: { 'Idempotency-Key': `checkout-${order.id}` } }, body: { locale } })),
    onSuccess: (r) => {
      window.location.href = r.payUrl;
    },
  });
  useEffect(() => {
    // refetch once when the timer hits zero
    if (countdown.expired) onChanged(null);
  }, [countdown.expired]);
  return (
    <Card title={t('yourOrder')}>
      {order.isWaitlistOffer && <p className="mb-2"><Badge tone="indigo">{t('waitlistOffer')}</Badge></p>}
      <p className={countdown.seconds < 60 ? 'font-semibold text-rose-600' : 'text-slate-700'} aria-live="polite" data-testid="hold-timer">
        {t('holdLeft', { time: countdown.label })}
      </p>
      <ul className="my-3 divide-y text-sm" data-testid="cart-items">
        {order.items.map((i) => (
          <li key={i.seatId} className="flex justify-between py-1.5">
            <span>{i.kind === 'ga' ? i.zone : t('seatShort', { zone: i.zone, row: i.row ?? '', seat: i.number ?? '' })}</span>
            <span>{money(i.price)}</span>
          </li>
        ))}
      </ul>
      <dl className="space-y-1 text-sm">
        <div className="flex justify-between"><dt>{t('subtotal')}</dt><dd>{money(order.subtotal)}</dd></div>
        {order.discount > 0 && <div className="flex justify-between text-emerald-700"><dt>{t('discount')} ({order.promoCode})</dt><dd>−{money(order.discount)}</dd></div>}
        <div className="flex justify-between"><dt>{t('fee')}</dt><dd>{money(order.serviceFee)}</dd></div>
        <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>{t('total')}</dt><dd data-testid="order-total">{money(order.total)}</dd></div>
      </dl>
      {order.status === 'holding' && !order.promoCode && (
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); promo.mutate(); }}>
          <label htmlFor="promo" className="sr-only">{t('promo')}</label>
          <Input id="promo" placeholder={t('promo')} value={code} onChange={(e) => setCode(e.target.value)} />
          <Button type="submit" variant="secondary" loading={promo.isPending} disabled={code.trim().length < 2}>{t('apply')}</Button>
        </form>
      )}
      <div className="mt-2"><ErrorBox error={promo.error ?? checkout.error} /></div>
      {order.status === 'awaiting_payment' && order.payUrl ? (
        <a href={order.payUrl} className="mt-3 block rounded-lg bg-indigo-600 px-4 py-2 text-center font-semibold text-white">{t('continuePayment')}</a>
      ) : (
        <Button className="mt-3 w-full" onClick={() => checkout.mutate()} loading={checkout.isPending} disabled={order.items.length === 0 || countdown.expired} data-testid="checkout">
          {t('pay', { total: money(order.total) })}
        </Button>
      )}
      <p className="mt-2 text-xs text-slate-500">{t('feeNote')}</p>
    </Card>
  );
}

function QueuePanel({ eventId, q }: { eventId: string; q: Schemas['QueueOut'] }) {
  const t = useTranslations('queue');
  const qc = useQueryClient();
  const join = useMutation({
    mutationFn: () => call(api.POST('/api/events/{id}/queue', { params: { path: { id: eventId } } })),
    onSuccess: (r) => qc.setQueryData(['queue', eventId], r),
  });
  const eta = q.etaSeconds != null ? Math.max(1, Math.ceil(q.etaSeconds / 60)) : null;
  return (
    <Card title={t('title')} className="text-center">
      <p className="text-slate-600">{t('explain')}</p>
      {q.status === 'none' || q.status === 'expired' ? (
        <>
          {q.status === 'expired' && <p className="mt-2 text-amber-700">{t('expired')}</p>}
          <Button className="mt-4" onClick={() => join.mutate()} loading={join.isPending} data-testid="queue-join">{t('join')}</Button>
        </>
      ) : (
        <div className="mt-4 space-y-1" aria-live="polite">
          <p className="text-4xl font-bold" data-testid="queue-position">{q.position ?? '—'}</p>
          <p className="text-sm text-slate-600">{t('ahead', { count: Math.max(0, (q.position ?? 1) - 1) })}</p>
          {eta != null && <p className="text-sm text-slate-600">{t('eta', { minutes: eta })}</p>}
        </div>
      )}
      <ErrorBox error={join.error} />
    </Card>
  );
}

function WaitlistPanel({ eventId }: { eventId: string }) {
  const t = useTranslations('waitlist');
  const qc = useQueryClient();
  const router = useRouter();
  const w = useQuery({ queryKey: ['waitlist', eventId], queryFn: () => call(api.GET('/api/events/{id}/waitlist', { params: { path: { id: eventId } } })), refetchInterval: 15000 });
  const join = useMutation({
    mutationFn: () => call(api.POST('/api/events/{id}/waitlist', { params: { path: { id: eventId } } })),
    onSuccess: (r) => qc.setQueryData(['waitlist', eventId], r),
  });
  const leave = useMutation({
    mutationFn: () => call(api.DELETE('/api/events/{id}/waitlist', { params: { path: { id: eventId } } })),
    onSuccess: (r) => qc.setQueryData(['waitlist', eventId], r),
  });
  return (
    <Card title={t('title')}>
      {w.data?.offer ? (
        <div className="space-y-2">
          <p className="text-emerald-700">{t('offer')}</p>
          <Button onClick={() => { void qc.invalidateQueries({ queryKey: ['my-order', eventId] }); router.refresh(); }}>{t('openOffer')}</Button>
        </div>
      ) : w.data?.joined ? (
        <div className="space-y-2">
          <p data-testid="waitlist-position">{t('position', { position: w.data.position ?? 0 })}</p>
          <Button variant="secondary" onClick={() => leave.mutate()} loading={leave.isPending}>{t('leave')}</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-slate-600">{t('explain')}</p>
          <Button onClick={() => join.mutate()} loading={join.isPending} data-testid="waitlist-join">{t('join')}</Button>
        </div>
      )}
      <ErrorBox error={join.error ?? leave.error ?? w.error} />
    </Card>
  );
}
