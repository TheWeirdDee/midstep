import type { EvidenceReport, PublicResults, PublicRun, Scene, Stat, Walkthrough } from '@midstep/contract';
import { summarize, together } from '@midstep/contract/outcome';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { brief, duration, githubUrl, short } from './format.ts';
import { Output, Recorded, Tabs } from './ui.tsx';

/** What was written down of the demo job. Every number and every line of output on this page comes from here. */
interface Seen {
  readonly report: EvidenceReport;
  readonly scenes: Walkthrough['scenes'];
  readonly run: PublicRun | undefined;
}
interface Stage {
  readonly tab: string;
  readonly title: string;
  readonly text: string;
  readonly facts: (seen: Seen) => readonly (readonly [string, string | null])[];
  readonly scene: Scene;
  readonly output: string;
  /** For output that is longer than the point it makes. */
  readonly lines?: number;
}

const step = ({ run }: Seen, ordinal: number) => run?.steps.find((s) => s.coverage === 'observed' && s.ordinal === ordinal);
const ready = (seen: Seen, ordinal: number, role: 'pre' | 'failure') => {
  const ms = step(seen, ordinal)?.points.find((p) => p.role === role)?.readyMs ?? null;
  return ms === null ? null : `after ${duration(ms)}`;
};
const ran = (seen: Seen, ordinal: number) => {
  const found = step(seen, ordinal);
  return found?.exitCode === undefined || found.exitCode === null ? null : `exit ${found.exitCode}, ${duration(found.durationMs)}`;
};
const median = ({ report }: Seen, metric: string) => {
  const stat: Stat | undefined = report.stats.find((s) => s.metric === metric);
  return stat?.median == null ? null : `${duration(stat.median)}, median of ${stat.n}`;
};
const replays = ({ run }: Seen, patched: boolean) => {
  const counts = run?.replays.filter((r) => r.patched === patched).map((r) => r.counts) ?? [];
  return counts.length === 0 ? null : summarize(together(counts));
};

const STAGES: readonly Stage[] = [
  {
    tab: 'Job runs',
    title: 'The job runs in a machine of its own',
    text: 'GitHub gives the job to a fresh virtax microVM. The first covered step starts Postgres and a process that keeps a random value in memory and nowhere else.',
    facts: (seen) => [['Start Postgres and the keeper', ran(seen, 1)]],
    scene: 'log.start',
    output: 'What the first step printed on GitHub',
  },
  {
    tab: 'Before',
    title: 'Captured just before the step',
    text: 'The step shell stops and asks. The whole machine is captured, memory and disk, and the step starts only when that point is ready to use.',
    facts: (seen) => [
      ['Point ready', ready(seen, 2, 'pre')],
      ['Step held', median(seen, 'step_held_ms')],
    ],
    scene: 'copy.step',
    output: 'What the point knows about the step',
    lines: 5,
  },
  {
    tab: 'It fails',
    title: 'Captured again as it failed',
    text: 'The step ends with an error. The machine is captured a second time before GitHub hears of it. Then the job ends as it would have, and its machine is deleted.',
    facts: (seen) => [
      ['Check the orders', ran(seen, 2)],
      ['Point ready', ready(seen, 2, 'failure')],
    ],
    scene: 'log.failed',
    output: 'What the failed step printed on GitHub',
  },
  {
    tab: 'Open it',
    title: 'The failed machine, opened again',
    text: 'A copy starts from the point after the step, with no network. The same Postgres server is still up, and the row that broke the check is still in it.',
    facts: (seen) => [['Copy ready', median(seen, 'inspect_launch_ms')]],
    scene: 'copy.postgres',
    output: 'What the database in the copy answered',
  },
  {
    tab: 'Run again',
    title: 'The step, run again from before it failed',
    text: 'Each attempt is a new copy from the point before the step, unchanged or with a small source change. None of them can become the job’s runner or report to GitHub.',
    facts: (seen) => [
      ['Unchanged', replays(seen, false)],
      ['With the fix', replays(seen, true)],
      ['Copy ready', median(seen, 'replay_launch_ms')],
    ],
    scene: 'replay.changed',
    output: 'What the step printed with the fix',
  },
];
const LAST = STAGES.length - 1;
const PACE_MS = 3600;

/**
 * The life of one job as a line, and the two ways back into it as branches. It plays through once when it comes into
 * sight, unless the reader has asked for less motion, and stops for good as soon as somebody chooses a stage.
 */
