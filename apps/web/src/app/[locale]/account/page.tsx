'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { TransferInput } from '@tickets/shared';
import { api, call, newIdempotencyKey, type Schemas } from '@/api/client';
import { Qr } from '@/components/qr';
import { RequireRole } from '@/components/require-role';
import { applyFieldErrors, Badge, Button, Card, Empty, ErrorBox, Field, Input, Spinner } from '@/components/ui';
import { Link } from '@/i18n/navigation';
import { useDate, useMoney } from '@/lib/format';

type Ticket = Schemas['TicketOut'];

function TicketCard({ ticket }: { ticket: Ticket }) {
  const t = useTranslations('tickets');
  const tst = useTranslations('ticketStatus');
  const money = useMoney();
  const date = useDate();
  const qc = useQueryClient();
  const [mode, setMode] = useState<'none' | 'refund' | 'transfer'>('none');
  const [key] = useState(newIdempotencyKey);
  const refund = useMutation({
    mutationFn: () => call(api.POST('/api/tickets/{id}/refund', { params: { path: { id: ticket.id }, header: { 'Idempotency-Key': `refund-${key}` } }, body: {} })),
    onSuccess: () => {
      setMode('none');
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
  const form = useForm<{ email: string }>({ resolver: zodResolver(TransferInput) });
  const transfer = useMutation({
    mutationFn: (v: { email: string }) =>
      call(api.POST('/api/tickets/{id}/transfer', { params: { path: { id: ticket.id }, header: { 'Idempotency-Key': `transfer-${key}` } }, body: v })),
    onSuccess: () => {
      setMode('none');
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    },
    onError: (e) => applyFieldErrors(e, form.setError),
  });
  const seat = ticket.seat.kind === 'ga' ? ticket.seat.zone : t('seat', { zone: ticket.seat.zone, row: ticket.seat.row ?? '', seat: ticket.seat.number ?? '' });
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm" data-testid="ticket">
      <div className="flex flex-wrap gap-4">
        {ticket.qr && <Qr value={ticket.qr} label={t('qrLabel', { id: ticket.id })} />}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/events/${ticket.eventId}`} className="font-semibold hover:underline">{ticket.eventTitle}</Link>
            <Badge tone={ticket.status === 'valid' ? 'green' : 'slate'}>{tst(ticket.status)}</Badge>
            {ticket.eventStatus === 'cancelled' && <Badge tone="red">{t('eventCancelled')}</Badge>}
            {ticket.eventStatus === 'rescheduled' && <Badge tone="amber">{t('eventRescheduled')}</Badge>}
            {!ticket.ownPurchase && <Badge tone="indigo">{t('received')}</Badge>}
          </div>
          <p className="text-sm text-slate-600">{date(ticket.startsAt)} · {ticket.venueName}, {ticket.city}</p>
          <p className="text-sm">{seat} · {money(ticket.paidPrice)}</p>
          {ticket.checkedInAt && <p className="text-sm text-slate-500">{t('checkedIn', { at: date(ticket.checkedInAt, 'short') })}</p>}
          {ticket.qr && <p className="break-all font-mono text-xs text-slate-400" data-testid="ticket-code">{ticket.qr}</p>}
          <div className="flex flex-wrap gap-2 pt-2">
            {ticket.refund.allowed && <Button variant="secondary" onClick={() => setMode('refund')}>{t('refund')}</Button>}
            {ticket.transferAllowed && <Button variant="secondary" onClick={() => setMode('transfer')}>{t('transfer')}</Button>}
            {!ticket.refund.allowed && ticket.status === 'valid' && ticket.refund.reason && (
              <span className="text-xs text-slate-500">{t.has(`noRefund.${ticket.refund.reason}`) ? t(`noRefund.${ticket.refund.reason}` as 'noRefund.RECEIVED_TICKET') : ''}</span>
            )}
          </div>
          {mode === 'refund' && (
            <div className="mt-2 rounded-lg bg-amber-50 p-3 text-sm" role="dialog" aria-label={t('refund')}>
              <p>{t('refundConfirm', { amount: money(ticket.refund.amount) })}</p>
              <p className="text-xs text-slate-600">{t(`policy.${ticket.refund.policy ?? 'none'}` as 'policy.none')}</p>
              <div className="mt-2 flex gap-2">
                <Button variant="danger" onClick={() => refund.mutate()} loading={refund.isPending} data-testid="refund-confirm">{t('confirmRefund')}</Button>
                <Button variant="ghost" onClick={() => setMode('none')}>{t('cancel')}</Button>
              </div>
              <ErrorBox error={refund.error} />
            </div>
          )}
          {mode === 'transfer' && (
            <form className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3" onSubmit={form.handleSubmit((v) => transfer.mutate(v))} noValidate>
              <Field id={`tr-${ticket.id}`} label={t('recipientEmail')} error={form.formState.errors.email?.message && t('invalidEmail')}>
                <Input id={`tr-${ticket.id}`} type="email" {...form.register('email')} invalid={!!form.formState.errors.email} />
              </Field>
              <p className="text-xs text-slate-500">{t('transferNote')}</p>
              <div className="flex gap-2">
                <Button type="submit" loading={transfer.isPending}>{t('transfer')}</Button>
                <Button type="button" variant="ghost" onClick={() => setMode('none')}>{t('cancel')}</Button>
              </div>
              <ErrorBox error={transfer.error} />
            </form>
          )}
        </div>
      </div>
    </li>
  );
}

function Account() {
  const t = useTranslations('tickets');
  const tst = useTranslations('orderStatus');
  const money = useMoney();
  const date = useDate();
  const tickets = useQuery({ queryKey: ['tickets'], queryFn: () => call(api.GET('/api/tickets')) });
  const orders = useQuery({ queryKey: ['orders'], queryFn: () => call(api.GET('/api/orders')) });
  const [showAll, setShowAll] = useState(false);
  const items = tickets.data?.items.filter((x) => showAll || x.status === 'valid') ?? [];
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> {t('showAll')}
          </label>
        </div>
        <p className="text-sm text-slate-600">{tickets.data && t('count', { count: items.length })}</p>
        <ErrorBox error={tickets.error} />
        {tickets.isLoading && <Spinner />}
        {tickets.data && items.length === 0 && <Empty>{t('none')}</Empty>}
        <ul className="space-y-3">{items.map((x) => <TicketCard key={x.id} ticket={x} />)}</ul>
      </section>
      <Card title={t('orders')} className="h-fit">
        <ul className="divide-y text-sm">
          {orders.data?.items.map((o) => (
            <li key={o.id} className="py-2">
              <Link href={`/orders/${o.id}`} className="flex justify-between gap-2 hover:underline">
                <span className="truncate">{o.eventTitle}</span>
                <span>{money(o.total)}</span>
              </Link>
              <p className="text-xs text-slate-500">{tst(o.status)} · {date(o.eventStartsAt, 'short')}</p>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

export default function AccountPage() {
  return (
    <RequireRole roles={['buyer']}>
      <Account />
    </RequireRole>
  );
}
