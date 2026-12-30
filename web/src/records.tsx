import type { EvidenceRecord } from '@midstep/contract';
import { brief, githubUrl, short, SOURCE } from './format.ts';
import { useStatus } from './session.tsx';
import { Mark, Table } from './ui.tsx';

const kind = ({ mode, channel }: EvidenceRecord): string =>
  mode === 'github' ? 'A real GitHub job' : channel === 'broker' ? 'Driver, through the host broker' : 'Driver, on a stock image';

/** Every recorded run of the checks. An older one is never replaced, so that a number can be traced to where it came from. */
export function Records({ records }: { records: readonly EvidenceRecord[] }) {
  const running = useStatus().data?.commit ?? null;
  if (records.length === 0) return <p className="notice">No run of the checks has been recorded yet.</p>;
  return (
    <Table name="Recorded runs of the checks" head={['What was tested', 'Checks', 'When, in UTC', 'Commit', 'virtax', 'Sources']}>
      {records.map((record) => {
        const url = githubUrl(record.jobUrl);
        const all = record.passed + record.failed + record.notRun;
        return (
          <tr key={record.folder}>
            <th scope="row">
              {kind(record)}
              {record.current && <span className="muted">Shown in full in the report</span>}
            </th>
            <td>
              <Mark tone={record.failed > 0 ? 'bad' : record.notRun > 0 ? 'off' : 'good'}>
                {record.passed} of {all} passed
              </Mark>
              {record.failed + record.notRun > 0 && (
                <span className="muted">
                  {record.failed} failed, {record.notRun} not run
                </span>
              )}
            </td>
            <td className="num">
              <time dateTime={record.generatedAt}>{brief(record.generatedAt)}</time>
            </td>
            <td>
              {record.gitSha === null ? (
                'Not known'
              ) : (
                <a className="mono" href={`${SOURCE}/commit/${record.gitSha}`} rel="noreferrer">
                  {short(record.gitSha)}
                </a>
              )}
              {running !== null && (
                <span className="muted">{record.gitSha === running ? 'Running here now' : 'Not what runs here now'}</span>
              )}
            </td>
            <td className="mono">
              {record.virtaxBuild ?? 'Not known'}
              {record.sdkVersion !== null && <span className="muted">SDK {record.sdkVersion}</span>}
            </td>
            <td>
              <a href={`${SOURCE}/tree/main/results/${record.folder}`} rel="noreferrer">
                Raw files
              </a>
              {url !== null && (
                <>
                  {', '}
                  <a href={url} rel="noreferrer">
                    job
                  </a>
                </>
              )}
            </td>
          </tr>
        );
      })}
    </Table>
  );
}
