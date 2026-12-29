import type { JobsResponse, JobSummary, RunView } from '@midstep/contract';
import { jobEnded } from '@midstep/contract/states';
import { useId } from 'react';
import { Link } from 'react-router';
import { useLoad, useNow } from '../api.ts';
import { brief, duration, reason, short, spent } from '../format.ts';
import { captured, Countdown, Demo, JOB_ORDER, jobTone, jobWord, Loading, Mark, Problem, Split, State, Table } from '../ui.tsx';

const OUTCOME = {
  active: ['busy', 'Running'],
  failed: ['bad', 'Failed'],
  incomplete: ['off', 'Incomplete'],
  passed: ['good', 'Passed'],
} as const;

/** The states of many jobs in words: "28 passed, 12 expired in the queue". */
const tally = (states: RunView['states']) =>
  JOB_ORDER.flatMap((state) => (states[state] === undefined ? [] : [`${states[state]} ${jobWord(state).toLowerCase()}`])).join(', ');

const branch = (ref: string | null) => ref?.replace('refs/heads/', '') ?? null;

/** Whether a copy can still start from something of this job, and for how long. */
function Kept({ job }: { job: JobSummary }) {
  const now = useNow([job.kept.until]);
  if (job.kept.points > 0 && (job.kept.until === null || Date.parse(job.kept.until) > now)) {
    return (
      <>
        {job.kept.points} {job.kept.points === 1 ? 'point' : 'points'}
        {job.kept.until !== null && (
          <span className="muted">
            <Countdown until={job.kept.until} /> left
          </span>
        )}
      </>
    );
  }
  return <span className="muted">{jobEnded(job.state) ? 'No points' : '–'}</span>;
}

/** What the columns of the lines below are. Each line says it in words too, so a screen reader does not need this. */
export const Heads = () => (
  <div className="row heads" aria-hidden="true">
    <span className="state">Result</span>
    <span className="what">Job</span>
    <span className="where">Branch and commit</span>
    <span className="of">Capture</span>
    <span className="kept">Can be opened</span>
    <span className="when">Queued</span>
  </div>
);

/** One workflow run. Many jobs are one line, which opens to show them. */
export function RunLine({ run, open = false, toggle }: { run: RunView; open?: boolean; toggle?: () => void }) {
  const id = useId();
  const { job } = run;
  const [tone, word] = OUTCOME[run.outcome];
  const many = run.jobs > 1;
  const at = [branch(job.ref), job.headSha === null ? null : short(job.headSha)].filter((part) => part !== null);
  return (
    <li className={open ? 'line open' : 'line'}>
      <div className="row">
        <div className="state">{many ? <Mark tone={tone}>{word}</Mark> : <State of="job" is={job.state} />}</div>
        <div className="what">
          {many ? (
            toggle === undefined ? (
              <Link to={`/app/runs?open=${run.key}`}>{run.jobs} jobs in one run</Link>
            ) : (
              <button type="button" className="toggle" aria-expanded={open} aria-controls={id} onClick={toggle}>
                {run.jobs} jobs in one run
              </button>
            )
          ) : (
            <Link to={`/app/runs/${job.id}`}>{job.name}</Link>
          )}
          {job.demo && <Demo />}
          <span className="muted">
            {many ? `${job.name}${job.state === 'failed' ? ' failed first' : ' and others'}` : job.repo}
            {!many && job.errorCode !== null && <>. {reason(job.errorCode)}</>}
          </span>
        </div>
        <div className="where muted">{at.join(' · ')}</div>
        <div className="of">
          {many ? (
            <>
              <Split parts={JOB_ORDER.map((state) => ({ tone: jobTone(state), n: run.states[state] ?? 0 }))} />
              <span className="muted">{tally(run.states)}</span>
            </>
          ) : (
            <span className="muted">{captured(job.effectiveMode, job.coveredSteps, jobEnded(job.state))}</span>
          )}
        </div>
        <div className="kept">{many ? null : <Kept job={job} />}</div>
        <div className="when">
          <time dateTime={run.queuedAt}>{brief(run.queuedAt)}</time>
          <span className="muted">
            {many
              ? run.finishedAt === null
                ? ''
                : duration(Date.parse(run.finishedAt) - Date.parse(run.queuedAt))
              : spent(job.startedAt, job.finishedAt)}
          </span>
        </div>
      </div>
      {open && (
        <div id={id} className="jobs arrives">
          <Jobs of={run.key} />
        </div>
      )}
    </li>
  );
}

function Jobs({ of }: { of: string }) {
  const { data, error, loading, reload } = useLoad<JobsResponse>(`/api/runs/${of}/jobs`, (known) =>
    known?.jobs.every((job) => jobEnded(job.state)) === true ? null : 5_000,
  );
  return (
    <>
      {loading && <Loading what="its jobs" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (
        <Table name="Jobs of this run" head={['Job', 'State', 'Capture', 'Can be opened', 'Queued', 'Took']}>
          {data.jobs
            .toSorted((a, b) => JOB_ORDER.indexOf(a.state) - JOB_ORDER.indexOf(b.state))
            .map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
        </Table>
      )}
    </>
  );
}

function JobRow({ job }: { job: JobSummary }) {
  return (
    <tr>
      <th scope="row">
        <Link to={`/app/runs/${job.id}`}>{job.name}</Link>
      </th>
      <td>
        <State of="job" is={job.state} />
        {job.errorCode !== null && <span className="muted">{reason(job.errorCode)}</span>}
      </td>
      <td className="short">{captured(job.effectiveMode, job.coveredSteps, jobEnded(job.state))}</td>
      <td className="short">
        <Kept job={job} />
      </td>
      <td className="num">{brief(job.queuedAt)}</td>
      <td className="num">{spent(job.startedAt, job.finishedAt) || '–'}</td>
    </tr>
  );
}
