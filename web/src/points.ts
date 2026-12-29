import type { PointView } from '@midstep/contract';

type Known = Pick<PointView, 'state' | 'reason' | 'expiresAt' | 'usable' | 'unusableReason'>;

/** The server says what can be used at the moment it is asked. A page may stay open for much longer than that. */
const ranOut = ({ expiresAt }: Known, now: number): boolean => expiresAt !== null && Date.parse(expiresAt) <= now;

export const usable = (point: Known | undefined, now: number): boolean => point?.usable === true && !ranOut(point, now);

/** Why no copy can start from this point now, or null when one can. */
export function closed(point: Known | undefined, now: number, missing: string): string | null {
  if (point === undefined) return missing;
  if (point.unusableReason !== null) return point.unusableReason;
  return ranOut(point, now) ? 'The retention period ended.' : null;
}

/** What became of a point, in the fewest words that still tell one end from another. */
export type Standing = 'ready' | 'capturing' | 'failed' | 'expired' | 'removed' | 'none';
export function standing(point: Known | undefined, now: number): Standing {
  if (point === undefined) return 'none';
  switch (point.state) {
    case 'requested':
    case 'capturing':
      return 'capturing';
    case 'failed':
      return 'failed';
    case 'ready':
      return ranOut(point, now) ? 'expired' : 'ready';
    default:
      return point.reason === 'expired' ? 'expired' : 'removed';
  }
}

/** When something that can be used now stops being so. Null when nothing will. */
export function nextEnd(times: readonly (string | null | undefined)[], now: number): number | null {
  const ahead = times.flatMap((time) => (time == null ? [] : [Date.parse(time)])).filter((at) => at > now);
  return ahead.length === 0 ? null : Math.min(...ahead);
}

/** Answers that mean the page showed something that is not so any more. */
export const isStale = (status: number): boolean => [404, 409, 410].includes(status);