export function Track({ results }: { results: PublicResults | null }) {
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  const panel = useId();

  useEffect(() => {
    const element = box.current;
    if (element === null || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting !== true || started.current) return;
        started.current = true;
        setPlaying(true);
      },
      { threshold: 0.5 },
    );
    seen.observe(element);
    return () => seen.disconnect();
  }, []);
  useEffect(() => {
    if (!playing) return undefined;
    const timer = window.setTimeout(() => {
      if (at >= LAST - 1) setPlaying(false);
      if (at < LAST) setAt(at + 1);
    }, PACE_MS);
    return () => window.clearTimeout(timer);
  }, [at, playing]);

  const choose = (next: number) => {
    started.current = true;
    setPlaying(false);
    setAt(next);
  };
  const stage = STAGES[at]!;
  const report = results?.github ?? null;
  const recorded = results?.walkthrough ?? null;
  const seen =
    report === null || recorded === null
      ? null
      : { report, scenes: recorded.scenes, run: results?.runs.find((r) => r.runUrl === recorded.job.url) };
  return (
    <div className="track" ref={box}>
      <Line at={at} />
      <div className="stages">
        <Tabs label="The life of a job" names={STAGES.map(({ tab }) => tab)} at={at} choose={choose} panel={panel} />
        <button
          type="button"
          className="quiet"
          onClick={() => {
            started.current = true;
            if (!playing && at === LAST) setAt(0);
            setPlaying(!playing);
          }}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
      </div>
      <div className="stage" role="tabpanel" id={panel} aria-labelledby={`${panel}-${at}`} tabIndex={-1}>
        <div key={at} className="arrives">
          <h2>{stage.title}</h2>
          <p>{stage.text}</p>
          {seen !== null && (
            <dl className="reasons">
              {stage.facts(seen).map(([name, value]) =>
                value === null ? null : (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value}</dd>
                  </div>
                ),
              )}
            </dl>
          )}
        </div>
        <Excerpt stage={stage} seen={seen} waiting={results === null} />
      </div>
      {recorded !== null && report !== null && <Source report={report} />}
    </div>
  );
}

function Excerpt({ stage, seen, waiting }: { stage: Stage; seen: Seen | null; waiting: boolean }): ReactNode {
  if (waiting) return null;
  const text = seen?.scenes[stage.scene];
  if (text === undefined) {
    return (
      <p className="notice">
        <strong>Not recorded.</strong> No job from GitHub has been looked at on this installation yet, so there is no output to show.
      </p>
    );
  }
  const lines = text.trimEnd().split('\n');
  const cut = stage.lines !== undefined && lines.length > stage.lines;
  return (
    <div className="arrives" key={stage.scene}>
      <Output label={stage.output}>
        {(cut ? lines.slice(0, stage.lines) : lines).join('\n')}
        {cut && <span className="dim">{`\n… ${lines.length - stage.lines} more lines`}</span>}
      </Output>
      <p className="muted caption">{stage.output}</p>
    </div>
  );
}

/** Which job all of this was seen in. */
export function Source({ report }: { report: EvidenceReport }) {
  const url = githubUrl(report.job?.url ?? null);
  return (
    <p className="source">
      <Recorded>{brief(report.generatedAt)} UTC</Recorded>
      {report.gitSha !== null && (
        <span>
          commit <span className="mono">{short(report.gitSha)}</span>
        </span>
      )}
      {url !== null && (
        <a href={url} rel="noreferrer">
          The job on GitHub
        </a>
      )}
    </p>
  );
}

/** Where things are drawn, once for a wide screen and once for a phone. */
interface Plan {
  readonly name: string;
  readonly size: readonly [number, number];
  /** The original up to the point before the step, up to the point after it, and to its end. */
  readonly line: readonly [string, string, string];
  readonly bars: readonly [Box, Box];
  readonly points: readonly [XY, XY];
  readonly end: XY;
  readonly forks: readonly [Fork, Fork];
  readonly labels: readonly (XY & {
    readonly text: string;
    readonly from: number;
    readonly tone?: 'soft' | 'bad';
    readonly side?: 'middle';
  })[];
}
interface XY {
  readonly x: number;
  readonly y: number;
}
interface Box extends XY {
  readonly width: number;
  readonly height: number;
}
interface Fork {
  readonly path: string;
  readonly boxes: readonly Box[];
}

