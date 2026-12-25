import type { PublicResults, PublicRun } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { duration, githubUrl, short } from '../format.ts';
import { Timetable, type Stop } from '../timetable.tsx';
import { Loading, MODES, Page, Problem, State, Time } from '../ui.tsx';

export default function Runs() {
  const { data, error, loading, reload } = useLoad<PublicResults>('/api/public/results');
  return (
    <Page
      title="Recorded runs"
      lead="Runs an owner chose to publish. Step names, logs and machine details stay private, because a job can write anything into them."
    >
      {loading && <Loading what="the runs" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && data.runs.length === 0 && (
        <div className="notice">
          <p>
            <strong>No run has been published yet.</strong>
          </p>
          {data.report.notMeasured !== null && <p>{data.report.notMeasured}</p>}
          <p>
            <Link to="/docs/mechanism">How a run works</Link>
          </p>
        </div>
      )}
      {data?.runs.map((run) => (
        <Run key={run.id} run={run} />
      ))}
    </Page>
  );
}

function Run({ run }: { run: PublicRun }) {
  const url = githubUrl(run.runUrl);
  const point = (points: PublicRun['steps'][number]['points'], role: 'pre' | 'failure') => {
    const found = points.find((p) => p.role === role);
    if (found === undefined) return undefined;
    return (
      <>
        <State of="point" is={found.state} />
        {found.readyMs !== null && <span className="mono">{duration(found.readyMs)}</span>}
      </>
    );
  };
  const stops = [...run.steps]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((step): Stop => ({
      key: `${step.coverage}-${step.ordinal}`,
      kind: step.coverage === 'unsupported' ? 'through' : step.state === 'failed' ? 'failed' : 'covered',
      name: step.coverage === 'unsupported' ? 'Step without a point' : `Covered step ${step.ordinal}`,
      note: <State of="step" is={step.state} />,
      before: point(step.points, 'pre'),
      ran: step.durationMs === null ? undefined : <span className="mono">{duration(step.durationMs)}</span>,
      exit: step.exitCode === null ? undefined : <span className={step.exitCode === 0 ? 'mono' : 'mono bad'}>{step.exitCode}</span>,
      after: point(step.points, 'failure'),
    }));
  return (
    <section aria-label={`Run ${run.id}`} className="run">
      <h2>
        <State of="job" is={run.outcome} /> {run.mode === 'github' ? 'GitHub job' : 'Driver run, without GitHub'}
      </h2>
      <dl className="facts">
        <div>
          <dt>Started</dt>
          <dd>{run.startedAt === null ? 'Not started' : <Time iso={run.startedAt} date />}</dd>
        </div>
        <div>
          <dt>Published</dt>
          <dd>
            <Time iso={run.publishedAt} date />
          </dd>
        </div>
        <div>
          <dt>Capture</dt>
          <dd>{MODES[run.captureMode]}</dd>
        </div>
        {run.headSha !== null && (
          <div>
            <dt>Commit</dt>
            <dd className="mono">{short(run.headSha)}</dd>
          </div>
        )}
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
      <Timetable label="Steps" titles={{ before: 'Before', ran: 'Ran', exit: 'Exit', after: 'After' }} stops={stops} />
      {run.replays.length > 0 && (
        <>
          <h3>Replays</h3>
          <ul className="list">
            {run.replays.map((replay, index) => (
              <li key={index}>
                Covered step {replay.stepOrdinal}, {replay.patched ? 'with a source change' : 'unchanged'}: {replay.summary}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
