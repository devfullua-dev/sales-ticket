'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { SEAT_STATUSES, WS, type SeatChange } from '@tickets/shared';
import type { Schemas } from '@/api/client';
import { useMoney } from '@/lib/format';
import { getSocket } from '@/lib/socket';
import { serverNow, syncServerTime } from '@/lib/time';

type SeatMap = Schemas['SeatMapOut'];
const FREE = 0;
const HELD = 1;
const SOLD = 2;
const UNAVAILABLE = 3;

/** Mutable columnar store of seat states, updated in place by live changes (10k+ seats, no re-allocation). */
export type SeatStore = {
  index: Map<number, number>;
  ids: number[];
  x: number[];
  y: number[];
  zone: number[]; // index into map.zones; GA slots too
  row: (string | null)[];
  num: (number | null)[];
  price: number[];
  status: Int8Array;
  holdUntil: Float64Array;
  seq: Float64Array;
  seated: number; // first `seated` entries are seats, the rest GA slots
};

function buildStore(map: SeatMap): SeatStore {
  const s = map.seats;
  const gaCount = map.ga.reduce((n, g) => n + g.ids.length, 0);
  const total = s.ids.length + gaCount;
  const store: SeatStore = {
    index: new Map(),
    ids: [...s.ids],
    x: [...s.x],
    y: [...s.y],
    zone: [...s.zone],
    row: [...s.row],
    num: [...s.num],
    price: [...s.price],
    status: new Int8Array(total),
    holdUntil: new Float64Array(total),
    seq: new Float64Array(total).fill(map.seq),
    seated: s.ids.length,
  };
  s.status.forEach((v, i) => (store.status[i] = v));
  s.holdUntil.forEach((v, i) => (store.holdUntil[i] = v ?? 0));
  let i = s.ids.length;
  for (const g of map.ga) {
    const zi = map.zones.findIndex((z) => z.key === g.zoneKey);
    const zone = map.zones[zi]!;
    g.ids.forEach((id, k) => {
      store.ids.push(id);
      store.x.push(-1);
      store.y.push(-1);
      store.zone.push(zi);
      store.row.push(null);
      store.num.push(null);
      store.price.push(zone.price);
      store.status[i] = g.status[k]!;
      store.holdUntil[i] = g.holdUntil[k] ?? 0;
      i++;
    });
  }
  store.ids.forEach((id, k) => store.index.set(id, k));
  return store;
}

/** A hold that ran out (by server clock) is free even before the expiry job ran. */
export function effectiveStatus(store: SeatStore, i: number, now: number): number {
  const st = store.status[i]!;
  if (st === HELD && store.holdUntil[i]! > 0 && store.holdUntil[i]! <= now) return FREE;
  return st;
}

/**
 * Loads the snapshot into a store and keeps it live: subscribes to the event room, applies
 * changes newer than each seat's last applied seq, and on reconnect asks for the missed ones.
 */
export function useLiveSeats(eventId: string, map: SeatMap | undefined): { store: SeatStore | null; version: number } {
  const qc = useQueryClient();
  const store = useMemo(() => (map ? buildStore(map) : null), [map]);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!store || !map) return;
    syncServerTime(map.serverNow);
    const socket = getSocket();
    let lastSeq = map.seq;
    let pending = false;
    const bump = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        setVersion((v) => v + 1);
      });
    };
    const onChange = (c: SeatChange) => {
      if (c.eventId !== eventId) return;
      lastSeq = Math.max(lastSeq, c.seq);
      let changed = false;
      for (const s of c.seats) {
        const i = store.index.get(s.id);
        if (i === undefined || c.seq <= store.seq[i]!) continue;
        store.seq[i] = c.seq;
        store.status[i] = SEAT_STATUSES.indexOf(s.status);
        store.holdUntil[i] = s.holdExpiresAt ? Date.parse(s.holdExpiresAt) : 0;
        changed = true;
      }
      if (changed) bump();
    };
    const onResync = (p: { eventId: string }) => {
      if (p.eventId === eventId) void qc.invalidateQueries({ queryKey: ['seats', eventId] });
    };
    const subscribe = () =>
      socket.emit(WS.subscribeEvent, { eventId, lastSeq }, (ack: { serverNow?: string } | undefined) => syncServerTime(ack?.serverNow));
    socket.on(WS.seats, onChange);
    socket.on(WS.seatsResync, onResync);
    socket.on('connect', subscribe);
    if (socket.connected) subscribe();
    // repaint once a second while holds may run out
    const tick = setInterval(bump, 1000);
    return () => {
      clearInterval(tick);
      socket.off(WS.seats, onChange);
      socket.off(WS.seatsResync, onResync);
      socket.off('connect', subscribe);
      socket.emit(WS.unsubscribeEvent, { eventId });
    };
  }, [store, map, eventId, qc]);

  return { store, version };
}

