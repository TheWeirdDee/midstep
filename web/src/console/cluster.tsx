import type { CleanupView, ClusterResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { brief, reason } from '../format.ts';
import { useOwner, useStatus } from '../session.tsx';
import { Countdown, Loading, Mark, Page, Problem, Table } from '../ui.tsx';
import { Meters } from './meters.tsx';
import { Readiness } from './overview.tsx';

const PURPOSE = {
  original: 'Runs a job',
  inspection: 'An open copy',
  replay: 'Runs a step again',
  driver: 'Driver, without GitHub',
} as const;
const CLEANUP: Record<CleanupView['state'], readonly ['busy' | 'bad' | 'off', string]> = {
  going: ['busy', 'Being deleted'],
  stuck: ['bad', 'Will not go'],
  foreign: ['off', 'Not ours'],
};

export default function Cluster() {
  const { me } = useOwner();
  const { data: status } = useStatus();
  const { data, error, loading, reload } = useLoad<ClusterResponse>('/api/cluster', () => 5_000);
  return (
    <Page
      title="Cluster"
      lead={
        status === null ? undefined : (
          <>
            {status.infrastructure.message}
            {status.infrastructure.build !== null && (
              <>
                {' '}
                virtax <span className="mono">{status.infrastructure.build}</span>
              </>
            )}
          </>
        )
      }
    >
      <Readiness />
      {loading && <Loading what="what is in use" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (
        <>
          <Meters limits={data.limits} all />
          <section aria-labelledby="machines">
            <h2 id="machines">Machines</h2>
            {data.machines.length === 0 ? (
              <p className="muted">None is running. A job that arrives starts one.</p>
            ) : (
              <Table name="Machines" head={['What for', 'Job', 'Since', 'Ended by force in', 'Size']}>
                {data.machines.map((machine, index) => (
                  <tr key={index}>
                    <th scope="row">{PURPOSE[machine.purpose]}</th>
                    <td>
                      {machine.job === null ? (
                        <span className="fresh">Not one of yours</span>
                      ) : (
                        <Link to={`/app/runs/${machine.job.id}`}>{machine.job.name}</Link>
                      )}
                    </td>
                    <td className="num">{brief(machine.since)}</td>
                    <td className="num">
                      <Countdown until={machine.endsBy} />
                    </td>
                    <td className="num">
                      {machine.cpus} CPU, {machine.memoryMiB / 1024} GiB
                    </td>
                  </tr>
                ))}
              </Table>
            )}
          </section>
          {me.user.role === 'owner' && <Cleanup items={data.cleanup} />}
          <section aria-labelledby="limits">
            <h2 id="limits">Time limits</h2>
            <p>What takes longer is ended. The limits are set in the controller’s environment, so that no page can raise them.</p>
            <dl className="facts">
              {(
                [
                  ['A job', data.limits.minutes.job],
                  ['Waiting while no machine is at work', data.limits.minutes.queue],
                  ['An open copy', data.limits.minutes.session],
                  ['One attempt at a step', data.limits.minutes.replay],
                ] as const
              ).map(([name, minutes]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{minutes < 1 ? `${minutes * 60} seconds` : `${minutes} minutes`}</dd>
                </div>
              ))}
            </dl>
          </section>
        </>
      )}
    </Page>
  );
}

function Cleanup({ items }: { items: readonly CleanupView[] }) {
  return (
    <section aria-labelledby="cleanup">
      <h2 id="cleanup">Clean-up</h2>
      {items.length === 0 ? (
        <p className="muted">Nothing is waiting to be deleted.</p>
      ) : (
        <>
          <p>
            What will not go is tried again for as long as it takes, with up to five minutes in between. What carries our label but was not
            made by this controller is never touched. <a href="/docs/operations">What to do about either</a>
          </p>
          <Table name="Clean-up" head={['What', 'State', 'Since', 'Tries', 'Next try in', 'Why']}>
            {items.map((item, index) => (
              <tr key={index}>
                <th scope="row">{item.kind.charAt(0).toUpperCase() + item.kind.slice(1)}</th>
                <td>
                  <Mark tone={CLEANUP[item.state][0]}>{CLEANUP[item.state][1]}</Mark>
                </td>
                <td className="num">{brief(item.since)}</td>
                <td className="num">{item.attempts}</td>
                <td className="num">{item.nextAttemptAt === null ? '–' : <Countdown until={item.nextAttemptAt} />}</td>
                <td className="method">{reason(item.reason) || '–'}</td>
              </tr>
            ))}
          </Table>
        </>
      )}
    </section>
  );
}
