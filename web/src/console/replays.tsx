import type { AttemptView, BatchView, JobDetail, PatchView, StepView } from '@midstep/contract';
import { summarize, together } from '@midstep/contract/outcome';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad, useNow } from '../api.ts';
import { brief, duration, reason, short } from '../format.ts';
import { closed, usable } from '../points.ts';
import { useBlocker, useOwner } from '../session.tsx';
import { Confirm, Diff, Loading, Output, Page, Problem, Split, State, Table } from '../ui.tsx';
import { Field } from './fields.tsx';
import { stepName } from './run.tsx';

export default function Replays() {
  const { jobId } = useParams();
  const [query, setQuery] = useSearchParams();
  const run = useLoad<JobDetail>(`/api/jobs/${jobId}`, () => 20_000);
  const batch = query.get('batch');
  return (
    <Page
      title="Run a step again"
      above={<Link to={`/app/runs/${jobId}`}>{run.data?.job.name ?? 'The run'}</Link>}
      lead="Each attempt starts a new copy of the machine from the point before the step and runs that one step, with no network. It is not the full workflow, and GitHub does not see it."
    >
      {run.loading && <Loading what="the run" />}
      {run.error !== null && <Problem error={run.error} retry={run.reload} />}
      <div className="halves">
        <div>
          {batch !== null && <Batch key={batch} id={batch} run={run.data} ended={run.reload} />}
          {run.data !== null && <Compared run={run.data} current={batch} wanted={query.get('step')} />}
        </div>
        {run.data !== null && (
          <aside aria-label="Ask for attempts">
            <Ask
              key={query.get('step') ?? ''}
              run={run.data}
              wanted={query.get('step')}
              onAsked={(id) => {
                setQuery({ batch: id });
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

const before = (step: StepView) => step.points.find((p) => p.role === 'pre');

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
  const [count, setCount] = useState('5');
  const [patch, setPatch] = useState<PatchView | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const step = steps.find((s) => s.id === stepId);
  const now = useNow(steps.map((s) => before(s)?.expiresAt));
  if (step === undefined) {
    return <p className="notice">No covered step of this run has a point before it, so none can be run again.</p>;
  }
  const blocked = off ?? closed(before(step), now, 'There is no point before this step.');
  return (
    <section aria-labelledby="ask">
      <h2 id="ask">New attempts</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          act(async () => {
            const body = { count: Number(count), patchId: patch?.status === 'accepted' ? patch.id : null };
            const batch = await send<BatchView>(me.csrfToken, 'POST', `/api/jobs/${run.job.id}/steps/${step.id}/replays`, body, key);
            setKey(crypto.randomUUID());
            onAsked(batch.id);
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
        <Field label="Attempts" hint="1 to 20. They wait for room and run side by side when there is some.">
          {(ids) => (
            <input {...ids} type="number" min={1} max={20} required value={count} onChange={(event) => setCount(event.target.value)} />
          )}
        </Field>
        <Change run={run} patch={patch} setPatch={setPatch} />
        {error !== null && <Problem error={error} />}
        <button type="submit" className="first" disabled={busy || blocked !== null || patch?.status === 'rejected'}>
          {busy ? 'Asking…' : patch?.status === 'accepted' ? `Run it with ${short(patch.targetSha)}` : 'Run it unchanged'}
        </button>
      </form>
    </section>
  );
}

/** An optional source change, always between two exact commits of the trusted branch. */
function Change({ run, patch, setPatch }: { run: JobDetail; patch: PatchView | null; setPatch: (patch: PatchView | null) => void }) {
  const { me } = useOwner();
  const { busy, error, run: act, clear } = useAction();
  const [sha, setSha] = useState('');
  if (run.job.source !== 'github' || run.job.headSha === null) return null;
  return (
    <fieldset>
      <legend>Source change (optional)</legend>
      <Field
        label="Commit to test"
        hint={
          <>
            All 40 characters, from the same branch. The difference from <span className="mono">{short(run.job.headSha)}</span> is applied
            in each copy.
          </>
        }
      >
        {(ids) => (
          <input
            {...ids}
            className="mono"
            value={sha}
            autoComplete="off"
            spellCheck={false}
            pattern="[0-9a-f]{40}"
            onChange={(event) => {
              setSha(event.target.value.trim().toLowerCase());
              setPatch(null);
              clear();
            }}
          />
        )}
      </Field>
      <button
        type="button"
        disabled={busy || !/^[0-9a-f]{40}$/.test(sha)}
        onClick={() =>
          act(async () => setPatch(await send<PatchView>(me.csrfToken, 'POST', `/api/jobs/${run.job.id}/patches`, { targetSha: sha })))
        }
      >
        {busy ? 'Checking…' : 'Check this change'}
      </button>
      {error !== null && <Problem error={error} />}
      <div role="status">
        {patch?.status === 'accepted' && (
          <>
            <p>
              It can be used. It changes {patch.files.length} {patch.files.length === 1 ? 'file' : 'files'}:{' '}
              <span className="mono">{patch.files.join(', ')}</span>
            </p>
            {patch.diff !== null && <Diff text={patch.diff} />}
          </>
        )}
        {patch?.status === 'rejected' && (
          <>
            <p>It cannot be used here. Run the full workflow instead.</p>
            <ul className="list">
              {patch.reasons.map((r, index) => (
                <li key={index}>
                  {r.path !== null && <span className="mono">{r.path}: </span>}
                  {r.message}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </fieldset>
  );
}

function Tried({ job, patch }: { job: string; patch: string }) {
  const { data, error, loading, reload } = useLoad<PatchView>(`/api/jobs/${job}/patches/${patch}`);
  return (
    <>
      {loading && <Loading what="the change" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && data.diff !== null && <Diff text={data.diff} />}
    </>
  );
}

function Batch({ id, run, ended }: { id: string; run: JobDetail | null; ended: () => void }) {
  const { me } = useOwner();
  const {
    data: batch,
    error,
    loading,
    reload,
  } = useLoad<BatchView>(`/api/replays/${id}`, (b) => (b === null || b.state === 'open' ? 1_500 : null));
  const over = batch !== null && batch.state !== 'open';
  // The comparison counts every attempt of this run, so it is read again once these have ended.
  useEffect(() => {
    if (over) ended();
  }, [over, ended]);
  const { busy, error: failed, run: act } = useAction();
  if (batch === null) {
    return (
      <>
        {loading && <Loading what="the attempts" />}
        {error !== null && <Problem error={error} retry={reload} />}
      </>
    );
  }
  const step = run?.steps.find((s) => s.id === batch.stepId);
  return (
    <section aria-labelledby="attempts">
      <h2 id="attempts">
        {step === undefined ? 'Attempts' : stepName(step)}
        {batch.patch !== null && ` with ${short(batch.patch.targetSha)}`}
      </h2>
      {error !== null && <Problem error={error} retry={reload} />}
      <p role="status">{batch.summary}</p>
      {batch.patch !== null && (
        <>
          <p className="muted">
            Changed from <span className="mono">{short(batch.patch.sourceSha)}</span>:{' '}
            <span className="mono">{batch.patch.files.join(', ')}</span>. This tested one step. Run the full workflow before you rely on the
            change.
          </p>
          <Tried job={batch.jobId} patch={batch.patch.id} />
        </>
      )}
      {failed !== null && <Problem error={failed} />}
      {batch.state === 'open' && (
        <Confirm
          label="Cancel what is left"
          question="Stop every attempt that has not ended?"
          yes="Stop them"
          no="Let them run"
          busy={busy}
          onYes={() =>
            act(async () => {
              await send(me.csrfToken, 'POST', `/api/replays/${id}/cancel`);
              reload();
            })
          }
        />
      )}
      <ol className="attempts">
        {batch.attempts.map((attempt) => (
          <Attempt key={attempt.id} attempt={attempt} />
        ))}
      </ol>
    </section>
  );
}

function Attempt({ attempt }: { attempt: AttemptView }) {
  return (
    <li>
      <div className="row">
        <span className="mono">{attempt.ordinal}</span>
        <State of="attempt" is={attempt.state} />
        <span>
          {attempt.exitCode !== null && (
            <>
              exit <span className={attempt.exitCode === 0 ? 'mono' : 'mono bad'}>{attempt.exitCode}</span>
            </>
          )}
          {attempt.errorCode !== null && <span className="muted">{reason(attempt.errorCode)}</span>}
        </span>
        <span className="muted">
          {attempt.launchMs !== null && <>started in {duration(attempt.launchMs)}</>}
          {attempt.runMs !== null && <>, ran {duration(attempt.runMs)}</>}
        </span>
      </div>
      {attempt.log !== null && (
        <details>
          <summary>Output of attempt {attempt.ordinal}</summary>
          <Output label={`Output of attempt ${attempt.ordinal}`}>{attempt.log === '' ? '(no output)' : attempt.log}</Output>
          {attempt.logTruncated && <p className="muted">The output was longer. Only its beginning is kept.</p>}
        </details>
      )}
    </li>
  );
}

const middle = (values: readonly number[]): number | null => values.toSorted((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? null;

/** What the step did on GitHub, next to what it did in copies: as it was, and with each change that was tried. */
function Compared({ run, current, wanted }: { run: JobDetail; current: string | null; wanted: string | null }) {
  const tried = run.steps.filter((s) => run.batches.some((b) => b.stepId === s.id));
  // Before anything has been run again, the original is there to be compared with.
  const start = run.steps.find((s) => s.id === wanted) ?? run.steps.findLast((s) => s.coverage === 'observed' && s.state === 'failed');
  const steps = tried.length > 0 || start === undefined ? tried : [start];
  if (steps.length === 0) return null;
  return (
    <section aria-labelledby="compared">
      <h2 id="compared">Next to the original</h2>
      {steps.map((step) => {
        const changes = Map.groupBy(
          run.batches.filter((b) => b.stepId === step.id),
          (b) => b.patch?.targetSha ?? '',
        );
        return (
          <Table key={step.id} name={stepName(step)} head={[stepName(step), 'Attempts', 'Exit codes', 'Took', 'Outcome']}>
            <tr>
              <th scope="row">In the job</th>
              <td className="num">1</td>
              <td className="num">{step.exitCode ?? '–'}</td>
              <td className="num">{duration(step.durationMs) || '–'}</td>
              <td>
                <State of="step" is={step.state} />
              </td>
            </tr>
            {changes.size === 0 && (
              <tr>
                <th scope="row">In copies</th>
                <td colSpan={4} className="method">
                  Not run again yet. What you ask for here is added to this table.
                </td>
              </tr>
            )}
            {[...changes].map(([sha, batches]) => {
              const attempts = batches.flatMap((b) => b.attempts);
              const counts = together(batches.map((b) => b.counts));
              const codes = [...new Set(attempts.flatMap((a) => a.exitCode ?? []))].sort((a, b) => a - b);
              const bad = counts.commandFailed + counts.timedOut;
              return (
                <tr key={sha}>
                  <th scope="row">
                    {sha === '' ? 'Unchanged' : `With ${short(sha)}`}
                    <span className="muted">
                      {batches.map((b) => (
                        <Link key={b.id} to={`/app/runs/${run.job.id}/replays?batch=${b.id}`} aria-current={b.id === current || undefined}>
                          <time dateTime={b.createdAt}>{brief(b.createdAt)}</time>
                        </Link>
                      ))}
                    </span>
                  </th>
                  <td className="num">{counts.requested}</td>
                  <td className="num">{codes.join(', ') || '–'}</td>
                  <td className="num">
                    {duration(middle(attempts.flatMap((a) => a.runMs ?? []))) || '–'}
                    <span className="muted">median</span>
                  </td>
                  <td>
                    <Split
                      parts={[
                        { tone: 'bad', n: bad },
                        { tone: 'good', n: counts.passed },
                        { tone: 'off', n: counts.infraFailed + counts.canceled },
                        { tone: 'busy', n: counts.pending },
                      ]}
                    />
                    <span className="muted">{summarize(counts)}</span>
                  </td>
                </tr>
              );
            })}
          </Table>
        );
      })}
    </section>
  );
}
