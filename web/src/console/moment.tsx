import type { JobDetail, OnsetDifferences, OnsetVerdict, OnsetView, StepView } from '@midstep/contract';
import { atSeconds, completedOf, describeOnset } from '@midstep/contract/moment';
import { isTerminal } from '@midstep/contract/states';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad, useNow } from '../api.ts';
import { duration, reason } from '../format.ts';
import { closed, usable } from '../points.ts';
import { useBlocker, useOwner } from '../session.tsx';
import { Confirm, Loading, Mark, Output, Page, Problem, Split } from '../ui.tsx';
import { Picture, Tried } from '../searched.tsx';
import { Field } from './fields.tsx';
import { Searches, stepName } from './run.tsx';

const before = (step: StepView) => step.points.find((p) => p.role === 'pre');
const going = (search: OnsetView) => !isTerminal('onset', search.state);

export default function Moment() {
  const { jobId } = useParams();
  const [query, setQuery] = useSearchParams();
  const run = useLoad<JobDetail>(`/api/jobs/${jobId}`, () => 20_000);
  const search = query.get('search');
  return (
    <Page
      title="Find the moment it was lost"
      above={<Link to={`/app/runs/${jobId}`}>{run.data?.job.name ?? 'The run'}</Link>}
      lead="For a step that fails only sometimes. It runs again in a copy that is captured while it runs, until one run fails. Copies of those captures then run to their end. From one moment on, none of them passes any more."
    >
      {run.loading && <Loading what="the run" />}
      {run.error !== null && <Problem error={run.error} retry={run.reload} />}
      <div className="halves">
        <div>
          {search !== null && <Search key={search} id={search} run={run.data} ended={run.reload} />}
          {search === null && run.data !== null && <Earlier run={run.data} />}
        </div>
        {run.data !== null && (
          <aside aria-label="Start a search">
            <Ask
              key={query.get('step') ?? ''}
              run={run.data}
              wanted={query.get('step')}
              onAsked={(id) => {
                setQuery({ search: id });
                run.reload();
              }}
              reload={run.reload}
            />
          </aside>
        )}
      </div>
    </Page>
  );
}

function Earlier({ run }: { run: JobDetail }) {
  return (
    <section aria-labelledby="earlier">
      <h2 id="earlier">Searches in this run</h2>
      {run.onsets.length === 0 ? <p className="notice">No search yet. Its answer appears here.</p> : <Searches run={run} />}
    </section>
  );
}

