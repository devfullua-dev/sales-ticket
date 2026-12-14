'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { use, useEffect, useState } from 'react';
import { WS, type CancelProgress } from '@tickets/shared';
import { api, ApiError, call, type Schemas } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { SeatCanvas, useLiveSeats } from '@/components/seat-map';
import { Badge, Button, Card, ErrorBox, Field, Input, Select, Spinner } from '@/components/ui';
import { Link } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';
import { getSocket } from '@/lib/socket';

function Stats({ id }: { id: string }) {
  const t = useTranslations('stats');
  const money = useMoney();
  const date = useDate();
  const s = useQuery({ queryKey: ['stats', id], queryFn: () => call(api.GET('/api/organizer/events/{id}/stats', { params: { path: { id } } })), refetchInterval: 15000 });
  if (!s.data) return <ErrorBox error={s.error} />;
  const max = Math.max(1, ...s.data.byHour.map((h) => h.tickets));
  const f = s.data.fill;
  const qf = s.data.queue;
  return (
    <Card title={t('title')}>
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label={t('fill')} value={`${f.percent}%`} sub={`${f.sold} / ${f.capacity}`} />
        <Stat label={t('held')} value={String(f.held)} />
        <Stat label={t('blocked')} value={String(f.blocked)} />
        <Stat label={t('revenue')} value={money(s.data.byZone.reduce((a, z) => a + z.revenue, 0))} />
      </div>
      <h3 className="mt-4 text-sm font-semibold">{t('funnel')}</h3>
      <p className="text-sm text-slate-600">{t('funnelText', { joined: qf.joined, admitted: qf.admitted, paid: qf.reachedPayment })}</p>
      <h3 className="mt-4 text-sm font-semibold">{t('byZone')}</h3>
      <table className="w-full text-sm">
        <tbody className="divide-y">
          {s.data.byZone.map((z) => (
            <tr key={z.zoneKey}><td className="py-1">{z.name}</td><td>{z.sold} / {z.capacity}</td><td className="text-right">{money(z.revenue)}</td></tr>
          ))}
        </tbody>
      </table>
      <h3 className="mt-4 text-sm font-semibold">{t('byHour')}</h3>
      <div className="flex h-24 items-end gap-px overflow-x-auto" role="img" aria-label={t('byHour')}>
        {s.data.byHour.slice(-96).map((h) => (
          <div key={h.hour} title={`${date(h.hour, 'short')}: ${h.tickets}`} className="w-2 shrink-0 bg-indigo-500" style={{ height: `${(h.tickets / max) * 100}%` }} />
        ))}
      </div>
      <p className="mt-1 text-xs text-slate-400">{t('took', { ms: s.data.tookMs })}</p>
    </Card>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg bg-slate-50 p-3">
      <p className="text-xs uppercase text-slate-500">{label}</p>
      <p className="text-xl font-bold">{value}</p>
      {sub && <p className="text-xs text-slate-500">{sub}</p>}
    </div>
  );
}

function SeatEditor({ id }: { id: string }) {
  const t = useTranslations('seatEditor');
  const qc = useQueryClient();
  const seats = useQuery({ queryKey: ['seats', id], queryFn: () => call(api.GET('/api/events/{id}/seats', { params: { path: { id } } })), staleTime: Infinity });
  const { store, version } = useLiveSeats(id, seats.data);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [price, setPrice] = useState('');
  const done = () => {
    setSelected(new Set());
    void qc.invalidateQueries({ queryKey: ['stats', id] });
  };
  const setPrices = useMutation({
    mutationFn: () => call(api.PUT('/api/organizer/events/{id}/seat-prices', { params: { path: { id } }, body: { seatIds: [...selected], price: Math.round(Number(price) * 100) } })),
    onSuccess: () => {
      done();
      void qc.invalidateQueries({ queryKey: ['seats', id] });
    },
  });
  const block = useMutation({
    mutationFn: (blocked: boolean) => call(api.PUT('/api/organizer/events/{id}/blocked-seats', { params: { path: { id } }, body: { seatIds: [...selected], blocked } })),
    onSuccess: done,
  });
  if (!seats.data || !store) return <Spinner />;
  return (
    <Card title={t('title')}>
      <SeatCanvas
        map={seats.data}
        store={store}
        version={version}
        mine={new Set()}
        selected={selected}
        editMode
        onSeat={(seatId) =>
          setSelected((s) => {
            const n = new Set(s);
            if (n.has(seatId)) n.delete(seatId);
            else n.add(seatId);
            return n;
          })
        }
      />
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <p className="mr-auto text-sm">{t('selected', { count: selected.size })}</p>
        <div className="w-32"><label htmlFor="seat-price" className="text-xs">{t('price')}</label><Input id="seat-price" type="number" min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></div>
        <Button variant="secondary" disabled={!selected.size || !(Number(price) > 0)} loading={setPrices.isPending} onClick={() => setPrices.mutate()}>{t('setPrice')}</Button>
        <Button variant="secondary" disabled={!selected.size} loading={block.isPending} onClick={() => block.mutate(true)}>{t('block')}</Button>
        <Button variant="secondary" disabled={!selected.size} loading={block.isPending} onClick={() => block.mutate(false)}>{t('unblock')}</Button>
        <Button variant="ghost" disabled={!selected.size} onClick={() => setSelected(new Set())}>{t('clear')}</Button>
      </div>
      <p className="mt-1 text-xs text-slate-500">{t('note')}</p>
      <ErrorBox error={setPrices.error ?? block.error} />
    </Card>
  );
}

