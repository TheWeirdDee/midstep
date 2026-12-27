import type { JobDetail, PointView, StepView } from '@midstep/contract';
import { jobEnded } from '@midstep/contract/states';
import { Link, useParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { duration, githubUrl, reason, short } from '../format.ts';
import { ReplayGroups } from '../replays.tsx';
import { useBlocker, useOwner } from '../session.tsx';
import { Timetable, type Diamond, type Stop } from '../timetable.tsx';
import { Action, captured, Confirm, Countdown, Loading, Mark, MODES, Page, Problem, State, Time } from '../ui.tsx';

export const stepName = (step: StepView): string => step.name ?? `Covered step ${step.ordinal}`;
const point = (step: StepView, role: PointView['role']) => step.points.find((p) => p.role === role);

export default function Run() {
  const { jobId } = useParams();
  const { data, error, loading, reload } = useLoad<JobDetail>(`/api/jobs/${jobId}`, (run) =>
    run !== null && jobEnded(run.job.state) ? 20_000 : 2_000,
  );
  if (data === null) {
    return (
      <Page title="Run" above={<Link to="/app/runs">Runs</Link>}>
        {loading && <Loading what="the run" />}
        {error !== null && <Problem error={error} retry={reload} />}
      </Page>
    );
  }
  return (
    <Page
      title={data.job.name}
      above={<Link to="/app/runs">Runs</Link>}
      lead={
        <span role="status">
          <State of="job" is={data.job.state} />
          {data.job.errorCode !== null && <span className="under">{reason(data.job.errorCode)}</span>}
        </span>
      }
    >
      {error !== null && <Problem error={error} retry={reload} />}
      <div className="halves">
        <div>
          <Kept run={data} />
          <Steps run={data} />
          <Copies run={data} />
        </div>
        <aside aria-label="About this run">
          <Facts run={data} />
          <Publishing key={String(data.published)} run={data} reload={reload} />
        </aside>
      </div>
    </Page>
  );
}

function Facts({ run: { job } }: { run: JobDetail }) {
  const url = githubUrl(job.runUrl);
  const ended = jobEnded(job.state);
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Repository</dt>
          <dd>{job.repo}</dd>
        </div>
        {job.headSha !== null && (
          <div>
            <dt>Commit</dt>
            <dd className="mono">{job.headSha}</dd>
          </div>
        )}
        {job.ref !== null && (
          <div>
            <dt>Branch</dt>
            <dd className="mono">{job.ref.replace('refs/heads/', '')}</dd>
          </div>
        )}
        <div>
          <dt>Queued</dt>
          <dd>
            <Time iso={job.queuedAt} date />
          </dd>
        </div>
        {job.startedAt !== null && (
          <div>
            <dt>Started</dt>
            <dd>
              <Time iso={job.startedAt} date />
            </dd>
          </div>
        )}
        {job.finishedAt !== null && (
          <div>
            <dt>Ended</dt>
            <dd>
              <Time iso={job.finishedAt} date />
            </dd>
          </div>
        )}
        <div>
          <dt>Capture</dt>
          <dd>
            {ended && job.coveredSteps === 0 ? (
              <>
                {captured(job.effectiveMode, 0, true)}
                <span className="muted">
                  {job.startedAt === null
                    ? 'It never had a machine, so there was nothing to capture.'
                    : 'No step of this job used the Midstep shell, so there was nothing to capture.'}
                </span>
              </>
            ) : (
              MODES[job.effectiveMode]
            )}
            {job.modeReason !== null && (
              <span className="muted">
                {job.requestedMode} was asked for. {reason(job.modeReason)}
              </span>
            )}
          </dd>
        </div>
        {url !== null && (
          <div>
            <dt>Source</dt>
            <dd>
              <a href={url} rel="noreferrer">
                Run on GitHub
              </a>
            </dd>
          </div>
        )}
      </dl>
    </>
  );
}

