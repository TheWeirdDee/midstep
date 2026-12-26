import type { EvidenceReport } from '@midstep/contract';
import { Table } from './ui.tsx';

const value = (n: number | null): string => (n === null ? '–' : n.toLocaleString('en-GB'));

/** Timings with their sample size next to them. A number without its sample size is not shown anywhere. */
export function Measures({ report, only, name = 'Timings' }: { report: EvidenceReport; only?: readonly string[]; name?: string }) {
  const stats = report.stats.filter((s) => only === undefined || only.includes(s.metric));
  if (report.notMeasured !== null || stats.length === 0) {
    return (
      <p className="notice">
        <strong>Not measured.</strong> {report.notMeasured ?? 'The recorded run has no timing for this.'}
      </p>
    );
  }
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
        <dt>Finished</dt>
        <dd className="mono">{report.generatedAt.replace('T', ' ').slice(0, 19)} UTC</dd>
      </div>
      <div>
        <dt>virtax</dt>
        <dd className="mono">{host.virtaxBuild}</dd>
      </div>
      <div>
        <dt>SDK</dt>
        <dd className="mono">{host.sdkVersion}</dd>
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
      {report.gitSha !== null && (
        <div>
          <dt>Midstep commit</dt>
          <dd className="mono">{report.gitSha.slice(0, 10)}</dd>
        </div>
      )}
    </dl>
  );
}