function Promos({ id }: { id: string }) {
  const t = useTranslations('promo');
  const money = useMoney();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['promos', id], queryFn: () => call(api.GET('/api/organizer/events/{id}/promo-codes', { params: { path: { id } } })) });
  const [f, setF] = useState({ code: '', kind: 'percent' as 'percent' | 'fixed', value: '', maxUses: '100' });
  const create = useMutation({
    mutationFn: () =>
      call(api.POST('/api/organizer/events/{id}/promo-codes', {
        params: { path: { id } },
        body: { code: f.code, kind: f.kind, value: f.kind === 'fixed' ? Math.round(Number(f.value) * 100) : Number(f.value), maxUses: Number(f.maxUses) },
      })),
    onSuccess: () => {
      setF({ ...f, code: '', value: '' });
      void qc.invalidateQueries({ queryKey: ['promos', id] });
    },
  });
  const fields = create.error instanceof ApiError ? create.error.details?.fields : undefined;
  return (
    <Card title={t('title')}>
      <ul className="mb-3 divide-y text-sm">
        {list.data?.items.map((p) => (
          <li key={p.id} className="flex justify-between py-1.5">
            <code>{p.code}</code>
            <span>{p.kind === 'percent' ? `${p.value}%` : money(p.value)}</span>
            <span className="text-slate-500">{t('uses', { used: p.usedCount, max: p.maxUses })}</span>
          </li>
        ))}
      </ul>
      <form className="grid grid-cols-2 gap-2" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <Field id="pc-code" label={t('code')} error={fields?.code}><Input id="pc-code" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></Field>
        <Field id="pc-kind" label={t('kind')}>
          <Select id="pc-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as 'percent' | 'fixed' })}>
            <option value="percent">{t('percent')}</option>
            <option value="fixed">{t('fixed')}</option>
          </Select>
        </Field>
        <Field id="pc-value" label={f.kind === 'percent' ? '%' : '₴'} error={fields?.value}><Input id="pc-value" type="number" min={1} value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></Field>
        <Field id="pc-max" label={t('maxUses')} error={fields?.maxUses}><Input id="pc-max" type="number" min={1} value={f.maxUses} onChange={(e) => setF({ ...f, maxUses: e.target.value })} /></Field>
        <Button type="submit" className="col-span-2" loading={create.isPending}>{t('create')}</Button>
      </form>
      {!fields && <ErrorBox error={create.error} />}
    </Card>
  );
}

