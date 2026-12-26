import type { CapabilityStatus, EvidenceReport, PublicResults } from '@midstep/contract';
import { useLoad } from '../api.ts';
import { githubUrl } from '../format.ts';
import { Compared, Host, Measures } from '../measures.tsx';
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

function Checks({ report, name }: { report: EvidenceReport; name: string }) {
  if (report.checks.length === 0) {
    return (
      <p className="notice">
        <strong>Not run.</strong> {report.notMeasured}
      </p>
    );
  }
  return (
    <>
      <p>
        {report.checks.filter((c) => c.result === 'pass').length} of {report.checks.length} passed.
      </p>
      <Table name={name} head={['Check', 'Result', 'What was seen']}>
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
  );
}

/** A job that GitHub gave to a runner of Midstep's, and what was seen in copies of its machine. */
function RealJob({ report }: { report: EvidenceReport }) {
  const url = githubUrl(report.job?.url ?? null);
  return (
    <section aria-labelledby="real">
      <h2 id="real">A real GitHub job</h2>
      <p>
        The demo workflow of this project, run by GitHub on a virtax machine. Its last step fails on purpose.{' '}
        {url !== null && (
          <a href={url} rel="noreferrer">
            The job on GitHub
          </a>
        )}
      </p>
      <Host report={report} />
      <Checks report={report} name="Checks of the real job" />
      <h3>Its timings</h3>
      <Measures report={report} name="Timings of the real job" />
    </section>
  );
}

export default function Report() {
  const results = useLoad<PublicResults>('/api/public/results');
  const status = useStatus();
  const report = results.data?.report;
  const github = results.data?.github ?? null;
  return (
    <Page
      title="Report"
      lead="Written from the last recorded run, by the command that ran it. A run that did not happen leaves an empty table, not an estimate."
    >
      {results.loading && <Loading what="the report" />}
      {results.error !== null && <Problem error={results.error} retry={results.reload} />}
      {report !== undefined && (
        <>
          {github !== null && <RealJob report={github} />}
          {results.data?.comparison && (
            <section aria-labelledby="compared">
              <h2 id="compared">Whole jobs with and without points</h2>
              <Compared comparison={results.data.comparison} full />
            </section>
          )}
          {github !== null && <h2>The mechanism, without GitHub</h2>}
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
            <Checks report={report} name="Checks" />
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
