import type { EvidenceRecord, PublicResults } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { Capabilities } from '../capabilities.tsx';
import { brief, githubUrl, short } from '../format.ts';
import { Records } from '../records.tsx';
import { useStatus } from '../session.tsx';
import { Loading, Mark, Page, Problem, State, Table } from '../ui.tsx';

/** What everybody can see of this installation, and what its own cluster has shown. */
export default function Evidence() {
  const { data, error, loading, reload } = useLoad<PublicResults>('/api/public/results');
  return (
    <Page title="Evidence" lead="What the public site shows of this installation, and what this cluster has shown to be safe on it.">
      {loading && <Loading what="the evidence" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (
        <>
          <Deployed records={data.records} />
          <section aria-labelledby="records">
            <h2 id="records">Recorded runs of the checks</h2>
            <p>
              Written by the commands that ran them, and kept in the repository. They tell what was so at that time, with that commit.{' '}
              <Link to="/report">What each check saw</Link>
            </p>
            <Records records={data.records} />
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

/** What runs here now, and whether that is what was tested. */
function Deployed({ records }: { records: readonly EvidenceRecord[] }) {
  const { data } = useStatus();
  if (data === null) return null;
  const { commit, version, infrastructure } = data;
  const tested = records.filter((record) => record.gitSha !== null && record.gitSha === commit);
  const newest = records[0];
  return (
    <section aria-labelledby="now">
      <h2 id="now">What runs here now</h2>
      <dl className="facts">
        <div>
          <dt>Midstep</dt>
          <dd>
            {version}
            {commit !== null && (
              <>
                , <span className="mono">{short(commit)}</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>virtax</dt>
          <dd className="mono">{infrastructure.build ?? 'Not connected'}</dd>
        </div>
        <div>
          <dt>Tested as it is</dt>
          <dd>
            {commit === null ? (
              <Mark tone="off">Its commit is not known</Mark>
            ) : tested.length > 0 ? (
              <Mark tone="good">Yes, {brief(tested[0]!.generatedAt)}</Mark>
            ) : (
              <Mark tone="off">
                {newest === undefined ? 'No' : `No. The newest record is of ${short(newest.gitSha ?? 'another commit')}`}
              </Mark>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}
