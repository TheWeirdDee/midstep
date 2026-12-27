import type { EvidenceReport, PublicResults } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { Capabilities } from '../capabilities.tsx';
import { brief, githubUrl } from '../format.ts';
import { RecordedWith } from '../measures.tsx';
import { Loading, Page, Problem, State, Table } from '../ui.tsx';

/** What everybody can see of this installation, and what its own cluster has shown. */
export default function Evidence() {
  const { data, error, loading, reload } = useLoad<PublicResults>('/api/public/results');
  return (
    <Page title="Evidence" lead="What the public site shows of this installation, and what this cluster has shown to be safe on it.">
      {loading && <Loading what="the evidence" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (
        <>
          <section aria-labelledby="records">
            <h2 id="records">Records</h2>
            <p>
              Written by the commands that looked at a run, and kept in the repository. <Link to="/report">The public report</Link>
            </p>
            <Table name="Records" head={['Record', 'Checks passed', 'Recorded', 'With commit', 'Source']}>
              <Record name="A real GitHub job" report={data.github} />
              <Record name="The mechanism, without GitHub" report={data.report.mode === 'none' ? null : data.report} />
            </Table>
          </section>
          <section aria-labelledby="published">
            <h2 id="published">Runs on the public site</h2>
            {data.runs.length === 0 ? (
              <p className="muted">None. A finished run can be published from its own page.</p>
            ) : (
              <Table name="Published runs" head={['Run', 'State', 'Published', 'Points left', 'Source']}>
                {data.runs.map((run) => {
                  const url = githubUrl(run.runUrl);
                  const kept = data.kept.find(({ runId }) => runId === run.id);
                  return (
                    <tr key={run.id}>
                      <th scope="row">{run.mode === 'github' ? 'GitHub job' : 'Driver run, without GitHub'}</th>
                      <td>
                        <State of="job" is={run.outcome} />
                      </td>
                      <td className="num">{brief(run.publishedAt)}</td>
                      <td className="num">{kept?.points ?? 'None'}</td>
                      <td>
                        {url === null ? (
                          '–'
                        ) : (
                          <a href={url} rel="noreferrer">
                            On GitHub
                          </a>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </Table>
            )}
          </section>
        </>
      )}
      <section aria-labelledby="stands">
        <h2 id="stands">What stands behind each part</h2>
        <p>Inspection and replay stay off until this cluster has shown that they are safe there. No setting overrides that.</p>
        <Capabilities />
      </section>
    </Page>
  );
}

function Record({ name, report }: { name: string; report: EvidenceReport | null }) {
  if (report === null) {
    return (
      <tr>
        <th scope="row">{name}</th>
        <td colSpan={4} className="method">
          Not recorded
        </td>
      </tr>
    );
  }
  const url = githubUrl(report.job?.url ?? null);
  return (
    <tr>
      <th scope="row">{name}</th>
      <td className="num">
        {report.checks.filter((check) => check.result === 'pass').length} of {report.checks.length}
      </td>
      <td className="num">{brief(report.generatedAt)}</td>
      <td>{report.gitSha === null ? '–' : <RecordedWith sha={report.gitSha} />}</td>
      <td>
        {url === null ? (
          '–'
        ) : (
          <a href={url} rel="noreferrer">
            On GitHub
          </a>
        )}
      </td>
    </tr>
  );
}
