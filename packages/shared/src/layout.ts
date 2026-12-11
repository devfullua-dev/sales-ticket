import type { VenueLayoutInput } from './schemas';

export type ExpandedPlace = {
  zoneKey: string;
  kind: 'seated' | 'ga';
  row: string | null;
  number: number | null;
  x: number | null;
  y: number | null;
};

/** Expands the compact venue JSON (rows with counts, GA capacities) into individual places. */
export function expandLayout(layout: VenueLayoutInput): ExpandedPlace[] {
  const out: ExpandedPlace[] = [];
  for (const zone of layout.zones) {
    if (zone.kind === 'ga') {
      for (let i = 0; i < (zone.capacity ?? 0); i++) {
        out.push({ zoneKey: zone.key, kind: 'ga', row: null, number: i + 1, x: null, y: null });
      }
      continue;
    }
    for (const row of zone.rows) {
      const skip = new Set(row.skip);
      for (let n = 1; n <= row.count; n++) {
        if (skip.has(n)) continue;
        out.push({
          zoneKey: zone.key,
          kind: 'seated',
          row: row.label,
          number: n,
          x: Math.round(row.x + (n - 1) * row.step),
          y: Math.round(row.y),
        });
      }
    }
  }
  return out;
}

export function layoutCapacity(layout: VenueLayoutInput): number {
  return layout.zones.reduce(
    (s, z) => s + (z.kind === 'ga' ? (z.capacity ?? 0) : z.rows.reduce((r, row) => r + row.count - row.skip.length, 0)),
    0,
  );
}

/** The 10 000-place arena used by the seed and by tests: 70×100 seated + 3 000 dance floor. */
export function arenaLayout(name = 'Kyiv Arena', city = 'Kyiv'): VenueLayoutInput {
  const rows = (prefix: string, from: number, to: number, x: number, y0: number, count: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      label: `${prefix}${from + i}`,
      x,
      y: y0 + i * 12,
      count,
      step: 12,
      skip: [] as number[],
    }));
  return {
    name,
    city,
    width: 1300,
    height: 1240,
    zones: [
      { key: 'floor', name: 'Dance floor', kind: 'ga', color: '#f59e0b', rows: [], capacity: 3000, rect: { x: 350, y: 40, w: 600, h: 300 } },
      { key: 'vip', name: 'VIP', kind: 'seated', color: '#db2777', rows: rows('', 1, 10, 50, 380, 100) },
      { key: 'parterre', name: 'Parterre', kind: 'seated', color: '#6366f1', rows: rows('', 11, 40, 50, 500, 100) },
      { key: 'balcony', name: 'Balcony', kind: 'seated', color: '#0d9488', rows: rows('', 41, 70, 50, 860, 100) },
    ],
  };
}
