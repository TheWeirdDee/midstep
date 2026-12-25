import { isTerminal } from '@midstep/contract/states';
import type { Feature, JobsResponse, LimitsView, ReposResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { EnrollForm } from '../enroll.tsx';
import { duration, reason, short } from '../format.ts';
import { useStatus } from '../session.tsx';
import { Loading, Mark, Page, Problem, State, Table, Time } from '../ui.tsx';

export default function OwnerHome() {
  const jobs = useLoad<JobsResponse>('/api/jobs', (data) =>
    data?.jobs.some((j) => !isTerminal('job', j.state)) === true ? 3_000 : 10_000,
  );
  const repos = useLoad<ReposResponse>('/api/repos');
  const none = repos.data?.repos.length === 0;
  return (
    <Page title="Runs" tab="Owner">
      <Readiness />
      {jobs.loading && <Loading what="the runs" />}
      {jobs.error !== null && <Problem error={jobs.error} retry={jobs.reload} />}
      {jobs.data !== null && <Room limits={jobs.data.limits} />}
      {repos.error !== null && <Problem error={repos.error} retry={repos.reload} />}
      {none ? (
        <section aria-labelledby="enroll">
          <h2 id="enroll">Add a repository</h2>
          <p>Midstep only takes jobs from a repository, branch and workflow that you name here.</p>
          <EnrollForm onDone={repos.reload} />
        </section>
      ) : (
        jobs.data !== null &&
        repos.data !== null &&
        (jobs.data.jobs.length === 0 ? (
          <div className="notice">
            <p>
              <strong>No job has arrived yet.</strong>
            </p>
            <p>
              Start the enrolled workflow by hand on GitHub. Its job has to ask for a runner with the label <code>midstep</code>.
            </p>
          </div>
        ) : (
          <Table name="Runs" head={['Job', 'State', 'Capture', 'Commit', 'Queued', 'Took']}>
            {jobs.data.jobs.map((job) => (
              <tr key={job.id}>
                <th scope="row">
                  <Link to={`/app/runs/${job.id}`}>{job.name}</Link>
                  <span className="muted">{job.repo}</span>
                </th>
                <td>
                  <State of="job" is={job.state} />
                  {job.errorCode !== null && <span className="muted">{reason(job.errorCode)}</span>}
                </td>
                <td>
                  {job.effectiveMode}
                  {job.modeReason !== null && <span className="muted">asked for {job.requestedMode}</span>}
                </td>
                <td className="mono">{job.headSha === null ? '–' : short(job.headSha)}</td>
                <td>
                  <Time iso={job.queuedAt} date />
                </td>
                <td className="mono">
                  {job.startedAt !== null && job.finishedAt !== null
                    ? duration(Date.parse(job.finishedAt) - Date.parse(job.startedAt))
                    : '–'}
                </td>
              </tr>
            ))}
          </Table>
        ))
      )}
    </Page>
  );
}

const FEATURES: Record<Feature['key'], string> = {
  capture: 'Capture points',
  inspect: 'Open a failed machine',
  replay: 'Run a step again',
  terminal: 'Terminal in an open copy',
  github: 'Take jobs from GitHub',
  auth: 'GitHub sign-in',
};

/** What works on this installation now and, for the rest, what is in the way. */
function Readiness() {
  const { data, error, loading, reload } = useStatus();
  if (data === null)
    return error === null ? loading ? <Loading what="what is available" /> : null : <Problem error={error} retry={reload} />;
  const off = data.features.filter((f) => !f.enabled && f.key !== 'auth');
  return (
    <section aria-labelledby="ready">
      <h2 id="ready">{data.infrastructure.connected ? 'Cluster connected' : 'Infrastructure not connected'}</h2>
      <p>
        {data.infrastructure.message}
        {data.infrastructure.build !== null && (
          <>
            {' '}
            virtax <span className="mono">{data.infrastructure.build}</span>
          </>
        )}
      </p>
      {off.length > 0 && (
        <details>
          <summary>
            {off.length} of {data.features.length - 1} functions are off
          </summary>
          <dl className="reasons">
            {off.map((feature) => (
              <div key={feature.key}>
                <dt>
                  <Mark tone="off">{FEATURES[feature.key]}</Mark>
                </dt>
                {feature.blockers.map((b) => (
                  <dd key={b.code}>{b.message}</dd>
                ))}
              </div>
            ))}
          </dl>
        </details>
      )}
    </section>
  );
}

export function Room({ limits }: { limits: LimitsView }) {
  const rows = [
    ['Machines', limits.machines, ''],
    ['CPUs', limits.cpus, ''],
    ['Memory', limits.memoryMiB, ' MiB'],
    ['Points', limits.points, ''],
  ] as const;
  return (
    <dl className="facts" aria-label="Room in use">
      {rows.map(([name, { used, cap }, unit]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd className="mono">
            {used} of {cap}
            {unit}
          </dd>
        </div>
      ))}
      <div>
        <dt>Waiting for room</dt>
        <dd className="mono">{limits.queued}</dd>
      </div>
    </dl>
  );
}
