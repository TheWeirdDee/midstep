import type { AttemptView, BatchView, JobDetail, PatchView, StepView } from '@midstep/contract';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { Field } from '../enroll.tsx';
import { duration, reason, short } from '../format.ts';
import { ReplayGroups } from '../replays.tsx';
import { useBlocker, useOwner } from '../session.tsx';
import { Confirm, Loading, Output, Page, Problem, State, Time } from '../ui.tsx';
import { stepName } from './run.tsx';

export default function Replays() {
  const { jobId } = useParams();
  const [query, setQuery] = useSearchParams();
  const run = useLoad<JobDetail>(`/api/jobs/${jobId}`);
  const batch = query.get('batch');
  return (
    <Page
      title="Run a step again"
      lead="Each attempt starts a new copy of the machine from the point before the step and runs that one step, with no network. It is not the full workflow, and GitHub does not see it."
    >
      <p>
        <Link to={`/app/runs/${jobId}`}>Back to the run</Link>
      </p>
      {run.loading && <Loading what="the run" />}
      {run.error !== null && <Problem error={run.error} retry={run.reload} />}
      {batch !== null && <Batch key={batch} id={batch} run={run.data} />}
      {run.data !== null && (
        <>
          <Ask
            key={query.get('step') ?? ''}
            run={run.data}
            wanted={query.get('step')}
            onAsked={(id) => {
              setQuery({ batch: id });
              run.reload();
            }}
          />
          <Earlier run={run.data} current={batch} />
        </>
      )}
    </Page>
  );
}

const before = (step: StepView) => step.points.find((p) => p.role === 'pre');

function Ask({ run, wanted, onAsked }: { run: JobDetail; wanted: string | null; onAsked: (id: string) => void }) {
  const { me } = useOwner();
  const off = useBlocker('replay');
  const { busy, error, run: act } = useAction();
  const steps = run.steps.filter((s) => before(s) !== undefined);
  const start = steps.find((s) => s.id === wanted) ?? steps.findLast((s) => s.state === 'failed') ?? steps.at(-1);
  const [stepId, setStepId] = useState(start?.id ?? '');
  const [count, setCount] = useState('5');
  const [patch, setPatch] = useState<PatchView | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const step = steps.find((s) => s.id === stepId);
  if (step === undefined) {
    return <p className="notice">No covered step of this run has a point before it, so none can be run again.</p>;
  }
  const blocked = off ?? before(step)?.unusableReason ?? null;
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
                  {before(s)?.usable === true ? '' : ' (point not available)'}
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
        <button type="submit" disabled={busy || blocked !== null || patch?.status === 'rejected'}>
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
          <p>
            It can be used. It changes {patch.files.length} {patch.files.length === 1 ? 'file' : 'files'}:{' '}
            <span className="mono">{patch.files.join(', ')}</span>
          </p>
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

function Batch({ id, run }: { id: string; run: JobDetail | null }) {
  const { me } = useOwner();
  const {
    data: batch,
    error,
    loading,
    reload,
  } = useLoad<BatchView>(`/api/replays/${id}`, (b) => (b === null || b.state === 'open' ? 1_500 : null));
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
        <p className="muted">
          Changed from <span className="mono">{short(batch.patch.sourceSha)}</span>:{' '}
          <span className="mono">{batch.patch.files.join(', ')}</span>. This tested one step. Run the full workflow before you rely on the
          change.
        </p>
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

function Earlier({ run, current }: { run: JobDetail; current: string | null }) {
  const others = run.batches.filter((b) => b.id !== current);
  if (others.length === 0) return null;
  const step = (id: string) => {
    const found = run.steps.find((s) => s.id === id);
    return found === undefined ? 'A step' : stepName(found);
  };
  return (
    <section aria-labelledby="earlier">
      <h2 id="earlier">Earlier attempts</h2>
      <ReplayGroups
        batches={others.map((b) => ({
          key: b.id,
          group: `${b.stepId} ${b.patch?.targetSha ?? ''}`,
          title: `${step(b.stepId)}, ${b.patch === null ? 'unchanged' : `with ${short(b.patch.targetSha)}`}:`,
          counts: b.counts,
          line: (
            <Link to={`/app/runs/${run.job.id}/replays?batch=${b.id}`}>
              <Time iso={b.createdAt} date />
            </Link>
          ),
        }))}
      />
    </section>
  );
}
