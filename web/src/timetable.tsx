import type { ReactNode } from 'react';

export interface Stop {
  readonly key: string;
  readonly name: ReactNode;
  readonly note?: ReactNode;
  /** `through` is a step Midstep does not cover: the line runs past it. */
  readonly kind: 'covered' | 'failed' | 'through';
  readonly before?: ReactNode;
  readonly ran?: ReactNode;
  readonly exit?: ReactNode;
  readonly after?: ReactNode;
  /** Branches that leave the line at this stop. */
  readonly sidings?: ReactNode;
}

const COLUMNS = ['before', 'ran', 'exit', 'after'] as const;

/** The steps of a job as stops on a line, read like a timetable. On a phone each column takes its own heading along. */
export function Timetable({
  label,
  titles,
  stops,
}: {
  label: string;
  titles: Record<(typeof COLUMNS)[number], string>;
  stops: readonly Stop[];
}) {
  return (
    <div className="timetable">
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
      <ol aria-label={label}>
        {stops.map((stop) => (
          <li key={stop.key} className={`stop ${stop.kind}`}>
            <span className="halt" aria-hidden="true" />
            <div className="name">
              <span className="step">{stop.name}</span>
              {stop.note !== undefined && <span className="muted">{stop.note}</span>}
            </div>
            <dl className="columns">
              {COLUMNS.map((column) =>
                stop[column] === undefined || stop[column] === null ? null : (
                  <div key={column} className={column}>
                    <dt>{titles[column]}</dt>
                    <dd>{stop[column]}</dd>
                  </div>
                ),
              )}
            </dl>
            {stop.sidings !== undefined && <div className="sidings">{stop.sidings}</div>}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Siding({ children }: { children: ReactNode }) {
  return <div className="siding">{children}</div>;
}
