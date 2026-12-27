import type { FailureView, Feature, OverviewResponse, PointView, ReposResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { brief, duration, short } from '../format.ts';
import { useBlocker, useStatus } from '../session.tsx';
import { Action, Countdown, Loading, Mark, Page, Problem, State } from '../ui.tsx';
import { EnrollForm } from './enroll.tsx';
import { RunLine } from './lines.tsx';
import { CleanupNotice, Meters } from './meters.tsx';

export default function Overview() {
  const { data, error, loading, reload } = useLoad<OverviewResponse>('/api/overview', (known) =>
    known?.recent.some((run) => run.outcome === 'active') === true ? 3_000 : 10_000,
  );
  const repos = useLoad<ReposResponse>('/api/repos');
  return (
    <Page title="Overview">
      <Readiness />
      {loading && <Loading what="the overview" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {repos.error !== null && <Problem error={repos.error} retry={repos.reload} />}
      {data !== null && (
        <>
          <CleanupNotice cleanup={data.cleanup} />
          <Meters limits={data.limits} />
        </>
      )}
      {repos.data?.repos.length === 0 ? (
        <section aria-labelledby="enroll">
          <h2 id="enroll">Add a repository</h2>
          <p>Midstep only takes jobs from a repository, branch and workflow that you name here.</p>
          <EnrollForm onDone={repos.reload} />
        </section>
      ) : (
        data !== null &&
        repos.data !== null &&
        (data.recent.length === 0 ? (
          <div className="notice">
            <p>
              <strong>No job has arrived yet.</strong>
            </p>
            <p>
              Start the enrolled workflow by hand on GitHub. Its job has to ask for a runner with the label <code>midstep</code>.
            </p>
          </div>
        ) : (
          <>
            <Failures failures={data.failures} />
            <section aria-labelledby="recent">
              <header className="bar">
                <h2 id="recent">Recent runs</h2>
                <Link to="/app/runs">All runs</Link>
              </header>
              <ul className="lines">
                {data.recent.map((run) => (
                  <RunLine key={run.key} run={run} />
                ))}
              </ul>
            </section>
          </>
        ))
      )}
    </Page>
  );
}

const usable = ({ step }: FailureView) => step?.points.some((p) => p.usable) === true;

function Failures({ failures }: { failures: readonly FailureView[] }) {
  const [first, ...rest] = failures;
  if (first === undefined) {
    return (
      <section aria-labelledby="failed">
        <h2 id="failed">Failures</h2>
        <p className="muted">No job has failed here so far.</p>
      </section>
    );
  }
  return (
    <section aria-labelledby="failed">
      <h2 id="failed">{usable(first) ? 'Failed, and can still be opened' : 'The last failure'}</h2>
      <Failure failure={first} />
      {rest.length > 0 && (
        <ul className="lines">
          {rest.map(({ job, step }) => (
            <li key={job.id} className="line">
              <div className="row short">
                <div className="state">
                  <State of="job" is={job.state} />
                </div>
                <div className="what">
                  <Link to={`/app/runs/${job.id}`}>{job.name}</Link>
                  <span className="muted">{step === null ? '' : `at “${step.name ?? `covered step ${step.ordinal}`}”`}</span>
                </div>
                <div className="when">
                  <time dateTime={job.queuedAt}>{brief(job.queuedAt)}</time>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The way from the job to its failure, and what can be opened from there. */
function Failure({ failure: { job, step } }: { failure: FailureView }) {
  const off = { inspect: useBlocker('inspect'), replay: useBlocker('replay') };
  const point = (role: PointView['role']) => step?.points.find((p) => p.role === role);
  const [before, after] = [point('pre'), point('failure')];
  const base = `/app/runs/${job.id}`;
  const ends = step?.points.flatMap((p) => (p.usable && p.expiresAt !== null ? [p.expiresAt] : [])).sort((a, b) => a.localeCompare(b))[0];
  const name = step === null ? 'A step without a point' : (step.name ?? `Covered step ${step.ordinal}`);
  return (
    <article className="failure" aria-label={job.name}>
      <header>
        <h3>
          <Link to={base}>{job.name}</Link>
        </h3>
        <span className="muted">
          {job.repo}
          {job.headSha !== null && (
            <>
              {' '}
              · <span className="mono">{short(job.headSha)}</span>
            </>
          )}{' '}
          · {brief(job.queuedAt)}
        </span>
        <span className="until">
          {ends === undefined ? (
            <Mark tone="off">History only</Mark>
          ) : (
            <>
              Can be opened for <Countdown until={ends} />
            </>
          )}
        </span>
      </header>
      <ol className="way" aria-label="How it failed">
        <Station kind={before} role="Point before" />
        <li className="broke">
          <strong>{name}</strong>
          <span className="bad">{step === null || step.exitCode === null ? 'failed' : `exit ${step.exitCode}`}</span>
          {step !== null && step.durationMs !== null && <span className="muted">{duration(step.durationMs)}</span>}
        </li>
        <Station kind={after} role="Point after" />
      </ol>
      <div className="does">
        {step !== null && ends !== undefined && (
          <>
            <Action
              first
              to={`${base}/inspect?step=${step.id}`}
              blocked={off.inspect ?? closed(after, 'There is no point after this step.')}
            >
              Open the failed machine
            </Action>
            <Action to={`${base}/replays?step=${step.id}`} blocked={off.replay ?? closed(before, 'There is no point before this step.')}>
              Run this step again
            </Action>
          </>
        )}
        <Link to={base}>Details</Link>
      </div>
    </article>
  );
}
const closed = (point: PointView | undefined, missing: string) => (point === undefined ? missing : point.unusableReason);

function Station({ kind, role }: { kind: PointView | undefined; role: string }) {
  return (
    <li className={kind?.usable === true ? 'kept' : 'gone'}>
      <strong>{role}</strong>
      <span className="muted">
        {kind === undefined ? 'None' : kind.usable ? (kind.readyMs === null ? 'Ready' : `Ready after ${duration(kind.readyMs)}`) : 'Gone'}
      </span>
    </li>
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

/** What does not work on this installation now, and what is in the way. Nothing when all of it works. */
export function Readiness() {
  const { data, error, loading, reload } = useStatus();
  if (data === null)
    return error === null ? loading ? <Loading what="what is available" /> : null : <Problem error={error} retry={reload} />;
  const off = data.features.filter((f) => !f.enabled && f.key !== 'auth');
  if (off.length === 0) return null;
  return (
    <div className="notice bad">
      <p>
        <strong>{data.infrastructure.connected ? 'Not everything is switched on.' : 'Infrastructure not connected.'}</strong>{' '}
        {data.infrastructure.connected ? '' : data.infrastructure.message}
      </p>
      <details>
        <summary>
          {off.length} of {data.features.length - 1} functions are off
        </summary>
        <dl className="reasons">
          {off.map((feature) => (
            <div key={feature.key}>
              <dt>{FEATURES[feature.key]}</dt>
              {feature.blockers.map((b) => (
                <dd key={b.code}>{b.message}</dd>
              ))}
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
