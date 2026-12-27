import type { StepState } from '@midstep/contract';
import type { ReactNode } from 'react';

/** Whether a copy can still start from a point. */
export type Diamond = 'kept' | 'gone';
export interface Stop {
  readonly key: string;
  readonly name: ReactNode;
  readonly note?: ReactNode;
  /** `through` is a step Midstep does not cover: the line runs past it. */
  readonly kind: 'covered' | 'failed' | 'through';
  /** How the step ended. A stop without it is never folded away. */
  readonly state?: StepState;
  readonly before?: ReactNode;
  readonly ran?: ReactNode;
  readonly exit?: ReactNode;
  readonly after?: ReactNode;
  readonly diamonds?: { readonly before?: Diamond | undefined; readonly after?: Diamond | undefined };
  /** When it ran, as shares of the whole job. */
  readonly bar?: { readonly from: number; readonly length: number } | undefined;
  /** What can be done from this stop. */
  readonly sidings?: ReactNode;
}

const COLUMNS = ['before', 'ran', 'exit', 'after'] as const;
type Titles = Record<(typeof COLUMNS)[number], string>;

/** Up to this many steps are all shown. They fit on a screen, and a fold would only be in the way. */
const FEW = 4;
const needsALook = ({ state }: Stop) => state === undefined || ['failed', 'blocked', 'running'].includes(state);

/** Steps in their order, cut where one that needs a look begins or ends. */
function parts(stops: readonly Stop[]): { folded: boolean; stops: Stop[] }[] {
  const found: { folded: boolean; stops: Stop[] }[] = [];
  for (const stop of stops) {
    const folded = stops.length > FEW && !needsALook(stop);
    const last = found.at(-1);
    if (last?.folded === folded) last.stops.push(stop);
    else found.push({ folded, stops: [stop] });
  }
  return found;
}

function inShort(stops: readonly Stop[], where: string): string {
  const all = (state: StepState) => stops.filter((stop) => stop.state === state).length;
  const passed = all('passed');
  const through = stops.filter((stop) => stop.kind === 'through').length;
  const other = stops.length - passed;
  return [
    `${stops.length} ${stops.length === 1 ? 'step' : 'steps'}${where}: `,
    other === 0 ? (stops.length === 1 ? 'passed' : 'all passed') : `${passed} passed, ${other} canceled or not known`,
    through > 0 ? `, ${through} without a point` : '',
  ].join('');
}

/**
 * The steps of a job as stops on a line, read like a timetable. A step that failed or still runs is always in sight. A
 * job can have a hundred others, so those are folded where they are. On a phone each column takes its own heading along.
 */
export function Timetable({ label, titles, stops }: { label: string; titles: Titles; stops: readonly Stop[] }) {
  const cut = parts(stops);
  const look = cut.findIndex(({ folded }) => !folded);
  return (
    <div className="timetable">
      {look >= 0 && (
        <div className="stop heads" aria-hidden="true">
          <span className="name">Step</span>
          <div className="columns">
            {COLUMNS.map((column) => (
              <span key={column} className={column}>
                {titles[column]}
              </span>
            ))}
          </div>
        </div>
      )}
      {cut.map((part, index) => {
        const ends = { first: index === 0, last: index === cut.length - 1 };
        if (!part.folded) return <Line key={part.stops[0]!.key} label={label} titles={titles} stops={part.stops} {...ends} />;
        const text = inShort(part.stops, look < 0 ? '' : index < look ? ' before it' : ' after it');
        return (
          <details key={part.stops[0]!.key} className="fold">
            <summary>{text}</summary>
            <Line label={text} titles={titles} stops={part.stops} {...ends} />
          </details>
        );
      })}
    </div>
  );
}

function Line({
  label,
  titles,
  stops,
  first,
  last,
}: {
  label: string;
  titles: Titles;
  stops: readonly Stop[];
  first: boolean;
  last: boolean;
}) {
  return (
    <ol aria-label={label}>
      {stops.map((stop, index) => (
        <li
          key={stop.key}
          className={[
            'stop',
            stop.kind,
            ...(first && index === 0 ? ['first'] : []),
            ...(last && index === stops.length - 1 ? ['last'] : []),
          ].join(' ')}
        >
          {stop.diamonds?.before !== undefined && <span className={`before-point ${stop.diamonds.before}`} aria-hidden="true" />}
          <span className="halt" aria-hidden="true" />
          {stop.diamonds?.after !== undefined && <span className={`after-point ${stop.diamonds.after}`} aria-hidden="true" />}
          <div className="name">
            <span className="step">{stop.name}</span>
            {stop.note !== undefined && <span className="muted">{stop.note}</span>}
          </div>
          <dl className="columns">
            {COLUMNS.map((column) =>
              stop[column] === undefined || stop[column] === null ? null : (
                <div key={column} className={column}>
                  <dt>{titles[column]}</dt>
                  <dd>
                    {stop[column]}
                    {column === 'ran' && stop.bar !== undefined && <Took {...stop.bar} />}
                  </dd>
                </div>
              ),
            )}
          </dl>
          {stop.sidings !== undefined && <div className="sidings">{stop.sidings}</div>}
        </li>
      ))}
    </ol>
  );
}

/** Where in the job a step ran and for how long. */
function Took({ from, length }: { from: number; length: number }) {
  const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
  return (
    <span className="took" aria-hidden="true">
      <i style={{ left: percent(from), width: percent(length) }} />
    </span>
  );
}
