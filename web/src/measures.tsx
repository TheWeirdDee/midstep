import type { Comparison, EvidenceReport, Stat } from '@midstep/contract';
import { Pairs, Ranges } from './charts.tsx';
import { githubUrl, short } from './format.ts';
import { useStatus } from './session.tsx';
import { Table } from './ui.tsx';

const value = (n: number | null): string => (n === null ? '–' : n.toLocaleString('en-GB'));

/** Timings with their sample size next to them. A number without its sample size is not shown anywhere. */
export function Measures({ report, name = 'Timings' }: { report: Pick<EvidenceReport, 'stats' | 'notMeasured'>; name?: string }) {
  if (report.notMeasured !== null || report.stats.length === 0) {
    return (
      <p className="notice">
        <strong>Not measured.</strong> {report.notMeasured ?? 'The recorded run has no timing for this.'}
      </p>
    );
  }
  return (
    <>
      <Ranges stats={report.stats} />
      <details className="numbers">
        <summary>All numbers, and how each was measured</summary>
        <Numbers stats={report.stats} name={name} />
      </details>
    </>
  );
}

function Numbers({ stats, name }: { stats: readonly Stat[]; name: string }) {
  return (
    <Table name={name} head={['Timing', 'Samples', 'Failed', 'Median', 'p95', 'Lowest', 'Highest', 'How it was measured']}>
      {stats.map((s) => (
        <tr key={s.metric}>
          <th scope="row">{s.title}</th>
          <td className="num">{s.n}</td>
          <td className="num">{s.failures}</td>
          <td className="num">{s.median === null ? '–' : `${value(s.median)} ${s.unit}`}</td>
          <td className="num">{s.p95 === null ? '–' : `${value(s.p95)} ${s.unit}`}</td>
          <td className="num">{value(s.min)}</td>
          <td className="num">{value(s.max)}</td>
          <td className="method">{s.notMeasured ?? s.method}</td>
        </tr>
      ))}
    </Table>
  );
}

/** The commit that a record was made with, which is seldom the one that shows it. */
export function RecordedWith({ sha }: { sha: string }) {
  const running = useStatus().data?.commit ?? null;
  return (
    <>
      <span className="mono">{short(sha)}</span>
      {running !== null && (
        <span className="muted">
          {running === sha ? (
            'This site runs the same one'
          ) : (
            <>
              This site runs <span className="mono">{running.slice(0, 10)}</span>
            </>
          )}
        </span>
      )}
    </>
  );
}

export function Host({ report }: { report: EvidenceReport }) {
  if (report.host === null) return null;
  const { host } = report;
  return (
    <dl className="facts">
      <div>
        <dt>Mode</dt>
        <dd>{report.mode === 'github' ? 'Real GitHub job' : 'Driver, without GitHub'}</dd>
      </div>
      <div>
        <dt>Recorded</dt>
        <dd className="mono">{report.generatedAt.replace('T', ' ').slice(0, 19)} UTC</dd>
      </div>
      {report.gitSha !== null && (
        <div>
          <dt>With Midstep commit</dt>
          <dd>
            <RecordedWith sha={report.gitSha} />
          </dd>
        </div>
      )}
      <div>
        <dt>virtax</dt>
        <dd className="mono">
          {host.virtaxBuild}, SDK {host.sdkVersion}
        </dd>
      </div>
      <div>
        <dt>Host</dt>
        <dd>
          {host.workers} {host.workers === 1 ? 'worker' : 'workers'}, {host.architecture},{' '}
          {{ 'bare-metal': 'bare metal', nested: 'nested virtualization', unknown: 'virtualization not known' }[host.virtualization]}
        </dd>
      </div>
      <div>
        <dt>virtax’s API answers in</dt>
        <dd>{host.apiMs} ms</dd>
      </div>
    </dl>
  );
}

/** The same job on GitHub with and without points, run in turns. */
export function Compared({ comparison, full = false }: { comparison: Comparison; full?: boolean }) {
  const { stats, run } = comparison;
  const url = githubUrl(run.url);
  const of = (metric: string) => stats.find((s) => s.metric === metric);
  const [on, off, extra] = [of('compare_job_ms:on'), of('compare_job_ms:off'), of('compare_job_extra_ms')];
  if (on === undefined || off === undefined || extra === undefined) return null;
  return (
    <>
      <p>
        GitHub ran the same job {on.n + on.failures} times with points and {off.n + off.failures} times without, in turns and one at a time.
        In each pair, the one with points took {value(extra.median)} ms longer in the median, for a job of {value(off.median)} ms.{' '}
        {url !== null && (
          <a href={url} rel="noreferrer">
            The run on GitHub
          </a>
        )}
      </p>
      <Pairs comparison={comparison} />
      {full && (
        <details className="numbers">
          <summary>All numbers, and how each was measured</summary>
          <Numbers stats={stats} name="Whole jobs with and without points" />
        </details>
      )}
    </>
  );
}
