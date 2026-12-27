import type { CaptureMode, JobState, StepState } from '@midstep/contract';
import type { PointRow } from '../domain/rows.ts';

export interface PolicyPoint extends Pick<PointRow, 'id' | 'role' | 'state' | 'barrier_confirmed' | 'expires_at' | 'requested_at'> {
  readonly ordinal: number;
  readonly stepState: StepState;
  readonly barrierSettled: boolean;
  readonly leased: boolean;
}

export type EvictionReason =
  'rolled_forward' | 'job_did_not_fail' | 'step_did_not_fail' | 'expired' | 'barrier_not_confirmed' | 'made_room' | 'vanished';

const FINISHED_WITHOUT_FAILURE: readonly JobState[] = ['passed', 'canceled', 'expired'];
const KEPT: readonly StepState[] = ['blocked', 'running', 'failed'];

/**
 * Which ready points a job no longer needs, and why. Pure, so that the rules can be read and tested on their own.
 * A leased point is never on the list: somebody is starting a machine from it.
 */
export function evictions(
  job: { state: JobState; mode: CaptureMode },
  points: readonly PolicyPoint[],
  now: number,
): { id: string; reason: EvictionReason }[] {
  const latestPre = Math.max(0, ...points.filter((p) => p.role === 'pre').map((p) => p.ordinal));
  const reasonFor = (point: PolicyPoint): EvictionReason | null => {
    if (point.barrierSettled && point.barrier_confirmed === 0) return 'barrier_not_confirmed';
    if (point.expires_at !== null && point.expires_at <= now) return 'expired';
    if (FINISHED_WITHOUT_FAILURE.includes(job.state)) return 'job_did_not_fail';
    // We lost sight of the job, but not of a step that had failed before. That is still worth a look.
    if (job.state === 'infra_error') return point.stepState === 'failed' ? null : 'job_did_not_fail';
    if (job.mode === 'full-history') return null;
    if (point.stepState === 'failed') return null;
    if (job.state === 'failed') return 'step_did_not_fail';
    return point.role === 'pre' && point.ordinal < latestPre ? 'rolled_forward' : null;
  };
  return points.flatMap((point) => {
    if (point.state !== 'ready' || point.leased) return [];
    const reason = reasonFor(point);
    return reason === null ? [] : [{ id: point.id, reason }];
  });
}

/**
 * The point to give up when the cluster is full: the oldest before-point of a step that passed. A failed step's pair
 * is what the product is for, so it is never offered here. Nor is the point of a step that still runs: it may fail.
 */
export function roomMaker(points: readonly PolicyPoint[]): string | null {
  const candidates = points
    .filter((p) => p.state === 'ready' && p.role === 'pre' && !KEPT.includes(p.stepState) && !p.leased && p.barrierSettled)
    .sort((a, b) => a.requested_at - b.requested_at);
  return candidates[0]?.id ?? null;
}
