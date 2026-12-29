import type { LimitsView } from '@midstep/contract';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

const gib = (mib: number) => (mib / 1024).toLocaleString('en-GB', { maximumFractionDigits: 1 });

function Meter({ name, used, cap, words }: { name: string; used: number; cap: number; words: ReactNode }) {
  const share = cap === 0 ? 0 : Math.min(1, used / cap);
  return (
    <div>
      <dt>{name}</dt>
      <dd>
        {words}
        <span className={share >= 1 ? 'meter full' : 'meter'} aria-hidden="true">
          <i style={{ width: `${share * 100}%` }} />
        </span>
      </dd>
    </div>
  );
}

/** What is in use now, out of what this controller may use. The caps are set on the server and not here. */
export function Meters({ limits, all = false }: { limits: LimitsView; all?: boolean }) {
  const of = (used: ReactNode, cap: ReactNode, unit = '') => (
    <span className="amount">
      {used}
      <span className="muted">
        {' '}
        of {cap}
        {unit}
      </span>
    </span>
  );
  return (
    <dl className="meters" aria-label="In use now">
      <Meter name="Machines" {...limits.machines} words={of(limits.machines.used, limits.machines.cap)} />
      <Meter name="Points" {...limits.points} words={of(limits.points.used, limits.points.cap)} />
      <Meter name="Memory" {...limits.memoryMiB} words={of(gib(limits.memoryMiB.used), gib(limits.memoryMiB.cap), ' GiB')} />
      {all && <Meter name="CPUs" {...limits.cpus} words={of(limits.cpus.used, limits.cpus.cap)} />}
      <div className="count">
        <dt>Waiting for room</dt>
        <dd>
          <span className="amount">{limits.queued}</span>
        </dd>
      </div>
    </dl>
  );
}

/** Things that should be gone. Worth a line everywhere, because each may hold a place that a job is waiting for. */
export function CleanupNotice({ cleanup }: { cleanup: { stuck: number; foreign: number } }) {
  const { stuck, foreign } = cleanup;
  if (stuck + foreign === 0) return null;
  const words = [
    ...(stuck > 0 ? [`${stuck} ${stuck === 1 ? 'thing' : 'things'} on the cluster could not be deleted so far`] : []),
    ...(foreign > 0
      ? [`${foreign} ${foreign === 1 ? 'thing carries' : 'things carry'} our label but ${foreign === 1 ? 'was' : 'were'} not made here`]
      : []),
  ].join(', and ');
  return (
    <p className="notice bad">
      {words}. <Link to="/app/cluster">See what</Link>
    </p>
  );
}
