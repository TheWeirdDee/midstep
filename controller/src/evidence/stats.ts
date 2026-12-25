import type { Stat } from '@midstep/contract';

/** Nearest-rank percentile: always a value that was measured, never one worked out between two. */
export function nearestRank(sorted: readonly number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)] ?? null;
}

/** With fewer samples than this, the 95th percentile is just the maximum, so it is left out. */
export const P95_MIN_SAMPLES = 20;

export function describe(input: {
  metric: string;
  title: string;
  unit: Stat['unit'];
  method: string;
  values: readonly number[];
  failures?: number;
}): Stat {
  const sorted = [...input.values].sort((a, b) => a - b);
  return {
    metric: input.metric,
    title: input.title,
    unit: input.unit,
    n: sorted.length,
    failures: input.failures ?? 0,
    median: nearestRank(sorted, 50),
    p95: sorted.length >= P95_MIN_SAMPLES ? nearestRank(sorted, 95) : null,
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
    method: input.method,
    notMeasured: sorted.length === 0 ? 'No successful sample was recorded.' : null,
  };
}
