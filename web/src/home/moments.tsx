import type { Scene } from '@midstep/contract';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { duration } from '../format.ts';
import { Lifeline, type Part } from '../lifeline.tsx';
import { median, NAMES, recording, replays, stat, step, value } from '../recording.ts';
import { Timetable, type Stop } from '../timetable.tsx';
import { Diff, Mark, Output, Split } from '../ui.tsx';

/** From a failed test to an experiment, in the order in which somebody does it. */
export function Moments() {
  return (
    <div className="moments">
      <Moment part="capture" title="Capture">
        <p>
          Before the step, the job waits until its machine has been captured, with its memory. The step fails, and the machine is captured
          again before GitHub hears of it. Then GitHub gets the result that it would have got anyway.
        </p>
        <p>
          A step was held for {median('step_held_ms')} in the median of {stat('step_held_ms').n}.
        </p>
        <Captured />
      </Moment>
      <Moment part="inspect" title="Inspect">
        <p>
          The point after the failure opens as a copy with no network. Its memory came along, so the same Postgres server answers, and a
          process still has a value that it never wrote to a file.
        </p>
        <p>An owner gets fixed questions and a terminal. A query typed into that terminal was answered in the recorded run too.</p>
        <Inspected />
      </Moment>
      <Moment part="replay" title="Replay">
        <p>
          Each attempt starts a new copy from the point before the step and runs only that step, first as it was and then with a change to
          the source.
        </p>
        <p>
          The change here is a patch that comes with the demo. In the console, an owner names a later commit of the branch instead. That is
          covered by tests, and has not been recorded on a cluster.
        </p>
        <Replayed />
      </Moment>
    </div>
  );
}

function Moment({ part, title, children }: { part: Part; title: string; children: readonly ReactNode[] }) {
  const id = useId();
  return (
    <article className={`moment ${part}`} aria-labelledby={id}>
      <header>
        <Lifeline part={part} />
        <h3 id={id}>{title}</h3>
        {children.slice(0, -1)}
      </header>
      <div className="shows">{children.at(-1)}</div>
    </article>
  );
}

const TITLES = { before: 'Point before', ran: 'Ran for', exit: 'Exit', after: 'Point after' };
function Captured() {
  const stops = ([1, 2] as const).map((ordinal): Stop => {
    const { state, exitCode, durationMs, points } = step(ordinal);
    const taken = (role: 'pre' | 'failure') => points.find((p) => p.role === role)?.readyMs ?? null;
    const [before, after] = [taken('pre'), taken('failure')];
    return {
      key: String(ordinal),
      name: NAMES[ordinal],
      kind: state === 'failed' ? 'failed' : 'covered',
      state,
      before: before === null ? null : <span className="num">{duration(before)}</span>,
      ran: <span className="num">{duration(durationMs)}</span>,
      exit: <span className={exitCode === 0 ? 'num good' : 'num bad'}>{exitCode}</span>,
      after: after === null ? <span className="muted">None, it passed</span> : <span className="num">{duration(after)}</span>,
      diamonds: { before: before === null ? undefined : 'kept', after: after === null ? undefined : 'kept' },
    };
  });
  return <Timetable label="The two covered steps of the recorded job" titles={TITLES} stops={stops} />;
}

const SAME = [
  ['Postgres server started', 'postgres_started', 'copy.postgres'],
  ['Value in memory, as a hash', 'memory_sha256', 'copy.memory'],
  ['Process that holds it, and its start', 'keeper', 'copy.memory'],
] as const;
const ASKED = [
  ['Rows in Postgres', 'copy.postgres'],
  ['Running processes', 'copy.processes'],
  ['Ways out of the copy', 'copy.network'],
] as const satisfies readonly (readonly [string, Scene])[];
function Inspected() {
  const [at, setAt] = useState(0);
  const [name, scene] = ASKED[at]!;
  return (
    <>
      <div className="choice" role="group" aria-label="What to ask the copy">
        {ASKED.map(([title], n) => (
          <button key={title} type="button" aria-pressed={n === at} onClick={() => setAt(n)}>
            {title}
          </button>
        ))}
      </div>
      <Output key={scene} label={name}>
        {recording.scenes[scene]?.trimEnd()}
      </Output>
      <dl className="same">
        {SAME.map(([title, key, where]) => (
          <div key={key}>
            <dt>{title}</dt>
            <dd>
              <span className="muted">Log on GitHub</span>
              <span className="mono">{cut(value('log.start', key))}</span>
            </dd>
            <dd>
              <span className="muted">In the copy</span>
              <span className="mono">{cut(value(where, key))}</span>
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}
/** The beginning of a hash, and a time without its day. The walkthrough has all of both. */
const cut = (text: string): string => (/^[0-9a-f]{64}$/.test(text) ? `${text.slice(0, 16)}…` : text.replace(/^\d{4}-\d\d-\d\d /, ''));

function Replayed() {
  const [same, changed] = [replays(false), replays(true)];
  return (
    <>
      <dl className="ends">
        <div>
          <dt>On GitHub</dt>
          <dd>
            <Mark tone="bad">exit {step(2).exitCode}</Mark>
            <span className="muted">stays as it was</span>
          </dd>
        </div>
        <div className="copied">
          <dt>Again, unchanged</dt>
          <dd>
            <Mark tone="bad">
              {same.commandFailed} of {same.completed} exit 1
            </Mark>
            <Split parts={[{ tone: 'bad', n: same.commandFailed }]} />
          </dd>
        </div>
        <div className="copied">
          <dt>Again, with this change</dt>
          <dd>
            <Mark tone="good">
              {changed.passed} of {changed.completed} exit 0
            </Mark>
            <Split parts={[{ tone: 'good', n: changed.passed }]} />
          </dd>
        </div>
      </dl>
      <Diff text={recording.scenes['replay.change'] ?? ''} label="The change that was tried" />
      <p className="muted">
        One step was tested, not the workflow. After a fix, the full workflow still has to run.{' '}
        <Link to="/docs/mechanism#running-a-step-again">Which changes are refused</Link>
      </p>
    </>
  );
}
