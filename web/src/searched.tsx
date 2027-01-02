import type { OnsetTally, OnsetView } from '@midstep/contract';
import { atSeconds, completedOf } from '@midstep/contract/moment';
import { isTerminal } from '@midstep/contract/states';
import { duration } from './format.ts';
import './styles/searched.css';
import { Mark, Split } from './ui.tsx';

/** What a picture of a search needs to know of it. A recorded one has no state, as it is over. */
export type Searched = Pick<OnsetView, 'verdict' | 'control'> & {
  readonly state?: OnsetView['state'];
  readonly moments: readonly Pick<
    OnsetView['moments'][number],
    'ordinal' | 'atMs' | 'readyMs' | 'passed' | 'failed' | 'infra' | 'running'
  >[];
};

const WIDE = { width: 760, from: 136, to: 724, top: 62, bottom: 172, axis: 200 };
export const tried = (tally: OnsetTally & { running: number }) => completedOf(tally) + tally.running > 0;

/**
 * The recorded run from its start to its end, with a diamond for each capture and above it how many copies of it passed.
 * The list below says the same in words, and takes its place on a narrow screen.
 */
export function Picture({ search, endMs, exitCode }: { search: Searched; endMs: number; exitCode: number | null }) {
  const { from, to, top, bottom, axis, width } = WIDE;
  const at = (ms: number) => from + (Math.min(ms, endMs) / endMs) * (to - from);
  const { verdict, control, moments } = search;
  const places = moments.filter((m) => completedOf(m) > 0).map((m) => at(m.atMs));
  // Two numbers that would run into each other are moved apart, each to its own side.
  const near = (x: number) =>
    places.some((other) => other > x && other - x < 40) ? 'end' : places.some((other) => other < x && x - other < 40) ? 'start' : 'middle';
  const lost = verdict?.kind === 'between' ? verdict : null;
  const band = lost === null ? null : { left: at(lost.last!.atMs), right: at(lost.first?.untilMs ?? endMs) };
  return (
    <figure className="run-picture" aria-hidden="true">
      <svg viewBox={`0 0 ${width} 246`}>
        {band !== null && (
          <g className="band">
            <rect x={band.left} y={34} width={Math.max(2, band.right - band.left)} height={axis - 34} />
            <path d={`M${band.left} ${top}V${axis}M${band.right} ${top}V${axis}`} />
            <text x={Math.min(Math.max((band.left + band.right) / 2, from + 40), to - 40)} y={24} textAnchor="middle">
              lost in here
            </text>
          </g>
        )}
        <Column x={52} tally={control} />
        <text x={52} y={axis + 24} textAnchor="middle">
          plain replay
        </text>
        <path className="way" d={`M${from} ${axis}H${to}`} />
        <path className="diamond kept" d={diamond(from - 24, axis)} />
        {moments.map((moment) => (
          <g key={moment.ordinal}>
            {tried(moment) && <Column x={at(moment.atMs)} tally={moment} anchor={near(at(moment.atMs))} />}
            <path className={tried(moment) ? 'diamond kept' : 'diamond'} d={diamond(at(moment.atMs), axis)} />
          </g>
        ))}
        <path className="end" d={`M${to + 7} ${axis - 6}l12 12m0 -12l-12 12`} />
        {band === null ? (
          <text x={from} y={axis + 24}>
            0 s
          </text>
        ) : (
          <>
            <text className="edge" x={band.left + 2} y={axis + 24} textAnchor={band.left < from + 60 ? 'start' : 'end'}>
              {atSeconds(lost!.last!.atMs)}
            </text>
            {lost!.first !== null && band.right < to - 110 && (
              <text className="edge" x={band.right - 2} y={axis + 24}>
                {atSeconds(lost!.first.untilMs)}
              </text>
            )}
          </>
        )}
        <text x={width - 4} y={axis + 42} textAnchor="end">
          failed at {atSeconds(endMs)}
          {exitCode !== null && `, exit ${exitCode}`}
        </text>
        <path className="floor" d={`M${from} ${bottom + 8}H${to}M${from} ${top}H${to}`} />
      </svg>
      <figcaption>
        <span className="key passed">Share of copies that passed</span>
        <span className="key failed">That failed</span>
        <span className="key capture">Capture, tried or not</span>
      </figcaption>
    </figure>
  );
}
const diamond = (x: number, y: number) => `M${x} ${y - 6}l6 6l-6 6l-6 -6z`;

function Column({ x, tally, anchor = 'middle' }: { x: number; tally: OnsetTally; anchor?: 'start' | 'middle' | 'end' }) {
  const { top, bottom } = WIDE;
  const done = completedOf(tally);
  if (done === 0) return null;
  const height = ((bottom - top) * tally.passed) / done;
  return (
    <g className="column">
      <rect className="failed" x={x - 6} y={top} width={12} height={bottom - top} />
      <rect className="passed" x={x - 6} y={bottom - height} width={12} height={height} />
      <text x={x + { start: -7, middle: 0, end: 7 }[anchor]} y={top - 8} textAnchor={anchor}>
        {tally.passed}/{done}
      </text>
    </g>
  );
}

/** The same as the picture, for reading: one line for each moment that was tried, and where the pass was lost. */
export function Tried({ search, endMs, exitCode }: { search: Searched; endMs: number; exitCode: number | null }) {
  const { verdict, control, moments } = search;
  const shown = moments.filter(tried);
  const lost = verdict?.kind === 'between' ? verdict : null;
  return (
    <ol className="tried" aria-label="Moments of the recorded run">
      <Row when="Before the step" tally={control} note="a plain replay, with no capture while it ran" />
      {shown.flatMap((moment) => [
        <Row
          key={moment.ordinal}
          when={atSeconds(moment.atMs)}
          tally={moment}
          note={`held still for at most ${duration(moment.readyMs)}`}
          {...(moment.ordinal === lost?.last?.ordinal ? { edge: 'last' } : {})}
          {...(moment.ordinal === lost?.first?.ordinal ? { edge: 'first' } : {})}
        />,
        ...(moment.ordinal === lost?.last?.ordinal
          ? [
              <li key="lost" className="between">
                <strong>The pass was lost in here</strong>
              </li>,
            ]
          : []),
      ])}
      <li className="done">
        <span className="at">{atSeconds(endMs)}</span>
        <span>
          <Mark tone="bad">The recorded run failed</Mark>
          {exitCode !== null && <> with exit code {exitCode}</>}
        </span>
      </li>
      {shown.length < moments.length && (
        <li className="rest muted">
          {moments.length - shown.length} of {moments.length} captures{' '}
          {search.state !== undefined && !isTerminal('onset', search.state) ? 'not tried so far' : 'did not have to be tried'}.
        </li>
      )}
    </ol>
  );
}

function Row({ when, tally, note, edge }: { when: string; tally: OnsetTally & { running: number }; note?: string; edge?: string }) {
  const done = completedOf(tally);
  return (
    <li className={edge}>
      <span className="at">{when}</span>
      <span>
        <Split
          parts={[
            { tone: 'good', n: tally.passed },
            { tone: 'bad', n: tally.failed },
            { tone: 'busy', n: tally.running },
          ]}
        />
        {done === 0 ? 'No copy has ended' : `${tally.passed} of ${done} passed`}
        <span className="muted">
          {note !== undefined && <>, {note}</>}
          {tally.running > 0 && <>, {tally.running} running</>}
          {tally.infra > 0 && <>, {tally.infra} could not be run and do not count</>}
        </span>
      </span>
    </li>
  );
}
