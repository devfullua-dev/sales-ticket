'use client';
import { useEffect, useState } from 'react';

/**
 * Timers are computed from the server clock: every API answer carries `serverNow`, and the
 * difference to the local clock is kept as an offset. A wrong clock on the user's machine
 * therefore never extends or shortens a hold.
 */
let offsetMs = 0;
export function syncServerTime(serverNow: string | undefined | null): void {
  if (!serverNow) return;
  const t = Date.parse(serverNow);
  if (!Number.isNaN(t)) offsetMs = t - Date.now();
}
export const serverNow = (): number => Date.now() + offsetMs;

export function useServerNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function useCountdown(until: string | null | undefined): { seconds: number; label: string; expired: boolean } {
  const now = useServerNow();
  const left = until ? Math.max(0, Math.floor((Date.parse(until) - now) / 1000)) : 0;
  const label = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  return { seconds: left, label, expired: !!until && left <= 0 };
}
