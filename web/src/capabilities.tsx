import type { CapabilityStatus } from '@midstep/contract';
import { useStatus } from './session.tsx';
import { Loading, Mark, Problem, Table, Time } from './ui.tsx';

const EVIDENCE: Record<CapabilityStatus, string> = {
  not_tested: 'Not tested',
  documented: 'Documented by virtax or GitHub, not tried here',
  compile_verified: 'Compiles against the real SDK, not run',
  contract_tested: 'Tested against a stand-in, not a cluster',
  live_verified: 'Shown on a real cluster',
  failed: 'Failed on a real cluster',
  unavailable: 'Not available',
};

/** What this installation knows about each thing it needs from the cluster, and since when. */
export function Capabilities() {
  const { data, error, loading, reload } = useStatus();
  if (data === null) {
    if (error !== null) return <Problem error={error} retry={reload} />;
    return loading ? <Loading what="the list" /> : null;
  }
  return (
    <Table name="Evidence for each capability" head={['Capability', 'Evidence', 'Detail', 'Checked']}>
      {data.capabilities.map((c) => (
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
  );
}
