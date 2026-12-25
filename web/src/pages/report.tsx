import type { CapabilityStatus, PublicResults } from '@midstep/contract';
import { useLoad } from '../api.ts';
import { Host, Measures } from '../measures.tsx';
import { useStatus } from '../session.tsx';
import { Loading, Mark, Page, Problem, Table, Time } from '../ui.tsx';

const EVIDENCE: Record<CapabilityStatus, string> = {
  not_tested: 'Not tested',
  documented: 'Documented by virtax or GitHub, not tried here',
  compile_verified: 'Compiles against the real SDK, not run',
  contract_tested: 'Tested against a stand-in, not a cluster',
  live_verified: 'Shown on a real cluster',
  failed: 'Failed on a real cluster',
  unavailable: 'Not available',
};
const RESULT = { pass: ['plain', 'Pass'], fail: ['bad', 'Fail'], not_run: ['off', 'Not run'] } as const;

export default function Report() {
  const results = useLoad<PublicResults>('/api/public/results');
  const status = useStatus();
  const report = results.data?.report;
  return (
    <Page
      title="Report"
      lead="Written from the last recorded run, by the command that ran it. A run that did not happen leaves an empty table, not an estimate."
    >
      {results.loading && <Loading what="the report" />}
      {results.error !== null && <Problem error={results.error} retry={results.reload} />}
      {report !== undefined && (
        <>
          <Host report={report} />
          <section aria-labelledby="timings">
            <h2 id="timings">Timings</h2>
            <Measures report={report} />
            {report.stats.length > 0 && (
              <p className="muted">
                Median and p95 are nearest-rank: each is a value that was measured. p95 is left out below 20 samples, where it would only be
                the highest one.
              </p>
            )}
          </section>
          <section aria-labelledby="checks">
            <h2 id="checks">Checks</h2>
            {report.checks.length === 0 ? (
              <p className="notice">
                <strong>Not run.</strong> {report.notMeasured}
              </p>
            ) : (
              <>
                <p>
                  {report.checks.filter((c) => c.result === 'pass').length} of {report.checks.length} passed.
                </p>
                <Table name="Checks" head={['Check', 'Result', 'What was seen']}>
                  {report.checks.map((check) => (
                    <tr key={check.id}>
                      <th scope="row">{check.title}</th>
                      <td>
                        <Mark tone={RESULT[check.result][0]}>{RESULT[check.result][1]}</Mark>
                      </td>
                      <td className="method">{check.detail}</td>
                    </tr>
                  ))}
                </Table>
              </>
            )}
          </section>
        </>
      )}
      <section aria-labelledby="evidence">
        <h2 id="evidence">What stands behind each part</h2>
        <p>
          Inspection and replay stay off until this installation’s own cluster has shown that they are safe there. No setting overrides
          that.
        </p>
        {status.data === null && status.loading && <Loading what="the list" />}
        {status.data === null && status.error !== null && <Problem error={status.error} retry={status.reload} />}
        {status.data !== null && (
          <Table name="Evidence for each capability" head={['Capability', 'Evidence', 'Detail', 'Checked']}>
            {status.data.capabilities.map((c) => (
              <tr key={c.key}>
                <th scope="row">{c.title}</th>
                <td>
                  <Mark tone={c.status === 'live_verified' ? 'plain' : c.status === 'failed' ? 'bad' : 'off'}>{EVIDENCE[c.status]}</Mark>
                </td>
                <td className="method">{c.detail}</td>
                <td>{c.checkedAt === null ? 'Never on a cluster' : <Time iso={c.checkedAt} date />}</td>
              </tr>
            ))}
          </Table>
        )}
      </section>
    </Page>
  );
}
