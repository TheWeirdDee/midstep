import { useId, useState, type ReactNode } from 'react';
import { clock, duration } from '../format.ts';
import { bad, point, recording, replays, step, value } from '../recording.ts';
import { Source, Split } from '../ui.tsx';

const exit = (ordinal: 1 | 2) => (
  <>
    exit {step(ordinal).exitCode}, <span className="mono">{duration(step(ordinal).durationMs)}</span>
  </>
);
const taken = (role: 'pre' | 'failure') => <span className="mono">{duration(point(role).readyMs)}</span>;

/**
 * The product in one picture: a job, the two points that were taken around its failed step, and what copies of them
 * showed. All of it is there from the first paint. The movement only repeats the order in which it happened.
 */
export function Specimen() {
  const [round, setRound] = useState(0);
  const title = useId();
  const [same, changed] = [replays(false), replays(true)];
  return (
    <figure className="specimen" aria-labelledby={title}>
      <figcaption>
        <span className="tag">Recorded demonstration</span>
        <span id={title}>
          Job <span className="mono">orders</span> of <span className="mono">Midstep demo</span>
        </span>
        <button type="button" className="quiet" onClick={() => setRound(round + 1)}>
          Replay animation
        </button>
      </figcaption>
      <ol key={round} className="stations">
        <Station n={1} name="Start Postgres" says={exit(1)} />
        <Station n={2} kind="point" name="Point before" says={taken('pre')}>
          <h2>Run the step again</h2>
          <p className="muted">in copies of the point before</p>
          <dl>
            <div>
              <dt>Unchanged</dt>
              <dd className="bad">
                <Split parts={[{ tone: 'bad', n: same.commandFailed }]} />
                {same.commandFailed} of {same.completed} exit 1
              </dd>
            </div>
            <div>
              <dt>One file changed</dt>
              <dd className="good">
                <Split parts={[{ tone: 'good', n: changed.passed }]} />
                {changed.passed} of {changed.completed} exit 0
              </dd>
            </div>
          </dl>
        </Station>
        <Station n={3} kind="failed" name="Check the orders" says={exit(2)} />
        <Station n={4} kind="point" name="Point after" says={taken('failure')}>
          <h2>Open the failed machine</h2>
          <p className="muted">in a copy of the point after</p>
          <dl>
            <div>
              <dt>Postgres</dt>
              <dd>
                up since{' '}
                <span className="mono">{clock(value('copy.postgres', 'postgres_started').replace(' ', 'T').replace('+00', 'Z'))}</span>
              </dd>
            </div>
            <div>
              <dt>Order {bad.id}</dt>
              <dd className="bad mono">
                {bad.kind} {bad.cents}
              </dd>
            </div>
            <div>
              <dt>Network</dt>
              <dd>none</dd>
            </div>
          </dl>
        </Station>
        <Station n={5} kind="end" name="GitHub" says={`gets exit ${step(2).exitCode}`} />
      </ol>
      <Source report={{ generatedAt: recording.at, gitSha: recording.sha, job: { url: recording.url } as never }} />
    </figure>
  );
}

function Station({
  n,
  kind = 'done',
  name,
  says,
  children,
}: {
  n: number;
  kind?: 'done' | 'point' | 'failed' | 'end';
  name: string;
  says: ReactNode;
  /** What copies of a point showed. */
  children?: ReactNode;
}) {
  return (
    <li className={`station s${n} ${kind}`}>
      <div className="at">
        <span className="name">{name}</span>
        <i aria-hidden="true" />
        <span className="says">{says}</span>
      </div>
      {children !== undefined && <div className="copy">{children}</div>}
    </li>
  );
}
