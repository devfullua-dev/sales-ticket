'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { api, call, newIdempotencyKey } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Badge, Button, Card, ErrorBox, Field, Input, Spinner } from '@/components/ui';
import { usePathname, useRouter } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string | null): v is string => !!v && DAY_RE.test(v) && !Number.isNaN(new Date(v).getTime());

/** The report period lives in the URL (`?from=YYYY-MM-DD&to=YYYY-MM-DD`): reload and Back restore it. */
function Report() {
  const t = useTranslations('finance');
  const money = useMoney();
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const from = validDay(sp.get('from')) ? sp.get('from')! : isoDay(new Date(Date.now() - 30 * 86400e3));
  const to = validDay(sp.get('to')) ? sp.get('to')! : isoDay(new Date());
  const setPeriod = (patch: { from?: string; to?: string }) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) if (validDay(v ?? null)) next.set(k, v!);
    router.push(`${pathname}?${next.toString()}`, { scroll: false });
  };
  const r = useQuery({
    queryKey: ['report', from, to],
    queryFn: () => call(api.GET('/api/finance/report', { params: { query: { from: new Date(from).toISOString(), to: new Date(`${to}T23:59:59.999Z`).toISOString() } } })),
  });
  const tot = r.data?.totals;
  return (
    <Card title={t('report')}>
      <div className="flex flex-wrap items-end gap-2">
        <Field id="from" label={t('from')}><Input id="from" type="date" value={from} onChange={(e) => setPeriod({ from: e.target.value })} /></Field>
        <Field id="to" label={t('to')}><Input id="to" type="date" value={to} onChange={(e) => setPeriod({ to: e.target.value })} /></Field>
        {r.data && <span className="ml-auto text-xs text-slate-400">{t('took', { ms: r.data.tookMs })}</span>}
      </div>
      <ErrorBox error={r.error} />
      {r.isLoading && <Spinner />}
      {tot && (
        <div className="mt-4 grid gap-2 sm:grid-cols-3" data-testid="finance-totals">
          {(['ticketSales', 'serviceFees', 'refundsApproved', 'refundsSettled', 'commission', 'payouts'] as const).map((k) => (
            <div key={k} className="rounded-lg bg-slate-50 p-3"><p className="text-xs uppercase text-slate-500">{t(`totals.${k}`)}</p><p className="text-lg font-bold">{money(tot[k])}</p></div>
          ))}
        </div>
      )}
      {r.data && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-1">{t('organizer')}</th><th className="text-right">{t('totals.ticketSales')}</th><th className="text-right">{t('refunds')}</th><th className="text-right">{t('totals.commission')}</th><th className="text-right">{t('totals.payouts')}</th></tr></thead>
            <tbody className="divide-y">
              {r.data.byOrganizer.map((o) => (
                <tr key={o.organizerId}><td className="py-1">{o.name}</td><td className="text-right">{money(o.ticketSales)}</td><td className="text-right">{money(o.refunds)}</td><td className="text-right">{money(o.commission)}</td><td className="text-right">{money(o.payouts)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Reconciliation() {
  const t = useTranslations('finance');
  const money = useMoney();
  const date = useDate();
  const r = useQuery({ queryKey: ['reconciliation'], queryFn: () => call(api.GET('/api/finance/reconciliation')), refetchInterval: 30000 });
  const l = r.data?.ledger;
  return (
    <Card title={t('reconciliation')}>
      <ErrorBox error={r.error} />
      {l && (
        <div className="space-y-1 text-sm">
          <p>{l.ok ? <Badge tone="green">{t('ledgerOk')}</Badge> : <Badge tone="red">{t('ledgerBroken')}</Badge>}</p>
          <p>{t('entries', { count: l.entriesCount, sum: l.entriesSum })}</p>
          <p>{t('refundsPayable', { amount: money(l.refundsPayableBalance), pending: l.pendingRefunds })}</p>
          {l.accountMismatches.length > 0 && <p className="text-rose-700">{t('mismatches', { count: l.accountMismatches.length })}</p>}
        </div>
      )}
      <h3 className="mt-4 text-sm font-semibold">{t('issues')}</h3>
      {r.data?.issues.length === 0 && <p className="text-sm text-slate-500">{t('noIssues')}</p>}
      <ul className="divide-y text-sm">
        {r.data?.issues.map((i) => (
          <li key={i.id} className="py-1.5"><Badge tone="amber">{i.kind}</Badge> <code className="text-xs">{i.entityId}</code> {i.localStatus} ≠ {i.providerStatus} · {date(i.detectedAt, 'short')}{i.detail && <p className="text-xs text-slate-500">{i.detail}</p>}</li>
        ))}
      </ul>
    </Card>
  );
}

function Jobs() {
  const t = useTranslations('finance');
  const date = useDate();
  const qc = useQueryClient();
  const j = useQuery({ queryKey: ['jobs'], queryFn: () => call(api.GET('/api/finance/jobs')), refetchInterval: 10000 });
  const retry = useMutation({
    mutationFn: (b: { kind: string; id: string }) => call(api.POST('/api/finance/jobs/retry', { body: b })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['jobs'] }),
  });
  return (
    <Card title={t('jobs')}>
      <ErrorBox error={j.error ?? retry.error} />
      <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        {j.data?.queues.map((q) => (
          <div key={q.name} className="rounded bg-slate-50 p-2"><p className="font-semibold">{q.name}</p><p>{t('queueCounts', { waiting: q.waiting, active: q.active, delayed: q.delayed, failed: q.failed })}</p></div>
        ))}
      </div>
      <h3 className="mt-4 text-sm font-semibold">{t('failed')}</h3>
      {j.data?.failures.length === 0 && <p className="text-sm text-slate-500">{t('none')}</p>}
      <ul className="divide-y text-sm">
        {j.data?.failures.map((f) => (
          <li key={f.id} className="flex items-center justify-between gap-2 py-1.5">
            <span className="min-w-0"><b>{f.queue}/{f.jobName}</b> · {f.error.slice(0, 120)} <span className="text-xs text-slate-500">({f.attempts}×, {date(f.failedAt, 'short')})</span></span>
            <Button variant="secondary" onClick={() => retry.mutate({ kind: 'failure', id: f.id })}>{t('retry')}</Button>
          </li>
        ))}
      </ul>
      <h3 className="mt-4 text-sm font-semibold">{t('stuck')}</h3>
      {j.data?.stuck.length === 0 && <p className="text-sm text-slate-500">{t('none')}</p>}
      <ul className="divide-y text-sm">
        {j.data?.stuck.map((s) => (
          <li key={`${s.kind}-${s.id}`} className="flex items-center justify-between gap-2 py-1.5">
            <span><Badge>{s.kind}</Badge> <code className="text-xs">{s.id}</code> {s.status} · {date(s.since, 'short')} {s.detail && <span className="text-xs text-slate-500">{s.detail}</span>}</span>
            <Button variant="secondary" onClick={() => retry.mutate({ kind: s.kind, id: s.id })}>{t('retry')}</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ManualRefund() {
  const t = useTranslations('finance');
  const money = useMoney();
  const [orderId, setOrderId] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(newIdempotencyKey);
  const m = useMutation({
    mutationFn: () =>
      call(api.POST('/api/finance/orders/{id}/refund', {
        params: { path: { id: orderId.trim() }, header: { 'Idempotency-Key': key } },
        body: { reason, amount: amount ? Math.round(Number(amount) * 100) : undefined },
      })),
    onSuccess: () => setKey(newIdempotencyKey()),
  });
  return (
    <Card title={t('manualRefund')}>
      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <Field id="mr-order" label={t('orderId')}><Input id="mr-order" value={orderId} onChange={(e) => setOrderId(e.target.value)} /></Field>
        <Field id="mr-amount" label={t('amount')} hint={t('amountHint')}><Input id="mr-amount" type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field id="mr-reason" label={t('reason')}><Input id="mr-reason" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <Button type="submit" variant="danger" loading={m.isPending} disabled={!orderId || reason.length < 3}>{t('refund')}</Button>
      </form>
      {m.data && <p className="mt-2 text-sm text-emerald-700">{t('refundCreated', { amount: money(m.data.amount) })}</p>}
      <ErrorBox error={m.error} />
    </Card>
  );
}

export default function Page() {
  const t = useTranslations('finance');
  return (
    <RequireRole roles={['finance']}>
      <div className="space-y-4">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <Report />
        <div className="grid gap-4 lg:grid-cols-2">
          <Reconciliation />
          <ManualRefund />
        </div>
        <Jobs />
      </div>
    </RequireRole>
  );
}