type Props = {
  map: SeatMap;
  store: SeatStore;
  version: number;
  mine: Set<number>;
  selected?: Set<number>;
  onSeat: (seatId: number, status: number) => void;
  editMode?: boolean;
  busy?: boolean;
};

const COLORS = { held: '#fbbf24', sold: '#cbd5e1', unavailable: '#475569', mine: '#4338ca', selected: '#db2777', focus: '#f59e0b' };

export function SeatCanvas({ map, store, version, mine, selected, onSeat, editMode, busy }: Props) {
  const t = useTranslations('seatMap');
  const money = useMoney();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 800, h: 560 });
  const [view, setView] = useState({ scale: 1, ox: 0, oy: 0 });
  const [focus, setFocus] = useState<number>(-1);
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);

  const radius = useMemo(() => {
    const d: number[] = [];
    for (let i = 1; i < store.seated && d.length < 300; i++) {
      if (store.y[i] === store.y[i - 1]) d.push(Math.abs(store.x[i]! - store.x[i - 1]!));
    }
    d.sort((a, b) => a - b);
    return Math.max(1.5, (d[Math.floor(d.length / 2)] ?? 10) * 0.42);
  }, [store]);

  // fit to container
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = Math.max(360, Math.min(720, Math.round(w * (map.height / map.width))));
      setSize({ w, h });
      const scale = Math.min(w / map.width, h / map.height) * 0.96;
      setView({ scale, ox: (w - map.width * scale) / 2, oy: (h - map.height * scale) / 2 });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [map.width, map.height]);

  // draw
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = size.w * dpr;
    c.height = size.h * dpr;
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    ctx.save();
    ctx.translate(view.ox, view.oy);
    ctx.scale(view.scale, view.scale);
    const now = serverNow();
    // GA zones
    for (const z of map.zones) {
      if (z.kind !== 'ga' || !z.rect) continue;
      let free = 0;
      for (let i = store.seated; i < store.ids.length; i++) if (map.zones[store.zone[i]!]?.key === z.key && effectiveStatus(store, i, now) === FREE) free++;
      ctx.fillStyle = free > 0 ? `${z.color}55` : '#e2e8f0';
      ctx.strokeStyle = z.color;
      ctx.lineWidth = 2 / view.scale;
      ctx.fillRect(z.rect.x, z.rect.y, z.rect.w, z.rect.h);
      ctx.strokeRect(z.rect.x, z.rect.y, z.rect.w, z.rect.h);
      ctx.fillStyle = '#0f172a';
      ctx.font = `${Math.max(10, 14 / view.scale)}px system-ui`;
      ctx.textAlign = 'center';
      ctx.fillText(`${z.name}: ${free}/${z.capacity}`, z.rect.x + z.rect.w / 2, z.rect.y + z.rect.h / 2);
    }
    // seats
    const r = radius;
    const byColor = new Map<string, number[]>();
    for (let i = 0; i < store.seated; i++) {
      const id = store.ids[i]!;
      const st = effectiveStatus(store, i, now);
      let color: string;
      if (mine.has(id)) color = COLORS.mine;
      else if (selected?.has(id)) color = COLORS.selected;
      else if (st === FREE) color = map.zones[store.zone[i]!]?.color ?? '#22c55e';
      else if (st === HELD) color = COLORS.held;
      else if (st === SOLD) color = COLORS.sold;
      else color = COLORS.unavailable;
      let list = byColor.get(color);
      if (!list) byColor.set(color, (list = []));
      list.push(i);
    }
    for (const [color, list] of byColor) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const i of list) {
        ctx.moveTo(store.x[i]! + r, store.y[i]!);
        ctx.arc(store.x[i]!, store.y[i]!, r, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    if (focus >= 0 && focus < store.seated) {
      ctx.strokeStyle = COLORS.focus;
      ctx.lineWidth = 3 / view.scale;
      ctx.beginPath();
      ctx.arc(store.x[focus]!, store.y[focus]!, r * 1.8, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }, [store, version, size, view, mine, selected, focus, radius, map.zones]);

  const toWorld = (px: number, py: number) => ({ x: (px - view.ox) / view.scale, y: (py - view.oy) / view.scale });
  const hit = useCallback(
    (px: number, py: number): number => {
      const { x, y } = toWorld(px, py);
      const lim = (radius * 1.6) ** 2;
      let best = -1;
      let bestD = lim;
      for (let i = 0; i < store.seated; i++) {
        const dx = store.x[i]! - x;
        const dy = store.y[i]! - y;
        const d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      return best;
    },
    [store, radius, view],
  );

  const activate = (i: number) => {
    if (i < 0 || busy) return;
    const st = effectiveStatus(store, i, serverNow());
    const id = store.ids[i]!;
    if (editMode || st === FREE || mine.has(id)) onSeat(id, st);
  };

  const onPointerDown = (e: RPointerEvent<HTMLCanvasElement>) => {
    drag.current = { x: e.clientX, y: e.clientY, ox: view.ox, oy: view.oy, moved: false };
  };
  const onPointerMove = (e: RPointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (drag.current && (e.buttons & 1) === 1) {
      const dx = e.clientX - drag.current.x;
      const dy = e.clientY - drag.current.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.current.moved = true;
      if (drag.current.moved) setView((v) => ({ ...v, ox: drag.current!.ox + dx, oy: drag.current!.oy + dy }));
      return;
    }
    const i = hit(e.clientX - rect.left, e.clientY - rect.top);
    setHover(i >= 0 ? { i, x: e.clientX - rect.left, y: e.clientY - rect.top } : null);
  };
  const onPointerUp = (e: RPointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const i = hit(e.clientX - rect.left, e.clientY - rect.top);
    if (i >= 0) {
      setFocus(i);
      activate(i);
    }
  };
  const zoom = (factor: number, cx = size.w / 2, cy = size.h / 2) =>
    setView((v) => {
      const scale = Math.min(Math.max(v.scale * factor, 0.05), 40);
      const k = scale / v.scale;
      return { scale, ox: cx - (cx - v.ox) * k, oy: cy - (cy - v.oy) * k };
    });

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rect.left, e.clientY - rect.top);
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  });

  /** Arrow keys move to the nearest seat in that direction; Home/End jump to the first/last seat; Enter/Space selects; +/- zoom. */
  const onKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (e.key in dirs) {
      e.preventDefault();
      const [dx, dy] = dirs[e.key]!;
      if (focus < 0) {
        setFocus(0);
        return;
      }
      const fx = store.x[focus]!;
      const fy = store.y[focus]!;
      let best = -1;
      let bestScore = Infinity;
      for (let i = 0; i < store.seated; i++) {
        if (i === focus) continue;
        const vx = store.x[i]! - fx;
        const vy = store.y[i]! - fy;
        const along = vx * dx + vy * dy;
        if (along <= 0) continue;
        const across = Math.abs(vx * dy - vy * dx);
        const score = along + across * 3;
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best >= 0) {
        setFocus(best);
        // keep the focused seat visible
        const px = store.x[best]! * view.scale + view.ox;
        const py = store.y[best]! * view.scale + view.oy;
        if (px < 20 || px > size.w - 20 || py < 20 || py > size.h - 20) {
          setView((v) => ({ ...v, ox: size.w / 2 - store.x[best]! * v.scale, oy: size.h / 2 - store.y[best]! * v.scale }));
        }
      }
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      if (store.seated > 0) setFocus(e.key === 'Home' ? 0 : store.seated - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate(focus);
    } else if (e.key === '+' || e.key === '=') zoom(1.25);
    else if (e.key === '-') zoom(0.8);
  };

  const describe = (i: number) => {
    if (i < 0) return '';
    const z = map.zones[store.zone[i]!];
    const st = effectiveStatus(store, i, serverNow());
    const status = mine.has(store.ids[i]!) ? t('mine') : t(`status.${SEAT_STATUSES[st] ?? 'unavailable'}`);
    return t('seatLabel', { zone: z?.name ?? '', row: store.row[i] ?? '', seat: store.num[i] ?? '', price: money(store.price[i]!), status });
  };

  return (
    <div className="min-w-0 space-y-2">
      <div ref={wrapRef} className="relative w-full min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white">
        <canvas
          ref={canvasRef}
          style={{ width: '100%', height: size.h, touchAction: 'none' }}
          className="block cursor-pointer focus:outline focus:outline-2 focus:outline-amber-400"
          tabIndex={0}
          role="application"
          aria-label={t('aria')}
          aria-describedby="seat-help"
          data-testid="seat-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          onFocus={() => focus < 0 && setFocus(0)}
        />
        {hover && (
          <div className="pointer-events-none absolute z-10 rounded-md bg-slate-900 px-2 py-1 text-xs text-white shadow" style={{ left: hover.x + 12, top: hover.y + 12 }}>
            {describe(hover.i)}
          </div>
        )}
        <div className="absolute right-2 top-2 flex flex-col gap-1">
          <button type="button" aria-label={t('zoomIn')} onClick={() => zoom(1.3)} className="h-8 w-8 rounded bg-white/90 text-lg shadow hover:bg-white">+</button>
          <button type="button" aria-label={t('zoomOut')} onClick={() => zoom(1 / 1.3)} className="h-8 w-8 rounded bg-white/90 text-lg shadow hover:bg-white">−</button>
        </div>
      </div>
      <p id="seat-help" className="text-xs text-slate-500">{t('help')}</p>
      <p className="sr-only" aria-live="polite">{focus >= 0 ? describe(focus) : ''}</p>
      <ul className="flex flex-wrap gap-4 text-xs text-slate-600" aria-label={t('legend')}>
        <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full bg-emerald-500" />{t('status.free')}</li>
        <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full" style={{ background: COLORS.held }} />{t('status.held')}</li>
        <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full" style={{ background: COLORS.sold }} />{t('status.sold')}</li>
        <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full" style={{ background: COLORS.unavailable }} />{t('status.unavailable')}</li>
        <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full" style={{ background: COLORS.mine }} />{t('mine')}</li>
        {editMode && <li className="flex items-center gap-1"><span className="h-3 w-3 rounded-full" style={{ background: COLORS.selected }} />{t('selected')}</li>}
      </ul>
    </div>
  );
}

/** Free GA slots per zone (by server clock). */
export function gaAvailability(map: SeatMap, store: SeatStore): Record<string, number> {
  const now = serverNow();
  const out: Record<string, number> = {};
  for (let i = store.seated; i < store.ids.length; i++) {
    const key = map.zones[store.zone[i]!]!.key;
    out[key] = (out[key] ?? 0) + (effectiveStatus(store, i, now) === FREE ? 1 : 0);
  }
  return out;
}

export { FREE, HELD, SOLD, UNAVAILABLE };
