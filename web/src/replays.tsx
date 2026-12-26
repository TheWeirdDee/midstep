import type { BatchCounts } from '@midstep/contract';
import { summarize, together } from '@midstep/contract/outcome';
import type { ReactNode } from 'react';

export interface BatchLine {
  readonly key: string;
  /** Batches with the same one were the same experiment, repeated. */
  readonly group: string;
  readonly title: ReactNode;
  readonly counts: BatchCounts;
  /** What tells this batch from the others in its group. */
  readonly line?: ReactNode;
}

/** Replays put together by what was run: the step as it was, or with one certain change. */
export function ReplayGroups({ batches }: { batches: readonly BatchLine[] }) {
  const groups = Map.groupBy(batches, (batch) => batch.group);
  return (
    <ul className="list">
      {[...groups].map(([group, members]) => (
        <li key={group}>
          <strong>{members[0]!.title}</strong>{' '}
          <span>
            {summarize(together(members.map((batch) => batch.counts)))}
            {members.length > 1 && <span className="muted"> Asked for in {members.length} batches.</span>}
          </span>
          {members.some((batch) => batch.line !== undefined) && (
            <ul>
              {members.map((batch) => (
                <li key={batch.key}>{batch.line}</li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}