/** Whether anything of this run can still be opened, and for how long. */
function Kept({ run }: { run: JobDetail }) {
  if (!jobEnded(run.job.state)) return null;
  const points = run.steps.flatMap((step) => step.points);
  if (points.length === 0) return null;
  const usable = points.filter((p) => p.usable);
  const ends = usable.flatMap((p) => p.expiresAt ?? []).sort((a, b) => a.localeCompare(b));
  if (usable.length === 0) {
    return (
      <p>
        <Mark tone="off">History only.</Mark> No point of this run is left, so no copy can be started from it.
      </p>
    );
  }
  return (
    <p>
      <Mark tone="plain">
        {usable.length} of {points.length} points can be used.
      </Mark>
      {ends[0] !== undefined && (
        <>
          {' '}
          The first is deleted in <Countdown until={ends[0]} />, at <Time iso={ends[0]} date />.
        </>
      )}
    </p>
  );
}

function PointCell({ point: p }: { point: PointView | undefined }) {
  if (p === undefined) return <span className="muted">None</span>;
  return (
    <>
      <State of="point" is={p.state} />
      {p.readyMs !== null && <span className="mono">{duration(p.readyMs)}</span>}
    </>
  );
}

function Steps({ run }: { run: JobDetail }) {
  const inspect = useBlocker('inspect');
  const replay = useBlocker('replay');
  if (run.steps.length === 0) {
    return (
      <section aria-labelledby="steps">
        <h2 id="steps">Steps</h2>
        <p className="notice">
          {jobEnded(run.job.state) ? 'The job ended before any step was seen.' : 'No step has started yet. This page updates by itself.'}
        </p>
      </section>
    );
  }
  const covered = run.steps.filter((s) => s.coverage === 'observed').length;
  const share = spanOf(run.steps);
  return (
    <section aria-labelledby="steps">
      <h2 id="steps">Steps</h2>
      <p>
        {covered} of {run.steps.length} covered.
      </p>
      <Timetable
        label="Steps of this job"
        titles={{ before: 'Point before', ran: 'Ran', exit: 'Exit', after: 'Point after' }}
        stops={run.steps.map((step): Stop => {
          if (step.coverage === 'unsupported') {
            return {
              key: step.id,
              kind: 'through',
              state: step.state,
              name: stepName(step),
              note: (
                <>
                  <State of="step" is={step.state} />. {reason(step.unsupportedReason ?? 'not_instrumented')}
                </>
              ),
              ran: step.durationMs === null ? null : <span className="mono">{duration(step.durationMs)}</span>,
              bar: share(step),
            };
          }
          return {
            key: step.id,
            kind: step.state === 'failed' ? 'failed' : 'covered',
            state: step.state,
            name: stepName(step),
            note: <State of="step" is={step.state} />,
            before: <PointCell point={point(step, 'pre')} />,
            ran: step.durationMs === null ? null : <span className="mono">{duration(step.durationMs)}</span>,
            exit: step.exitCode === null ? null : <span className={step.exitCode === 0 ? 'mono' : 'mono bad'}>{step.exitCode}</span>,
            after: <PointCell point={point(step, 'failure')} />,
            bar: share(step),
            diamonds: { before: diamond(point(step, 'pre')), after: diamond(point(step, 'failure')) },
            ...(sidings(run, step, { inspect, replay }) ?? {}),
          };
        })}
      />
    </section>
  );
}

const diamond = (p: PointView | undefined): Diamond | undefined => (p === undefined ? undefined : p.usable ? 'kept' : 'gone');

/** Where each step lies between the first start and the last end. Null for a step whose times are not known. */
function spanOf(steps: readonly StepView[]): (step: StepView) => Stop['bar'] {
  const starts = steps.flatMap((s) => (s.startedAt === null ? [] : [Date.parse(s.startedAt)]));
  const ends = steps.flatMap((s) => (s.finishedAt === null ? [] : [Date.parse(s.finishedAt)]));
  const [from, to] = [Math.min(...starts), Math.max(...ends)];
  return ({ startedAt, finishedAt }) =>
    startedAt === null || finishedAt === null || to <= from
      ? undefined
      : { from: (Date.parse(startedAt) - from) / (to - from), length: (Date.parse(finishedAt) - Date.parse(startedAt)) / (to - from) };
}

