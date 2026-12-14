'use client';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { arenaLayout, layoutCapacity, VenueLayoutInput } from '@tickets/shared';
import { api, call } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Button, Card, ErrorBox } from '@/components/ui';
import { VenuePreview } from '@/components/venue-preview';
import { useRouter } from '@/i18n/navigation';

const SMALL = {
  name: 'Club Hall',
  city: 'Lviv',
  width: 600,
  height: 420,
  zones: [
    { key: 'floor', name: 'Dance floor', kind: 'ga', color: '#f97316', capacity: 150, rect: { x: 150, y: 40, w: 300, h: 110 } },
    {
      key: 'parterre',
      name: 'Parterre',
      kind: 'seated',
      color: '#6366f1',
      rows: Array.from({ length: 10 }, (_, r) => ({ label: String(r + 1), x: 60, y: 180 + r * 22, count: 24, step: 20, skip: r === 0 ? [12, 13] : [] })),
    },
  ],
};

function NewVenue() {
  const t = useTranslations('venue');
  const router = useRouter();
  const [text, setText] = useState(() => JSON.stringify(SMALL, null, 2));
  const parsed = useMemo(() => {
    try {
      return VenueLayoutInput.safeParse(JSON.parse(text));
    } catch {
      return null;
    }
  }, [text]);
  const create = useMutation({
    mutationFn: () => call(api.POST('/api/organizer/venues', { body: parsed!.data! })),
    onSuccess: () => router.push('/organizer'),
  });
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">{t('title')}</h1>
      <p className="text-sm text-slate-600">{t('explain')}</p>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={() => setText(JSON.stringify(SMALL, null, 2))}>{t('templateSmall')}</Button>
        <Button variant="secondary" onClick={() => setText(JSON.stringify(arenaLayout('My Arena', 'Kyiv'), null, 2))}>{t('templateArena')}</Button>
      </div>
      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <div>
          <label htmlFor="layout" className="text-sm font-medium">{t('layout')}</label>
          <textarea id="layout" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} className="h-[520px] w-full rounded-lg border border-slate-300 p-3 font-mono text-xs" aria-invalid={!parsed?.success} aria-describedby="layout-errors" />
        </div>
        <Card title={t('check')}>
          <div id="layout-errors" role="status">
            {parsed === null && <p className="text-sm text-rose-600">{t('badJson')}</p>}
            {parsed && !parsed.success && (
              <ul className="space-y-1 text-sm text-rose-600">
                {parsed.error.issues.slice(0, 20).map((i, k) => (
                  <li key={k}><code>{i.path.join('.')}</code>: {i.message}</li>
                ))}
              </ul>
            )}
            {parsed?.success && (
              <div className="space-y-1 text-sm">
                <p className="text-emerald-700">{t('valid')}</p>
                <p>{t('capacity', { count: layoutCapacity(parsed.data) })}</p>
                <ul className="text-slate-600">
                  {parsed.data.zones.map((z) => (
                    <li key={z.key}>{z.name}: {z.kind === 'ga' ? z.capacity : z.rows.reduce((s, r) => s + r.count - r.skip.length, 0)}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <ErrorBox error={create.error} />
          <Button className="mt-3 w-full" disabled={!parsed?.success} loading={create.isPending} onClick={() => create.mutate()}>{t('create')}</Button>
        </Card>
      </div>
      {parsed?.success && (
        <Card title={t('preview')}>
          <VenuePreview layout={parsed.data} label={`${t('preview')}: ${parsed.data.name}`} />
        </Card>
      )}
    </div>
  );
}

export default function Page() {
  return (
    <RequireRole roles={['organizer']}>
      <NewVenue />
    </RequireRole>
  );
}
