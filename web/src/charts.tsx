import type { Comparison, Stat } from '@midstep/contract';
import type { ReactNode } from 'react';
import { duration } from './format.ts';

const percent = (share: number) => `${(share * 100).toFixed(3)}%`;
interface Scale {
  readonly at: (value: number) => number;
  readonly ticks: readonly number[];
}

/** Every full power of ten from below the lowest value to above the highest. Timings here span four of them. */
function powers(low: number, high: number): Scale {
  const from = Math.floor(Math.log10(Math.max(low, 1)));
  const to = Math.max(from + 1, Math.ceil(Math.log10(Math.max(high, 1))));
  return {
    at: (value) => (Math.log10(Math.max(value, 10 ** from)) - from) / (to - from),
    ticks: Array.from({ length: to - from + 1 }, (_, i) => 10 ** (from + i)),
  };
}
function even(high: number, step: number): Scale {
  const top = Math.ceil(high / step) * step;
  return { at: (value) => value / top, ticks: Array.from({ length: top / step + 1 }, (_, i) => i * step) };
}
const tick = (ms: number) => (ms === 0 ? '0' : ms < 1000 ? `${ms} ms` : `${ms / 1000} s`);

/** Rows that share one axis. The numbers are in the table next to it, so a screen reader gets those instead. */
function Chart({ scale, axis, legend, children }: { scale: Scale; axis: string; legend: ReactNode; children: ReactNode }) {
  return (
    <figure className="chart" aria-hidden="true">
      <figcaption>{legend}</figcaption>
      <div className="rows">
        <div className="grid">
          {scale.ticks.map((value) => (
            <i key={value} style={{ left: percent(scale.at(value)) }} />
          ))}
        </div>
        {children}
        <div className="axis">
          <span />
          <div>
            {scale.ticks.map((value) => (
              <span key={value} style={{ left: percent(scale.at(value)) }}>
                {tick(value)}
              </span>
            ))}
          </div>
        </div>
      </div>
      <p className="muted">{axis}</p>
    </figure>
  );
}

/** From the lowest to the highest that was measured, with the median on it. */
export function Ranges({ stats }: { stats: readonly Stat[] }) {
  const shown = stats.flatMap(({ metric, title, unit, n, median, p95, min, max }) =>
    unit !== 'ms' || median === null || min === null || max === null ? [] : [{ metric, title, n, median, p95, min, max }],
  );
  if (shown.length === 0) return null;
  const scale = powers(Math.min(...shown.map((s) => s.min)), Math.max(...shown.map((s) => s.max)));
  return (
    <Chart
      scale={scale}
      axis="Each mark on the axis is ten times the one before it."
      legend={
        <>
          <span className="key dot">Median</span>
          <span className="key span">Lowest to highest</span>
          <span className="key bar">p95, from 20 samples on</span>
        </>
      }
    >
      {shown.map((s) => (
        <div className="row" key={s.metric}>
          <span className="what">{s.title}</span>
          <div className="plot">
            <i className="span" style={{ left: percent(scale.at(s.min)), width: percent(scale.at(s.max) - scale.at(s.min)) }} />
            {s.p95 !== null && <i className="bar" style={{ left: percent(scale.at(s.p95)) }} />}
            <i className="dot" style={{ left: percent(scale.at(s.median)) }} />
            <span className="tip">
              {duration(s.min)} to {duration(s.max)}, median {duration(s.median)}
              {s.p95 !== null && <>, p95 {duration(s.p95)}</>}, {s.n} {s.n === 1 ? 'sample' : 'samples'}
            </span>
          </div>
          <span className="value">{duration(s.median)}</span>
        </div>
      ))}
    </Chart>
  );
}

const PAIRS = [
  ['short', 'Short work'],
  ['medium', 'Medium work'],
  ['long', 'Long work'],
  ['job', 'The whole job'],
] as const;

/** The same work with and without capture: two medians, and how far apart the pairs were. */
export function Pairs({ comparison }: { comparison: Comparison }) {
  const of = (metric: string) => comparison.stats.find((s) => s.metric === metric)?.median ?? null;
  const shown = PAIRS.flatMap(([key, title]) => {
    const [off, on, extra] = [of(`compare_${key}_ms:off`), of(`compare_${key}_ms:on`), of(`compare_${key}_extra_ms`)];
    return off === null || on === null || extra === null ? [] : [{ key, title, off, on, extra }];
  });
  if (shown.length === 0) return null;
  const scale = even(Math.max(...shown.flatMap((s) => [s.off, s.on])), 20_000);
  return (
    <Chart
      scale={scale}
      axis="Medians. The number at the right is the median difference within a pair."
      legend={
        <>
          <span className="key ring">Not captured</span>
          <span className="key dot">Captured</span>
        </>
      }
    >
      {shown.map((s) => {
        const [low, high] = [Math.min(s.off, s.on), Math.max(s.off, s.on)];
        return (
          <div className="row" key={s.key}>
            <span className="what">{s.title}</span>
            <div className="plot">
              <i className="span" style={{ left: percent(scale.at(low)), width: percent(scale.at(high) - scale.at(low)) }} />
              <i className="ring" style={{ left: percent(scale.at(s.off)) }} />
              <i className="dot" style={{ left: percent(scale.at(s.on)) }} />
              <span className="tip">
                {duration(s.off)} without, {duration(s.on)} with points
              </span>
            </div>
            <span className="value">
              {s.extra < 0 ? '−' : '+'}
              {duration(Math.abs(s.extra))}
            </span>
          </div>
        );
      })}
    </Chart>
  );
}
