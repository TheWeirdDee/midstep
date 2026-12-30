import type { FailureView, Feature, OverviewResponse, PointView, ReposResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad, useNow } from '../api.ts';
import { brief, duration, githubUrl, reason, short } from '../format.ts';
import { closed, standing, usable } from '../points.ts';
import { useBlocker, useStatus } from '../session.tsx';
import { Action, Countdown, Demo, Loading, Mark, Page, Problem, Standings, State } from '../ui.tsx';
import { Heads, RunLine } from './lines.tsx';
import { CleanupNotice, Meters } from './meters.tsx';
import { NothingConnected } from './repositories.tsx';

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
      {data !== null && <CleanupNotice cleanup={data.cleanup} />}
      {repos.data?.repos.length === 0 ? (
        <NothingConnected />
      ) : (
        data !== null &&
        repos.data !== null &&
        (data.recent.length === 0 ? (
          <div className="notice">
            <p>
              <strong>No job has arrived yet.</strong>
            </p>
            <p>
              Start the connected workflow by hand on GitHub. Whether its jobs can be taken, and what GitHub reported last, is on the page
              of{' '}
              {repos.data.repos.length === 1 ? (
                <Link to={`/app/repositories/${repos.data.repos[0]!.id}`}>{repos.data.repos[0]!.fullName}</Link>
              ) : (
                <Link to="/app/repositories">each repository</Link>
              )}
              .
            </p>
            <p>
              <Link to="/walkthrough">See a recorded job</Link>
            </p>
          </div>
        ) : (
          <>
            <div className="first-look">
              <Failures failures={data.failures} />
              <section aria-labelledby="use">
                <h2 id="use">In use now</h2>
                <Meters limits={data.limits} />
              </section>
            </div>
            <section aria-labelledby="recent">
              <header className="bar">
                <h2 id="recent">Recent runs</h2>
                <Link to="/app/runs">All runs</Link>
              </header>
              <Heads />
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

function Failures({ failures }: { failures: readonly FailureView[] }) {
  const now = useNow(failures.flatMap(({ step }) => step?.points.map((p) => p.expiresAt) ?? []));
  const [first, ...rest] = failures;
  if (first === undefined) {
    return (
      <section aria-labelledby="failed">
        <h2 id="failed">Failures</h2>
        <p className="muted">
          No job has failed here so far, so there is nothing to open. <Link to="/walkthrough">A recorded job</Link> shows what there would
          be.
        </p>
      </section>
    );
  }
  return (
    <section aria-labelledby="failed">
      <h2 id="failed">
        {first.step?.points.some((p) => usable(p, now)) === true ? 'Failed, and can still be opened' : 'No retained checkpoints'}
      </h2>
      <Failure failure={first} now={now} />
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
function Failure({ failure: { job, step }, now }: { failure: FailureView; now: number }) {
  const off = { inspect: useBlocker('inspect'), replay: useBlocker('replay') };
  const point = (role: PointView['role']) => step?.points.find((p) => p.role === role);
  const [before, after] = [point('pre'), point('failure')];
  const base = `/app/runs/${job.id}`;
  const ends = step?.points.flatMap((p) => (usable(p, now) ? [p.expiresAt ?? ''] : [])).sort((a, b) => a.localeCompare(b))[0];
  const url = githubUrl(job.runUrl);
  const name = step === null ? 'A step without a point' : (step.name ?? `Covered step ${step.ordinal}`);
  return (
    <article className="failure" aria-label={job.name}>
      <header>
        <h3>
          <Link to={base}>{job.name}</Link>
        </h3>
        {job.demo && <Demo />}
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
          ) : ends === '' ? (
            'Can be opened'
          ) : (
            <>
              Can be opened for <Countdown until={ends} />
            </>
          )}
        </span>
      </header>
      <ol className="way" aria-label="How it failed">
        <Station kind={before} now={now} role="Point before" />
        <li className="broke">
          <strong>{name}</strong>
          <span className="bad">
            {step === null || step.exitCode === null
              ? job.errorCode === null
                ? 'failed'
                : reason(job.errorCode)
              : `exit ${step.exitCode}`}
          </span>
          {step !== null && step.durationMs !== null && <span className="muted">{duration(step.durationMs)}</span>}
        </li>
        <Station kind={after} now={now} role="Point after" />
      </ol>
      <div className="does">
        {ends === undefined ? (
          <p className="muted">
            {step === null
              ? 'Midstep saw no step of it fail, so there was nothing to open.'
              : 'This was the last job to fail. Its points are gone, so no copy can start from it. A new failure brings new ones.'}{' '}
            <Link to="/walkthrough">See a recorded one</Link>
          </p>
        ) : (
          <>
            <Action
              first
              to={`${base}/inspect?step=${step!.id}`}
              blocked={off.inspect ?? closed(after, now, 'There is no point after this step.')}
            >
              Open the failed machine
            </Action>
            <Action
              to={`${base}/replays?step=${step!.id}`}
              blocked={off.replay ?? closed(before, now, 'There is no point before this step.')}
            >
              Run this step again
            </Action>
          </>
        )}
        <Link to={base}>Details</Link>
        {url !== null && (
          <a href={url} rel="noreferrer">
            On GitHub
          </a>
        )}
      </div>
    </article>
  );
}

function Station({ kind, role, now }: { kind: PointView | undefined; role: string; now: number }) {
  return (
    <li className={usable(kind, now) ? 'kept' : 'gone'}>
      <strong>{role}</strong>
      <span className="muted">
        <Standings is={standing(kind, now)} />
        {usable(kind, now) && kind?.readyMs != null && <> after {duration(kind.readyMs)}</>}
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
