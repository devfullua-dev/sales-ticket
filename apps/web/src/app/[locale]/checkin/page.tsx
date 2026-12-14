'use client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { api, call, type Schemas } from '@/api/client';
import { RequireRole } from '@/components/require-role';
import { Button, Card, cx, ErrorBox, Field, Input, Select } from '@/components/ui';
import { usePathname, useRouter } from '@/i18n/navigation';
import { useDate } from '@/lib/format';

type Result = Schemas['CheckinOut'];
type Detector = { detect: (src: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type DetectorCtor = new (opts: { formats: string[] }) => Detector;

/** Camera scanner using the browser's BarcodeDetector (Chrome/Edge/Android); manual input always works. */
function Camera({ onCode }: { onCode: (code: string) => void }) {
  const t = useTranslations('checkin');
  const video = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const last = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  useEffect(() => {
    if (!on) return;
    const Ctor = (globalThis as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
    if (!Ctor) {
      setErr(t('noDetector'));
      setOn(false);
      return;
    }
    let stream: MediaStream | null = null;
    let stop = false;
    const detector = new Ctor({ formats: ['qr_code'] });
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        while (!stop) {
          const found = await detector.detect(video.current).catch(() => []);
          const code = found[0]?.rawValue;
          // the same code in front of the camera is reported once per 3 s
          if (code && (code !== last.current.code || Date.now() - last.current.at > 3000)) {
            last.current = { code, at: Date.now() };
            onCode(code);
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        setErr(t('noCamera'));
        setOn(false);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [on, onCode, t]);
  return (
    <div className="space-y-2">
      {on && <video ref={video} className="aspect-video w-full rounded-lg bg-black" muted playsInline />}
      <Button variant="secondary" onClick={() => { setErr(null); setOn(!on); }}>{on ? t('cameraOff') : t('cameraOn')}</Button>
      {err && <p className="text-sm text-amber-700">{err}</p>}
    </div>
  );
}

function Checkin() {
  const t = useTranslations('checkin');
  const tr = useTranslations('checkinResult');
  const date = useDate();
  const events = useQuery({ queryKey: ['checkin-events'], queryFn: () => call(api.GET('/api/checkin/events')) });
  // the chosen event lives in the URL (?event=<id>): reload keeps it, and an organizer can link straight to a gate
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const eventId = sp.get('event') ?? '';
  const setEventId = (id: string) => router.replace(`${pathname}?event=${encodeURIComponent(id)}`, { scroll: false });
  const [gate, setGate] = useState('1');
  const [code, setCode] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const stats = useQuery({
    queryKey: ['checkin-stats', eventId],
    enabled: !!eventId,
    queryFn: () => call(api.GET('/api/checkin/{id}', { params: { path: { id: eventId } } })),
    refetchInterval: 10000,
  });
  useEffect(() => {
    if (!eventId && events.data?.items[0]) setEventId(events.data.items[0].eventId);
  }, [events.data, eventId]);
  const scan = useMutation({
    mutationFn: (c: string) => call(api.POST('/api/checkin/{id}', { params: { path: { id: eventId } }, body: { code: c, gate } })),
    onSuccess: (r) => {
      setResult(r);
      setCode('');
      if ('vibrate' in navigator) navigator.vibrate(r.result === 'ADMITTED' ? 80 : [80, 60, 80]);
    },
  });
  const ok = result?.result === 'ADMITTED';
  const counters = result?.stats ?? stats.data;
  return (
    <div className="mx-auto max-w-xl space-y-4">
      <h1 className="text-2xl font-bold">{t('title')}</h1>
      <Card>
        <div className="grid grid-cols-[1fr_100px] gap-2">
          <Field id="ev" label={t('event')}>
            <Select id="ev" value={eventId} onChange={(e) => { setEventId(e.target.value); setResult(null); }}>
              {stats.data && !events.data?.items.some((e) => e.eventId === eventId) && (
                <option value={eventId}>{stats.data.title} · {date(stats.data.startsAt, 'short')}</option>
              )}
              {events.data?.items.map((e) => <option key={e.eventId} value={e.eventId}>{e.title} · {date(e.startsAt, 'short')}</option>)}
            </Select>
          </Field>
          <Field id="gate" label={t('gate')}><Input id="gate" value={gate} onChange={(e) => setGate(e.target.value)} /></Field>
        </div>
        {events.data?.items.length === 0 && <p className="text-sm text-slate-500">{t('noEvents')}</p>}
        {counters && <p className="mt-3 text-lg font-semibold" aria-live="polite" data-testid="checkin-counter">{t('counter', { done: counters.checkedIn, left: counters.expected })}</p>}
      </Card>
      {result && (
        <div
          role="alert"
          data-testid="checkin-result"
          className={cx('rounded-xl p-6 text-center text-white', ok ? 'bg-emerald-600' : result.result === 'ALREADY_USED' ? 'bg-amber-600' : 'bg-rose-600')}
        >
          <p className="text-3xl font-bold">{tr(result.result)}</p>
          {result.seat && <p className="mt-1">{result.seat.zone}{result.seat.row ? ` · ${t('row')} ${result.seat.row} · ${t('seat')} ${result.seat.number}` : ''}</p>}
          {result.result === 'ALREADY_USED' && result.checkedInAt && <p className="mt-1">{t('usedAt', { at: date(result.checkedInAt, 'time'), gate: result.gate ?? '?' })}</p>}
        </div>
      )}
      <Card>
        <Camera onCode={(c) => eventId && scan.mutate(c)} />
        <form className="mt-4 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (code.trim()) scan.mutate(code.trim()); }}>
          <Field id="code" label={t('manual')}><Input id="code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoFocus placeholder="T123-…" /></Field>
          <Button type="submit" loading={scan.isPending} disabled={!eventId}>{t('check')}</Button>
        </form>
        <ErrorBox error={scan.error ?? events.error} />
      </Card>
    </div>
  );
}

export default function Page() {
  return (
    <RequireRole roles={['controller', 'organizer']}>
      <Checkin />
    </RequireRole>
  );
}