function Ask({
  run,
  wanted,
  onAsked,
  reload,
}: {
  run: JobDetail;
  wanted: string | null;
  onAsked: (id: string) => void;
  reload: () => void;
}) {
  const { me } = useOwner();
  const off = useBlocker('replay');
  const { busy, error, run: act } = useAction(reload);
  const steps = run.steps.filter((s) => before(s) !== undefined);
  const start = steps.find((s) => s.id === wanted) ?? steps.findLast((s) => s.state === 'failed') ?? steps.at(-1);
  const [stepId, setStepId] = useState(start?.id ?? '');
  const [copies, setCopies] = useState('12');
  const [settle, setSettle] = useState('guest');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const step = steps.find((s) => s.id === stepId);
  const now = useNow(steps.map((s) => before(s)?.expiresAt));
  if (step === undefined) {
    return <p className="notice">No covered step of this run has a point before it, so none can be run again.</p>;
  }
  const blocked = off ?? closed(before(step), now, 'There is no point before this step.');
  return (
    <section aria-labelledby="ask">
      <h2 id="ask">New search</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          act(async () => {
            const body = { copies: Number(copies), settle };
            const search = await send<OnsetView>(me.csrfToken, 'POST', `/api/jobs/${run.job.id}/steps/${step.id}/onsets`, body, key);
            setKey(crypto.randomUUID());
            onAsked(search.id);
          });
        }}
      >
        <Field label="Step" hint={blocked ?? 'The point before it is ready.'}>
          {(ids) => (
            <select {...ids} value={stepId} onChange={(event) => setStepId(event.target.value)}>
              {steps.map((s) => (
                <option key={s.id} value={s.id}>
                  {stepName(s)}
                  {usable(before(s), now) ? '' : ' (point not available)'}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field
          label="Copies of each moment"
          hint="1 to 40. With 12 of which none passes, a chance to pass above 22% is ruled out. The two ends of the answer get up to 30, until they differ clearly."
        >
          {(ids) => (
            <input {...ids} type="number" min={1} max={40} required value={copies} onChange={(event) => setCopies(event.target.value)} />
          )}
        </Field>
        <Field
          label="Memory of a copy"
          hint="A new copy is slower at first, because each page of its memory is fetched when it is touched. That alone can change who wins a race. Touching it first makes this smaller, and may not undo all of it."
        >
          {(ids) => (
            <select {...ids} value={settle} onChange={(event) => setSettle(event.target.value)}>
              <option value="guest">Touch it first</option>
              <option value="none">Leave it as it is</option>
            </select>
          )}
        </Field>
        {error !== null && <Problem error={error} />}
        <button type="submit" className="first" disabled={busy || blocked !== null}>
          {busy ? 'Asking…' : 'Find the moment'}
        </button>
        <p className="muted">It takes many copies, one or two at a time, and lets every job go first.</p>
      </form>
    </section>
  );
}

function Search({ id, run, ended }: { id: string; run: JobDetail | null; ended: () => void }) {
  const { me } = useOwner();
  const { data, error, loading, reload } = useLoad<OnsetView>(`/api/onsets/${id}`, (s) => (s === null || going(s) ? 1_500 : null));
  const over = data !== null && !going(data);
  useEffect(() => {
    if (over) ended();
  }, [over, ended]);
  const { busy, error: failed, run: act } = useAction();
  if (data === null) {
    return (
      <>
        {loading && <Loading what="the search" />}
        {error !== null && <Problem error={error} retry={reload} />}
      </>
    );
  }
  const step = run?.steps.find((s) => s.id === data.stepId);
  const words = data.verdict === null ? null : describeOnset(data.verdict);
  const last = data.recordings.at(-1);
  return (
    <section aria-labelledby="search" className="onset">
      <h2 id="search">{words?.headline ?? (step === undefined ? 'The search' : stepName(step))}</h2>
      {error !== null && <Problem error={error} retry={reload} />}
      <div role="status">
        {going(data) && <Standing search={data} />}
        {data.state === 'canceled' && <Mark tone="off">Canceled</Mark>}
        {data.state === 'failed' && <Mark tone="bad">It gave up. {reason(data.errorCode)}</Mark>}
        {data.verdict?.kind === 'undecided' && data.errorCode !== null && <p>{reason(data.errorCode)}</p>}
      </div>
      {failed !== null && <Problem error={failed} />}
      {going(data) && (
        <Confirm
          label="Cancel the search"
          question="Stop it, and delete its copies and captures?"
          yes="Stop it"
          no="Let it go on"
          busy={busy}
          onYes={() =>
            act(async () => {
              await send(me.csrfToken, 'POST', `/api/onsets/${id}/cancel`);
              reload();
            })
          }
        />
      )}
      {data.endMs !== null && data.moments.length > 0 && (
        <>
          <Picture search={data} endMs={data.endMs} exitCode={last?.exitCode ?? null} />
          <Tried search={data} endMs={data.endMs} exitCode={last?.exitCode ?? null} />
        </>
      )}
      {words !== null && (
        <ul className="list">
          {words.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      {step != null && data.endMs !== null && step.state === 'failed' && last != null && last.exitCode !== step.exitCode && (
        <p className="notice">
          The recorded run ended with exit code {last.exitCode ?? 'none'}, and the job with {step.exitCode ?? 'none'}. It may be another
          failure than the one in the job.
        </p>
      )}
      {data.differences !== null && <Changed between={data.verdict!} is={data.differences} />}
      {data.verdict !== null && <Method search={data} />}
    </section>
  );
}

/** What is going on now, in words. */
function Standing({ search }: { search: OnsetView }) {
  const { state, recordings, maxRecordings, moments, control } = search;
  if (state === 'queued') return <Mark tone="busy">Waiting for room. Jobs, replays and open copies go first.</Mark>;
  if (state === 'recording') {
    const passed = recordings.filter((r) => r.state === 'passed').length;
    return (
      <>
        <Mark tone="busy">
          Recording run {Math.max(1, recordings.length)} of at most {maxRecordings}.
        </Mark>
        {passed > 0 && (
          <p>
            {passed} passed so far. One that fails is needed.
            <Split parts={[{ tone: 'good', n: passed }]} />
          </p>
        )}
      </>
    );
  }
  const copies = moments.reduce((n, m) => n + completedOf(m), completedOf(control));
  const open = moments.reduce((n, m) => n + m.running, control.running);
  return (
    <Mark tone="busy">
      A run failed. {copies} copies have ended, {open} {open === 1 ? 'is' : 'are'} running.
    </Mark>
  );
}

const CHANGE = { created: 'New', changed: 'Changed', removed: 'Gone' } as const;
function Changed({ between, is }: { between: OnsetVerdict; is: OnsetDifferences }) {
  const { processes, files, machineFiles, output, partial } = is;
  const until = between.first === null ? 'the end' : atSeconds(between.first.atMs);
  const nothing = processes.started.length + processes.ended.length + files.length === 0 && output === '';
  return (
    <section aria-labelledby="changed">
      <h3 id="changed">
        What changed from {atSeconds(between.last!.atMs)} to {until}
      </h3>
      <p className="muted">Seen in a copy of each. One of these may be the reason, or none of them.</p>
      {nothing && <p>No process, file or output of the step. What differs is in memory only.</p>}
      <dl className="reasons">
        {processes.started.map((name) => (
          <div key={`+${name}`}>
            <dt>Process started</dt>
            <dd className="mono">{name}</dd>
          </div>
        ))}
        {processes.ended.map((name) => (
          <div key={`-${name}`}>
            <dt>Process ended</dt>
            <dd className="mono">{name}</dd>
          </div>
        ))}
        {files.map((file) => (
          <div key={file.path}>
            <dt>
              {CHANGE[file.change]} {file.directory ? 'directory' : 'file'}
            </dt>
            <dd className="mono">{file.path}</dd>
            {(file.before !== null || file.after !== null) && (
              <dd className="mono muted">
                {file.before === null ? 'nothing' : JSON.stringify(file.before)} →{' '}
                {file.after === null ? 'nothing' : JSON.stringify(file.after)}
              </dd>
            )}
          </div>
        ))}
      </dl>
      {machineFiles > 0 && <p className="muted">Files that name the machine differ too. Every copy has its own.</p>}
      {output !== '' && <Output label="What the step printed in between">{output}</Output>}
      {partial && <p className="muted">There is more than is shown here.</p>}
    </section>
  );
}

function Method({ search: { copies, settle, settled, recordings } }: { search: OnsetView }) {
  return (
    <p className="muted">
      {recordings.length} {recordings.length === 1 ? 'run was' : 'runs were'} recorded, and each moment that mattered got {copies} copies or
      more. {settle === 'none' && 'The memory of the copies was left as it was, so they may have been slower at first than the original.'}
      {settled !== null &&
        `The memory of ${settled.copies} copies was touched before their step counted. For that the step stood still for ${duration(settled.stoppedMs)} (median), and ${duration(settled.stoppedMsMax)} at most.`}
      {settled !== null && settled.partial > 0 && ` In ${settled.partial} of them not every page was reached.`}{' '}
      <Link to="/docs/onset">How this works, and what it cannot say</Link>
    </p>
  );
}
