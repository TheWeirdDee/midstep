import type { PointsResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad, useNow } from '../api.ts';
import { brief, duration } from '../format.ts';
import { closed, standing } from '../points.ts';
import { useBlocker } from '../session.tsx';
import { Action, Countdown, Demo, Loading, Page, Problem, Standings, State, Table } from '../ui.tsx';

export default function Points() {
  const { data, error, loading, reload } = useLoad<PointsResponse>('/api/points', () => 10_000);
  const off = { inspect: useBlocker('inspect'), replay: useBlocker('replay') };
  const now = useNow(data?.points.map(({ point }) => point.expiresAt) ?? []);
  return (
    <Page
      title="Points"
      lead="Each is a whole machine, memory and disk, as it was at one moment of a job. It is on the cluster until its time is up."
    >
      {loading && <Loading what="the points" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data?.points.length === 0 && (
        <p className="notice">
          No point is kept right now. A job that fails leaves the points of its failed step here. How long they stay is a{' '}
          <Link to="/app/settings">setting of the repository</Link>.
        </p>
      )}
      {data !== null && data.points.length > 0 && (
        <Table name="Points" head={['Step', 'Point', 'Job', 'Ready after', 'Deleted in', 'What it is good for']}>
          {data.points.map(({ point, job, step }) => {
            const base = `/app/runs/${job.id}`;
            const before = point.role === 'pre';
            return (
              <tr key={point.id}>
                <th scope="row">
                  {step.name ?? `Covered step ${step.ordinal}`}
                  <span className="under">
                    <State of="step" is={step.state} />
                  </span>
                </th>
                <td>
                  {before ? 'Before it' : 'After it failed'}
                  <span className="under">
                    <Standings is={standing(point, now)} />
                  </span>
                </td>
                <td>
                  <Link to={base}>{job.name}</Link> {job.demo && <Demo />}
                  <span className="muted">{brief(job.queuedAt)}</span>
                </td>
                <td className="num">{point.readyMs === null ? '–' : duration(point.readyMs)}</td>
                <td className="num">{point.expiresAt === null ? 'When the job has ended' : <Countdown until={point.expiresAt} />}</td>
                <td>
                  <Action
                    to={before ? `${base}/replays?step=${step.id}` : `${base}/inspect?step=${step.id}`}
                    blocked={(before ? off.replay : off.inspect) ?? closed(point, now, '')}
                  >
                    {before ? 'Run the step again' : 'Open the machine'}
                  </Action>
                </td>
              </tr>
            );
          })}
        </Table>
      )}
    </Page>
  );
}
