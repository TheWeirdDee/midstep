import type { JobDetail, PointView, StepView } from '@midstep/contract';
import { isTerminal, jobEnded } from '@midstep/contract/states';
import { Link, useParams } from 'react-router';
import { send, useAction, useLoad, useNow } from '../api.ts';
import { duration, githubUrl, reason, short } from '../format.ts';
import { closed, standing, usable } from '../points.ts';
import { ReplayGroups } from '../replays.tsx';
import { useBlocker, useOwner } from '../session.tsx';
import { Timetable, type Diamond, type Stop } from '../timetable.tsx';
import { Action, captured, Confirm, Countdown, Demo, Loading, Mark, MODES, Page, Problem, Standings, State, Time } from '../ui.tsx';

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
          <State of="job" is={data.job.state} /> {data.job.demo && <Demo />}
        </span>
      }
      actions={
        githubUrl(data.job.runUrl) !== null && (
          <a className="button" href={githubUrl(data.job.runUrl)!} rel="noreferrer">
            Run on GitHub
          </a>
        )
      }
    >
      {error !== null && <Problem error={error} retry={reload} />}
      {data.job.errorCode !== null && (
        <p className="notice bad">
          <strong>{data.job.state === 'infra_error' ? 'This was not the job’s own failure.' : 'The job did not run to its end.'}</strong>{' '}
          {reason(data.job.errorCode)}
        </p>
      )}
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
          </dd>
        </div>
      </dl>
    </>
  );
}

/** Whether anything of this run can still be opened, and for how long. */
function Kept({ run }: { run: JobDetail }) {
  const points = run.steps.flatMap((step) => step.points);
  const now = useNow(points.map((p) => p.expiresAt));
  if (!jobEnded(run.job.state)) return null;
  if (points.length === 0) return null;
  const left = points.filter((p) => usable(p, now));
  const ends = left.flatMap((p) => p.expiresAt ?? []).sort((a, b) => a.localeCompare(b));
  if (left.length === 0) {
    return (
      <p className="standing">
        <span>
          <Mark tone="off">History only.</Mark> No point of this run is left, so no copy can be started from it. What follows stays.
        </span>
      </p>
    );
  }
  return (
    <p className="standing">
      <Mark tone="plain">
        {left.length} of {points.length} points can be used.
      </Mark>
      {ends[0] !== undefined && (
        <>
          <span className="muted">
            The first is deleted in <Countdown until={ends[0]} />, at <Time iso={ends[0]} date />.
          </span>
        </>
      )}
    </p>
  );
}

function PointCell({ point: p, now }: { point: PointView | undefined; now: number }) {
  return (
    <>
      <Standings is={standing(p, now)} />
      {p?.readyMs != null && <span className="mono muted">{duration(p.readyMs)}</span>}
    </>
  );
}

function Steps({ run }: { run: JobDetail }) {
  const inspect = useBlocker('inspect');
  const replay = useBlocker('replay');
  const now = useNow(run.steps.flatMap((step) => step.points.map((p) => p.expiresAt)));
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
            before: <PointCell point={point(step, 'pre')} now={now} />,
            ran: step.durationMs === null ? null : <span className="mono">{duration(step.durationMs)}</span>,
            exit: step.exitCode === null ? null : <span className={step.exitCode === 0 ? 'mono' : 'mono bad'}>{step.exitCode}</span>,
            after:
              step.state === 'failed' || point(step, 'failure') !== undefined ? (
                <PointCell point={point(step, 'failure')} now={now} />
              ) : null,
            bar: share(step),
            diamonds: { before: diamond(point(step, 'pre'), now), after: diamond(point(step, 'failure'), now) },
            ...(sidings(run, step, now, { inspect, replay }) ?? {}),
          };
        })}
      />
    </section>
  );
}

const diamond = (p: PointView | undefined, now: number): Diamond | undefined =>
  p === undefined ? undefined : usable(p, now) ? 'kept' : 'gone';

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
  now: number,
  blockers: { inspect: string | null; replay: string | null },
): Pick<Stop, 'sidings'> | null {
  if (step.points.length === 0) return null;
  const before = point(step, 'pre');
  const after = point(step, 'failure');
  const offerReplay = step.state === 'failed' || usable(before, now);
  const base = `/app/runs/${run.job.id}`;
  return {
    sidings: (
      <>
        {step.state === 'failed' && (
          <Action
            first
            to={`${base}/inspect?step=${step.id}`}
            blocked={blockers.inspect ?? closed(after, now, 'There is no point after this step.')}
          >
            Open the failed machine
          </Action>
        )}
        {offerReplay && (
          <Action
            to={`${base}/replays?step=${step.id}`}
            blocked={blockers.replay ?? closed(before, now, 'There is no point before this step, so it can be opened but not run again.')}
          >
            Run this step again
          </Action>
        )}
        {step.state === 'failed' && (
          <Action
            to={`${base}/moment?step=${step.id}`}
            blocked={blockers.replay ?? closed(before, now, 'There is no point before this step, so no run of it can be recorded.')}
          >
            Find the moment it was lost
          </Action>
        )}
        <details>
          <summary>Points of this step</summary>
          <dl className="reasons">
            {step.points.map((p) => (
              <div key={p.id}>
                <dt>
                  {p.role === 'pre' ? 'Before' : 'After'}: <Standings is={standing(p, now)} />
                </dt>
                <dd>
                  Asked for at <Time iso={p.requestedAt} />
                  {p.acceptMs !== null && <>, accepted after {duration(p.acceptMs)}</>}
                  {p.readyMs !== null && <>, ready after {duration(p.readyMs)}</>}.
                </dd>
                {closed(p, now, '') !== null && <dd>{closed(p, now, '')}</dd>}
                {usable(p, now) && p.expiresAt !== null && (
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
  if (run.batches.length + run.sessions.length + run.onsets.length === 0) return null;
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
      {run.onsets.length > 0 && (
        <>
          <h3>Searches for the moment</h3>
          <Searches run={run} />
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

const SEARCH = {
  queued: 'Waiting',
  recording: 'Recording',
  searching: 'Searching',
  completed: 'Ended',
  canceled: 'Canceled',
  failed: 'Gave up',
};
/** Every search of a run, with its answer in one sentence. */
export function Searches({ run }: { run: JobDetail }) {
  return (
    <ul className="list">
      {run.onsets.map((search) => {
        const step = run.steps.find((s) => s.id === search.stepId);
        return (
          <li key={search.id}>
            <Link to={`/app/runs/${run.job.id}/moment?search=${search.id}`}>{step === undefined ? 'A step' : stepName(step)}</Link>:{' '}
            {search.headline ?? <Mark tone={isTerminal('onset', search.state) ? 'off' : 'busy'}>{SEARCH[search.state]}</Mark>}
          </li>
        );
      })}
    </ul>
  );
}

function Publishing({ run, reload }: { run: JobDetail; reload: () => void }) {
  const { me } = useOwner();
  const { busy, error, run: act } = useAction();
  const path = `/api/jobs/${run.job.id}/publish`;
  // The public page speaks for the whole installation, so somebody who runs it decides what is on it.
  const decides = me.user.role === 'owner';
  if (!jobEnded(run.job.state) || (!decides && !run.published)) return null;
  return (
    <section aria-labelledby="publish">
      <h2 id="publish">Public page</h2>
      <p>
        {run.published
          ? 'This run is on the public page.'
          : 'The public page would show the state, times, exit codes and commit of this run. It leaves out step names, logs and anything else the job wrote.'}
      </p>
      {error !== null && <Problem error={error} />}
      {decides && (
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
      )}
    </section>
  );
}