const WIDE: Plan = {
  name: 'wide',
  size: [1000, 268],
  line: ['M20 74H452', 'M452 74H724', 'M724 74H960'],
  bars: [
    { x: 196, y: 64, width: 196, height: 20 },
    { x: 512, y: 64, width: 152, height: 20 },
  ],
  points: [
    { x: 452, y: 74 },
    { x: 724, y: 74 },
  ],
  end: { x: 960, y: 74 },
  forks: [
    {
      path: 'M724 74V122Q724 142 744 142H780',
      boxes: [{ x: 780, y: 130, width: 180, height: 24 }],
    },
    {
      path: 'M452 74V206Q452 226 472 226H512',
      boxes: [0, 1, 2, 3, 4].map((n) => ({ x: 512 + n * 34, y: 214, width: 28, height: 24 })),
    },
  ],
  labels: [
    { x: 20, y: 44, text: 'The original', from: 0, tone: 'soft' },
    { x: 196, y: 44, text: 'Start Postgres', from: 0 },
    { x: 452, y: 44, text: 'Point before', from: 1, side: 'middle' },
    { x: 588, y: 44, text: 'Check the orders', from: 2, tone: 'bad', side: 'middle' },
    { x: 724, y: 44, text: 'Point after', from: 2, side: 'middle' },
    { x: 906, y: 44, text: 'GitHub hears of it', from: 2, tone: 'soft', side: 'middle' },
    { x: 780, y: 180, text: 'A copy to look around in', from: 3 },
    { x: 700, y: 231, text: 'Copies that run the step again', from: 4 },
  ],
};
const TALL: Plan = {
  name: 'tall',
  size: [340, 430],
  line: ['M28 16V166', 'M28 166V312', 'M28 312V408'],
  bars: [
    { x: 19, y: 56, width: 18, height: 74 },
    { x: 19, y: 204, width: 18, height: 72 },
  ],
  points: [
    { x: 28, y: 166 },
    { x: 28, y: 312 },
  ],
  end: { x: 28, y: 408 },
  forks: [
    { path: 'M28 312H176Q194 312 194 330V346', boxes: [{ x: 182, y: 346, width: 24, height: 56 }] },
    { path: 'M28 166H176Q194 166 194 184V196', boxes: [0, 1, 2].map((n) => ({ x: 182, y: 196 + n * 24, width: 24, height: 19 })) },
  ],
  labels: [
    { x: 52, y: 22, text: 'The original', from: 0, tone: 'soft' },
    { x: 52, y: 98, text: 'Start Postgres', from: 0 },
    { x: 52, y: 157, text: 'Point before', from: 1 },
    { x: 52, y: 245, text: 'Check the orders', from: 2, tone: 'bad' },
    { x: 52, y: 303, text: 'Point after', from: 2 },
    { x: 52, y: 413, text: 'GitHub hears', from: 2, tone: 'soft' },
    { x: 218, y: 378, text: 'A copy to look', from: 3 },
    { x: 218, y: 232, text: 'The step again', from: 4 },
  ],
};

/** The picture. The tabs and the text say all of it too, so it is left out for a screen reader. */
function Line({ at }: { at: number }) {
  return (
    <>
      <Drawing plan={WIDE} at={at} />
      <Drawing plan={TALL} at={at} />
    </>
  );
}

function Drawing({ plan, at }: { plan: Plan; at: number }) {
  const on = (from: number, ...more: string[]) => [...more, at >= from ? 'on' : 'off', ...(at === from ? ['now'] : [])].join(' ');
  const [width, height] = plan.size;
  const [before, after] = plan.points;
  const [look, again] = plan.forks;
  return (
    <svg className={`drawing ${plan.name}`} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <g className={at > 2 ? 'original gone' : 'original'}>
        {plan.line.map((d) => (
          <path key={`bed${d}`} d={d} className="bed" />
        ))}
        <path d={plan.line[0]} pathLength={1} className={on(0, 'rail')} />
        <path d={plan.line[1]} pathLength={1} className={on(2, 'rail')} />
        <path d={plan.line[2]} pathLength={1} className={on(2, 'rail', 'late')} />
        <rect {...plan.bars[0]} rx={3} className={on(0, 'work')} />
        <rect {...plan.bars[1]} rx={3} className={on(2, 'work', 'broke')} />
        <circle cx={plan.end.x} cy={plan.end.y} r={5} className={on(2, 'end', 'late')} />
      </g>
      {[
        { fork: look, from: 3, name: 'look' },
        { fork: again, from: 4, name: 'again' },
      ].map(({ fork, from, name }) => (
        <g key={name} className={on(from, 'fork', name)}>
          <path d={fork.path} className="bed" />
          <path d={fork.path} pathLength={1} className={on(from, 'rail', 'way')} />
          {fork.boxes.map((box, index) => (
            <rect
              key={index}
              {...box}
              rx={3}
              className={on(
                from,
                'work',
                ...(index === fork.boxes.length - 1 && name === 'again' ? ['fixed'] : ['broke', 'copy']),
                `n${index}`,
              )}
            />
          ))}
        </g>
      ))}
      {[
        { point: before, from: 1 },
        { point: after, from: 2 },
      ].map(({ point, from }) => (
        <g key={from} transform={`translate(${point.x} ${point.y})`}>
          <rect x={-9} y={-9} width={18} height={18} rx={2} className={on(from, 'ring')} />
          <rect x={-8} y={-8} width={16} height={16} rx={2} className={on(from, 'diamond')} />
        </g>
      ))}
      {plan.labels.map(({ text, from, tone, side, ...place }) => (
        <text key={text} {...place} textAnchor={side ?? 'start'} className={on(from, 'label', ...(tone === undefined ? [] : [tone]))}>
          {text}
        </text>
      ))}
    </svg>
  );
}
