import type { AttemptView, BatchView, CommitsResponse, JobDetail, PatchView, StepView } from '@midstep/contract';
import { summarize, together, verdict, type Verdict } from '@midstep/contract/outcome';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad, useNow } from '../api.ts';
import { brief, duration, reason, short } from '../format.ts';
import { closed, usable } from '../points.ts';
import { useBlocker, useOwner } from '../session.tsx';
import { Confirm, Diff, Loading, Mark, Output, Page, Problem, Split, State, Table } from '../ui.tsx';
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

/** In the list of commits, for one that is not in it. */
const TYPED = 'typed';

/** An optional source change, always between two exact commits of the trusted branch. */
function Change({ run, patch, setPatch }: { run: JobDetail; patch: PatchView | null; setPatch: (patch: PatchView | null) => void }) {
  const { me } = useOwner();
  const { busy, error, run: act, clear } = useAction();
  const [sha, setSha] = useState('');
  const [typed, setTyped] = useState(false);
  const known = run.job.source === 'github' && run.job.headSha !== null;
  const later = useLoad<CommitsResponse>(known ? `/api/jobs/${run.job.id}/commits` : null);
  if (!known) return null;
  const choose = (next: string) => {
    setSha(next);
    setPatch(null);
    clear();
  };
  const check = (targetSha: string) =>
    act(async () => setPatch(await send<PatchView>(me.csrfToken, 'POST', `/api/jobs/${run.job.id}/patches`, { targetSha })));
  const commits = later.data?.commits ?? [];
  return (
    <fieldset>
      <legend>Source change (optional)</legend>
      <Field
        label="Commit to test"
        hint={
          <>
            The difference from <span className="mono">{short(run.job.headSha!)}</span>, which the job ran, is applied in each copy.
          </>
        }
      >
        {(ids) => (
          <select
            {...ids}
            value={typed ? TYPED : sha}
            disabled={busy}
            onChange={(event) => {
              const { value } = event.target;
              setTyped(value === TYPED);
              choose(value === TYPED ? '' : value);
              if (value !== TYPED && value !== '') check(value);
            }}
          >
            <option value="">None: run it unchanged</option>
            {commits.map((commit) => (
              <option key={commit.sha} value={commit.sha}>
                {commit.sha.slice(0, 7)} {commit.message}
              </option>
            ))}
            <option value={TYPED}>Another commit, by its hash</option>
          </select>
        )}
      </Field>
      {later.error !== null && <Problem error={later.error} retry={later.reload} />}
      {later.data !== null && (
        <p className="muted">
          {commits.length === 0
            ? `Nothing has been pushed to ${later.data.branch} since. Push a fix there, then look again. `
            : later.data.more
              ? `The newest ${commits.length} commits of ${later.data.branch}. `
              : `Every commit on ${later.data.branch} since. `}
          <button type="button" className="quiet" onClick={later.reload}>
            Look again
          </button>
        </p>
      )}
      {typed && (
        <Field label="Its hash" hint="All 40 characters. It has to be on the same branch, after the commit that the job ran.">
          {(ids) => (
            <input
              {...ids}
              className="mono"
              value={sha}
              autoComplete="off"
              spellCheck={false}
              pattern="[0-9a-f]{40}"
              onChange={(event) => choose(event.target.value.trim().toLowerCase())}
            />
          )}
        </Field>
      )}
      {typed && (
        <button type="button" disabled={busy || !/^[0-9a-f]{40}$/.test(sha)} onClick={() => check(sha)}>
          {busy ? 'Checking…' : 'Check this change'}
        </button>
      )}
      {error !== null && <Problem error={error} />}
      <div role="status">
        {busy && !typed && <p className="muted">Checking what it changes…</p>}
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
      <div role="status">
        {step !== undefined && <Says counts={batch.counts} failed={step.state === 'failed'} changed={batch.patch !== null} />}
        <p>{batch.summary}</p>
        {batch.counts.infraFailed > 0 && (
          <p className="muted">
            What could not be launched or observed is Midstep’s own failure, not the step’s. It is not counted for or against the code.
          </p>
        )}
      </div>
      {batch.patch !== null && (
        <>
          <p className="muted">
            Changed from <span className="mono">{short(batch.patch.sourceSha)}</span>:{' '}
            <span className="mono">{batch.patch.files.join(', ')}</span>. This tested one step.{' '}
            {run === null ? (
              'Run the full workflow before you rely on the change.'
            ) : (
              <>
                <a href={`https://github.com/${run.job.repo}/actions`} rel="noreferrer">
                  Run the full workflow
                </a>{' '}
                before you rely on the change.
              </>
            )}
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

/** What it means, before the numbers. To see a failure again is what somebody came for, so it is not shown as a bad thing. */
const SAYS: Record<Exclude<Verdict, 'open'>, readonly [tone: 'good' | 'bad' | 'plain' | 'off', name: string, next: string]> = {
  reproduced: [
    'good',
    'Failure reproduced',
    'What makes it fail is in the captured machine, so a change to the code can be tried against it.',
  ],
  not_reproduced: [
    'plain',
    'Failure not reproduced',
    'It may depend on time, on the network, or on what ran beside it. A copy has no network.',
  ],
  fixed: ['good', 'The change fixes this step', 'It passed from the very state that it had failed in.'],
  still_fails: ['bad', 'It still fails with the change', 'The output of an attempt says how.'],
  mixed: ['plain', 'Not the same every time', 'From one and the same state the step ended in different ways.'],
  passes: ['good', 'It passes again', 'It had passed in the job as well.'],
  breaks: ['bad', 'It fails here', 'It had passed in the job. A copy has no network, which may be the reason.'],
  nothing: ['off', 'No result', 'No attempt ran to its end, so this says nothing about the code.'],
};
function Says({ counts, ...about }: { counts: BatchView['counts']; failed: boolean; changed: boolean }) {
  const is = verdict(counts, about);
  if (is === 'open') return null;
  const [tone, name, next] = SAYS[is];
  return (
    <p className="says">
      <Mark tone={tone}>{name}</Mark> <span className="muted">{next}</span>
    </p>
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
