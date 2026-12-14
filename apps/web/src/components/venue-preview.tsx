'use client';
import { useEffect, useMemo, useRef } from 'react';
import { expandLayout, type VenueLayoutInput } from '@tickets/shared';

/**
 * Draws an uploaded venue layout on a canvas before it is saved: dance floors as filled
 * rectangles, seats as dots in their zone colour. Canvas keeps a 10 000-place arena cheap.
 */
export function VenuePreview({ layout, label }: { layout: VenueLayoutInput; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const places = useMemo(() => expandLayout(layout), [layout]);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const cssWidth = canvas.clientWidth || 600;
    const scale = cssWidth / Math.max(1, layout.width);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(layout.height * scale * dpr);
    canvas.style.height = `${layout.height * scale}px`;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.clearRect(0, 0, layout.width, layout.height);

    const colors = new Map(layout.zones.map((z) => [z.key, z.color]));
    for (const z of layout.zones) {
      if (z.kind !== 'ga' || !z.rect) continue;
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = colors.get(z.key)!;
      ctx.fillRect(z.rect.x, z.rect.y, z.rect.w, z.rect.h);
      ctx.globalAlpha = 1;
      ctx.fillStyle = '#334155';
      ctx.font = `${Math.max(10, 12 / scale)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${z.name} · ${z.capacity ?? 0}`, z.rect.x + z.rect.w / 2, z.rect.y + z.rect.h / 2);
    }
    const r = Math.max(1.5, Math.min(5, 3 / Math.sqrt(scale)));
    for (const p of places) {
      if (p.kind !== 'seated' || p.x === null || p.y === null) continue;
      ctx.fillStyle = colors.get(p.zoneKey)!;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }, [layout, places]);

  return (
    <figure className="rounded-lg border border-slate-200 bg-white p-2">
      <canvas ref={ref} role="img" aria-label={label} className="block w-full" data-testid="venue-preview" />
      <figcaption className="mt-2 flex flex-wrap gap-3 text-xs text-slate-600">
        {layout.zones.map((z) => (
          <span key={z.key} className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block h-3 w-3 rounded-sm" style={{ background: z.color }} />
            {z.name}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
