'use client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { CATEGORIES, CreateEventInput, RULES } from '@tickets/shared';
import { api, ApiError, call } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Button, Card, ErrorBox, Field, Input, Select } from '@/components/ui';
import { useRouter } from '@/i18n/navigation';

type Zone = { key: string; name: string };

function NewEvent() {
  const t = useTranslations('newEvent');
  const tc = useTranslations('categories');
  const router = useRouter();
  const venues = useQuery({ queryKey: ['venues'], queryFn: () => call(api.GET('/api/organizer/venues')) });
  const [venueId, setVenueId] = useState('');
  const venue = useQuery({ queryKey: ['venue', venueId], enabled: !!venueId, queryFn: () => call(api.GET('/api/organizer/venues/{id}', { params: { path: { id: venueId } } })) });
  const zones = ((venue.data?.layout as { zones?: Zone[] } | undefined)?.zones ?? []) as Zone[];
  const [f, setF] = useState({ title: '', description: '', category: 'rock', startsAt: '', salesStartAt: '', perUserLimit: RULES.defaultPerUserLimit, queueThreshold: RULES.queueThreshold, queueCapacity: RULES.queueCapacity });
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation({
    mutationFn: async () => {
      const input = {
        ...f,
        venueId,
        startsAt: f.startsAt ? new Date(f.startsAt) : undefined,
        salesStartAt: f.salesStartAt ? new Date(f.salesStartAt) : undefined,
        zonePrices: zones.map((z) => ({ zoneKey: z.key, price: Math.round(Number(prices[z.key] ?? 0) * 100) })),
      };
      const parsed = CreateEventInput.safeParse(input);
      if (!parsed.success) {
        const fields: Record<string, string> = {};
        for (const i of parsed.error.issues) fields[String(i.path[0])] ??= i.message;
        throw new ApiError('VALIDATION_ERROR', 'invalid', 400, { fields });
      }
      return call(api.POST('/api/organizer/events', { body: { ...parsed.data, startsAt: parsed.data.startsAt.toISOString(), salesStartAt: parsed.data.salesStartAt.toISOString() } as never }));
    },
    onMutate: () => setErrors({}),
    onSuccess: (r) => router.push(`/organizer/events/${r.id}`),
    onError: (e) => e instanceof ApiError && e.details?.fields && setErrors(e.details.fields),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((s) => ({ ...s, [k]: typeof s[k] === 'number' ? Number(e.target.value) : e.target.value }));
  return (
    <div className="mx-auto max-w-2xl">
      <Card title={t('title')}>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }} noValidate>
          <Field id="venue" label={t('venue')} error={errors.venueId}>
            <Select id="venue" value={venueId} onChange={(e) => setVenueId(e.target.value)}>
              <option value="">—</option>
              {venues.data?.items.map((v) => <option key={v.id} value={v.id}>{v.name}, {v.city} ({v.capacity})</option>)}
            </Select>
          </Field>
          <Field id="title" label={t('name')} error={errors.title}><Input id="title" value={f.title} onChange={set('title')} invalid={!!errors.title} /></Field>
          <Field id="description" label={t('description')}>
            <textarea id="description" className="w-full rounded-lg border border-slate-300 p-2 text-sm" rows={3} value={f.description} onChange={set('description')} />
          </Field>
          <Field id="category" label={t('category')}>
            <Select id="category" value={f.category} onChange={set('category')}>{CATEGORIES.map((c) => <option key={c} value={c}>{tc(c)}</option>)}</Select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="startsAt" label={t('startsAt')} error={errors.startsAt}><Input id="startsAt" type="datetime-local" value={f.startsAt} onChange={set('startsAt')} invalid={!!errors.startsAt} /></Field>
            <Field id="salesStartAt" label={t('salesStartAt')} error={errors.salesStartAt}><Input id="salesStartAt" type="datetime-local" value={f.salesStartAt} onChange={set('salesStartAt')} invalid={!!errors.salesStartAt} /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field id="perUserLimit" label={t('perUserLimit')}><Input id="perUserLimit" type="number" min={1} value={f.perUserLimit} onChange={set('perUserLimit')} /></Field>
            <Field id="queueThreshold" label={t('queueThreshold')}><Input id="queueThreshold" type="number" min={0} value={f.queueThreshold} onChange={set('queueThreshold')} /></Field>
            <Field id="queueCapacity" label={t('queueCapacity')}><Input id="queueCapacity" type="number" min={1} value={f.queueCapacity} onChange={set('queueCapacity')} /></Field>
          </div>
          {zones.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t('prices')}</legend>
              {zones.map((z) => (
                <div key={z.key} className="flex items-center gap-2">
                  <label htmlFor={`p-${z.key}`} className="w-40 text-sm">{z.name}</label>
                  <Input id={`p-${z.key}`} type="number" min={0} step="0.01" value={prices[z.key] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [z.key]: e.target.value }))} />
                  <span className="text-sm">₴</span>
                </div>
              ))}
              {errors.zonePrices && <p className="text-xs text-rose-600">{errors.zonePrices}</p>}
            </fieldset>
          )}
          <ErrorBox error={create.error instanceof ApiError && create.error.code === 'VALIDATION_ERROR' ? null : create.error} />
          <Button type="submit" loading={create.isPending} disabled={!venueId}>{t('create')}</Button>
          <p className="text-xs text-slate-500">{t('draftNote')}</p>
        </form>
      </Card>
    </div>
  );
}

export default function Page() {
  return (
    <RequireRole roles={['organizer']}>
      <NewEvent />
    </RequireRole>
  );
}