function sidings(
  run: JobDetail,
  step: StepView,
  blockers: { inspect: string | null; replay: string | null },
): Pick<Stop, 'sidings'> | null {
  if (step.points.length === 0) return null;
  const before = point(step, 'pre');
  const after = point(step, 'failure');
  const offerReplay = step.state === 'failed' || before?.usable === true;
  const why = (feature: string | null, p: PointView | undefined, missing: string) =>
    feature ?? (p === undefined ? missing : p.unusableReason);
  const base = `/app/runs/${run.job.id}`;
  return {
    sidings: (
      <>
        {step.state === 'failed' && (
          <Action first to={`${base}/inspect?step=${step.id}`} blocked={why(blockers.inspect, after, 'There is no point after this step.')}>
            Open the failed machine
          </Action>
        )}
        {offerReplay && (
          <Action
            to={`${base}/replays?step=${step.id}`}
            blocked={why(blockers.replay, before, 'There is no point before this step, so it can be opened but not run again.')}
          >
            Run this step again
          </Action>
        )}
        <details>
          <summary>Points of this step</summary>
          <dl className="reasons">
            {step.points.map((p) => (
              <div key={p.id}>
                <dt>
                  {p.role === 'pre' ? 'Before' : 'After'}: <State of="point" is={p.state} />
                </dt>
                <dd>
                  Asked for at <Time iso={p.requestedAt} />
                  {p.acceptMs !== null && <>, accepted after {duration(p.acceptMs)}</>}
                  {p.readyMs !== null && <>, ready after {duration(p.readyMs)}</>}.
                </dd>
                {p.unusableReason !== null && <dd>{p.unusableReason}</dd>}
                {p.usable && p.expiresAt !== null && (
                  <dd>
                    Deleted at <Time iso={p.expiresAt} date />.
                  </dd>
                )}
              </div>
            ))}
          </dl>
        </details>
      </>
    ),
  };
}

function Copies({ run }: { run: JobDetail }) {
  if (run.batches.length === 0 && run.sessions.length === 0) return null;
  const base = `/app/runs/${run.job.id}`;
  const step = (id: string) => {
    const found = run.steps.find((s) => s.id === id);
    return found === undefined ? 'A step' : stepName(found);
  };
  return (
    <section aria-labelledby="copies">
      <h2 id="copies">Copies made from this run</h2>
      {run.batches.length > 0 && (
        <>
          <h3>Replays</h3>
          <ReplayGroups
            batches={run.batches.map((batch) => ({
              key: batch.id,
              group: `${batch.stepId} ${batch.patch?.targetSha ?? ''}`,
              title: `${step(batch.stepId)}, ${batch.patch === null ? 'unchanged' : `with ${short(batch.patch.targetSha)}`}:`,
              counts: batch.counts,
              line: (
                <>
                  <Link to={`${base}/replays?batch=${batch.id}`}>
                    {batch.counts.requested} {batch.counts.requested === 1 ? 'attempt' : 'attempts'}
                  </Link>{' '}
                  <Time iso={batch.createdAt} date />
                </>
              ),
            }))}
          />
        </>
      )}
      {run.sessions.length > 0 && (
        <>
          <h3>The failed machine, opened</h3>
          <ul className="list">
            {run.sessions.map((session) => (
              <li key={session.id}>
                <Link to={`${base}/inspect?session=${session.id}`}>
                  <Time iso={session.createdAt} date />
                </Link>{' '}
                <State of="session" is={session.state} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Publishing({ run, reload }: { run: JobDetail; reload: () => void }) {
  const { me } = useOwner();
  const { busy, error, run: act } = useAction();
  const path = `/api/jobs/${run.job.id}/publish`;
  if (!jobEnded(run.job.state)) return null;
  return (
    <section aria-labelledby="publish">
      <h2 id="publish">Public page</h2>
      <p>
        {run.published
          ? 'This run is on the public page.'
          : 'The public page would show the state, times, exit codes and commit of this run. It leaves out step names, logs and anything else the job wrote.'}
      </p>
      {error !== null && <Problem error={error} />}
      <Confirm
        label={run.published ? 'Take it off the public page' : 'Publish this run'}
        question={run.published ? 'Remove it for everybody?' : 'Show it to everybody?'}
        yes={run.published ? 'Remove it' : 'Publish it'}
        no={run.published ? 'Keep it' : 'Do not publish'}
        busy={busy}
        onYes={() =>
          act(async () => {
            await send(me.csrfToken, run.published ? 'DELETE' : 'POST', path);
            reload();
          })
        }
      />
    </section>
  );
}
