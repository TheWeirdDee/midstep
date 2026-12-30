import type { ReposResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { Loading, MODES, Page, Problem, Table } from '../ui.tsx';
import { branchOf, fileOf, Standing, why } from './fields.tsx';

export default function Repositories() {
  const { data, error, loading, reload } = useLoad<ReposResponse>('/api/repos');
  return (
    <Page
      title="Repositories"
      lead="Midstep takes jobs from one branch and one workflow of each of these, and from nowhere else."
      actions={
        <Link className="button first" to="/app/repositories/connect">
          Connect a repository
        </Link>
      }
    >
      {loading && <Loading what="the repositories" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data?.repos.length === 0 && <NothingConnected />}
      {data !== null && data.repos.length > 0 && (
        <Table name="Connected repositories" head={['Repository', 'State', 'Branch', 'Workflow', 'Capture', 'Points kept']}>
          {data.repos.map((repo) => (
            <tr key={repo.id}>
              <th scope="row">
                <Link to={`/app/repositories/${repo.id}`}>{repo.fullName}</Link>
              </th>
              <td className="short">
                <Standing repo={repo} />
                <span className="muted">{why(repo)}</span>
              </td>
              <td className="mono">{branchOf(repo)}</td>
              <td className="mono">{fileOf(repo)}</td>
              <td>{MODES[repo.captureMode]}</td>
              <td className="num">{repo.retentionHours} h</td>
            </tr>
          ))}
        </Table>
      )}
    </Page>
  );
}

export const NothingConnected = () => (
  <div className="notice">
    <p>
      <strong>No repository is connected yet.</strong>
    </p>
    <ol>
      <li>Install the GitHub App on a repository that you administer.</li>
      <li>Choose its branch and its workflow file here. If it has none for Midstep, you get one to commit.</li>
      <li>Start that workflow on GitHub. Its job shows up under Runs.</li>
    </ol>
    <Link className="button first" to="/app/repositories/connect">
      Connect a repository
    </Link>
    <p>
      <Link to="/walkthrough">See a recorded job first</Link>
    </p>
  </div>
);
