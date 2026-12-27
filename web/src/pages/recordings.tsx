import type { PublicResults, PublicRun } from '@midstep/contract';
import { Link, useSearchParams } from 'react-router';
import { useLoad } from '../api.ts';
import { duration, githubUrl, short } from '../format.ts';
import { ReplayGroups } from '../replays.tsx';
import { Timetable, type Diamond, type Stop } from '../timetable.tsx';
import { captured, Choice, Loading, Mark, MODES, Page, Problem, State, Time } from '../ui.tsx';

const KINDS = { all: 'All', github: 'GitHub jobs', driver: 'Without GitHub' } as const;
type Kind = keyof typeof KINDS;
const isKind = (value: string | null): value is Kind => value !== null && Object.hasOwn(KINDS, value);

export default function Recordings() {
  const { data, error, loading, reload } = useLoad<PublicResults>('/api/public/results');
  const [query, setQuery] = useSearchParams();
  const asked = query.get('show');
  const kind = isKind(asked) ? asked : 'all';
  const of = (which: Kind) => (data?.runs ?? []).filter((run) => which === 'all' || run.mode === which);
  const newest = (a: PublicRun, b: PublicRun) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '');
  // What GitHub ran comes first: that is what Midstep is for. The rest shows the mechanism alone.
  const shown = [...of('github').sort(newest), ...of('driver').sort(newest)].filter((run) => kind === 'all' || run.mode === kind);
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
      {data !== null && data.runs.length > 0 && (
        <>
          <Choice
            label="Which runs to show"
            options={(Object.keys(KINDS) as Kind[]).map((key) => ({ key, name: KINDS[key], count: of(key).length }))}
            chosen={kind}
            choose={(key) => setQuery(key === 'all' ? {} : { show: key }, { replace: true })}
          />
          {shown.length === 0 && <p className="notice">None of the published runs is of this kind.</p>}
          {shown.map((run) => (
            <Run key={run.id} run={run} kept={data.kept.find(({ runId }) => runId === run.id)} />
          ))}
        </>
      )}
    </Page>
  );
}

type Kept = PublicResults['kept'][number];

/** Tells a record from something that is still there. Both look the same in a table of past times. */
function Availability({ kept }: { kept: Kept | undefined }) {
  if (kept === undefined) {
    return (
      <p>
        <Mark tone="off">History only.</Mark> The machine ended with the job, and there is no point of it here any more. What follows was
        written down while they existed.
      </p>
    );
  }
  return (
    <p>
      <Mark tone="plain">
        {kept.points} {kept.points === 1 ? 'point is' : 'points are'} still kept,
      </Mark>{' '}
      the first until <Time iso={kept.until} date />. The machine itself ended with the job. The owner can start copies from a point until
      it is deleted.
    </p>
  );
}

function Run({ run, kept }: { run: PublicRun; kept: Kept | undefined }) {
  const url = githubUrl(run.runUrl);
  const point = (points: PublicRun['steps'][number]['points'], role: 'pre' | 'failure') => {
    const found = points.find((p) => p.role === role);
    if (found === undefined) return undefined;
    return (
      <>
        {found.state === 'ready' && kept === undefined ? <Mark tone="off">Was ready</Mark> : <State of="point" is={found.state} />}
        {found.readyMs !== null && <span className="mono">{duration(found.readyMs)}</span>}
      </>
    );
  };
  const diamond = (points: PublicRun['steps'][number]['points'], role: 'pre' | 'failure'): Diamond | undefined => {
    const found = points.find((p) => p.role === role);
    return found === undefined ? undefined : found.state === 'ready' && kept !== undefined ? 'kept' : 'gone';
  };
  const covered = run.steps.filter((step) => step.coverage === 'observed').length;
  const stops = run.steps.map((step): Stop => ({
    key: `${step.coverage}-${step.ordinal}`,
    kind: step.coverage === 'unsupported' ? 'through' : step.state === 'failed' ? 'failed' : 'covered',
    state: step.state,
    name: step.coverage === 'unsupported' ? 'Step without a point' : `Covered step ${step.ordinal}`,
    note: <State of="step" is={step.state} />,
    before: point(step.points, 'pre'),
    ran: step.durationMs === null ? undefined : <span className="mono">{duration(step.durationMs)}</span>,
    exit: step.exitCode === null ? undefined : <span className={step.exitCode === 0 ? 'mono' : 'mono bad'}>{step.exitCode}</span>,
    after: point(step.points, 'failure'),
    diamonds: { before: diamond(step.points, 'pre'), after: diamond(step.points, 'failure') },
  }));
  return (
    <section aria-label={`Run ${run.id}`} className="run">
      <h2>
        <State of="job" is={run.outcome} /> {run.mode === 'github' ? 'GitHub job' : 'Driver run, without GitHub'}
      </h2>
      <Availability kept={kept} />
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
          <dd>{covered === 0 ? captured(run.captureMode, covered, true) : MODES[run.captureMode]}</dd>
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
          <ReplayGroups
            batches={run.replays.map((replay, index) => ({
              key: String(index),
              group: `${replay.stepOrdinal} ${replay.patched}`,
              title: `Covered step ${replay.stepOrdinal}, ${replay.patched ? 'with a source change' : 'unchanged'}:`,
              counts: replay.counts,
            }))}
          />
        </>
      )}
    </section>
  );
}