function Manage({ id }: { id: string }) {
  const t = useTranslations('manage');
  const ts = useTranslations('eventStatus');
  const date = useDate();
  const qc = useQueryClient();
  const ev = useQuery({ queryKey: ['event', id], queryFn: () => call(api.GET('/api/events/{id}', { params: { path: { id } } })) });
  const [progress, setProgress] = useState<CancelProgress | null>(null);
  const [startsAt, setStartsAt] = useState('');
  const [controller, setController] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const reload = () => void qc.invalidateQueries({ queryKey: ['event', id] });
  const publish = useMutation({ mutationFn: () => call(api.POST('/api/organizer/events/{id}/publish', { params: { path: { id } } })), onSuccess: reload });
  const reschedule = useMutation({
    mutationFn: () => call(api.POST('/api/organizer/events/{id}/reschedule', { params: { path: { id } }, body: { startsAt: new Date(startsAt).toISOString() } })),
    onSuccess: reload,
  });
  const cancel = useMutation({
    mutationFn: () => call(api.POST('/api/organizer/events/{id}/cancel', { params: { path: { id } } })),
    onSuccess: (p) => {
      setProgress(p);
      setConfirmCancel(false);
      reload();
    },
  });
  const addController = useMutation({
    mutationFn: () => call(api.POST('/api/organizer/events/{id}/controllers', { params: { path: { id } }, body: { email: controller } })),
    onSuccess: () => setController(''),
  });
  const cancelled = ev.data?.status === 'cancelled';
  useQuery({
    queryKey: ['cancellation', id],
    enabled: cancelled,
    queryFn: async () => {
      const p = await call(api.GET('/api/organizer/events/{id}/cancellation', { params: { path: { id } } }));
      setProgress(p);
      return p;
    },
    refetchInterval: (q) => (q.state.data?.status === 'completed' ? false : 3000),
  });
  // live progress of the mass refund (organizer-only room)
  useEffect(() => {
    const s = getSocket();
    const sub = () => s.emit(WS.subscribeAdmin, { eventId: id });
    const on = (p: CancelProgress) => p.eventId === id && setProgress(p);
    s.on(WS.cancelProgress, on);
    s.on('connect', sub);
    if (s.connected) sub();
    return () => {
      s.off(WS.cancelProgress, on);
      s.off('connect', sub);
    };
  }, [id]);

  if (!ev.data) return ev.error ? <ErrorBox error={ev.error} /> : <Spinner />;
  const e: Schemas['EventDetailsOut'] = ev.data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/organizer" className="text-sm text-indigo-700 hover:underline">← {t('back')}</Link>
          <h1 className="text-2xl font-bold">{e.title}</h1>
          <p className="text-slate-600">{date(e.startsAt)} · {e.venueName}</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={e.status === 'on_sale' ? 'green' : cancelled ? 'red' : 'slate'}>{ts(e.status)}</Badge>
          {e.status === 'draft' && <Button onClick={() => publish.mutate()} loading={publish.isPending}>{t('publish')}</Button>}
          {e.status !== 'draft' && <Link className="text-sm text-indigo-700 underline" href={`/events/${id}`}>{t('publicPage')}</Link>}
          {e.status !== 'draft' && <Link className="text-sm text-indigo-700 underline" href={`/checkin?event=${id}`}>{t('gateLink')}</Link>}
        </div>
      </div>
      <ErrorBox error={publish.error} />
      {progress && (
        <Card title={t('cancellation')}>
          <div className="h-3 w-full overflow-hidden rounded bg-slate-200" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.refunded}>
            <div className="h-full bg-emerald-500 transition-all" style={{ width: `${progress.total ? (progress.refunded / progress.total) * 100 : 100}%` }} />
          </div>
          <p className="mt-1 text-sm" aria-live="polite" data-testid="cancel-progress">{t('refundedOf', { done: progress.refunded, total: progress.total })} · {progress.status === 'completed' ? t('completed') : t('running')}</p>
        </Card>
      )}
      {e.status !== 'draft' && !cancelled && <Stats id={id} />}
      {!cancelled && <SeatEditor id={id} />}
      <div className="grid gap-4 lg:grid-cols-2">
        {!cancelled && <Promos id={id} />}
        <Card title={t('actions')}>
          {['on_sale', 'sold_out', 'rescheduled', 'draft'].includes(e.status) && (
            <form className="flex items-end gap-2" onSubmit={(x) => { x.preventDefault(); reschedule.mutate(); }}>
              <Field id="resched" label={t('reschedule')}><Input id="resched" type="datetime-local" value={startsAt} onChange={(x) => setStartsAt(x.target.value)} /></Field>
              <Button type="submit" variant="secondary" disabled={!startsAt} loading={reschedule.isPending}>{t('save')}</Button>
            </form>
          )}
          <ErrorBox error={reschedule.error} />
          <form className="mt-4 flex items-end gap-2" onSubmit={(x) => { x.preventDefault(); addController.mutate(); }}>
            <Field id="ctrl" label={t('addController')}><Input id="ctrl" type="email" value={controller} onChange={(x) => setController(x.target.value)} placeholder="controller1@tickets.local" /></Field>
            <Button type="submit" variant="secondary" disabled={!controller} loading={addController.isPending}>{t('add')}</Button>
          </form>
          {addController.isSuccess && <p className="text-sm text-emerald-700">{t('controllerAdded')}</p>}
          <ErrorBox error={addController.error} />
          {!cancelled && e.status !== 'finished' && e.status !== 'paid_out' && (
            <div className="mt-6 border-t pt-4">
              {confirmCancel ? (
                <div className="space-y-2" role="alertdialog" aria-label={t('cancelEvent')}>
                  <p className="text-sm text-rose-700">{t('cancelWarning')}</p>
                  <div className="flex gap-2">
                    <Button variant="danger" onClick={() => cancel.mutate()} loading={cancel.isPending} data-testid="cancel-confirm">{t('cancelConfirm')}</Button>
                    <Button variant="ghost" onClick={() => setConfirmCancel(false)}>{t('keep')}</Button>
                  </div>
                </div>
              ) : (
                <Button variant="danger" onClick={() => setConfirmCancel(true)}>{t('cancelEvent')}</Button>
              )}
              <ErrorBox error={cancel.error} />
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <RequireRole roles={['organizer']}>
      <Manage id={id} />
    </RequireRole>
  );
}
