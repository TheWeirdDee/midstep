import type { AttemptState } from '@midstep/contract';
import type { Db } from '../db/open.ts';
import type { OnsetCaptureRow, OnsetRow, OnsetRunRow } from '../domain/rows.ts';
import type { Moment, Progress, Tally } from './search.ts';

/** A look into a copy that does not work is tried once more. What differs is an extra, and the answer does not wait for it. */
const LOOK_TRIES = 2;
/** Why a capture is gone that could have been used: it made room for later ones while the run went on. */
export const THINNED = 'thinned';

/** What has been seen of a search so far, from the database alone. It decides everything that comes after. */
export function progressOf(db: Db, search: OnsetRow): Progress {
  const runs = db.prepare('SELECT * FROM onset_runs WHERE search_id = ? ORDER BY ordinal').all(search.id) as OnsetRunRow[];
  const recording = runs.find(({ id }) => id === search.recording_id);
  const captures = db
    .prepare(
      `SELECT * FROM onset_captures WHERE run_id = ? AND ready_ms IS NOT NULL AND until_ms IS NOT NULL AND reason IS NOT '${THINNED}'
       ORDER BY ordinal`,
    )
    .all(search.recording_id) as OnsetCaptureRow[];
  return {
    copies: search.copies,
    copiesMax: search.copies_max,
    maxRecordings: search.max_recordings,
    recordings: tally(runs.filter(({ kind }) => kind === 'recording')),
    endMs: recording?.run_ms ?? null,
    control: tally(runs.filter(({ kind }) => kind === 'plain')),
    moments: captures.map((capture): Moment => {
      const own = runs.filter(({ capture_id }) => capture_id === capture.id);
      const looks = own.filter(({ kind }) => kind === 'look');
      return {
        id: capture.id,
        ordinal: capture.ordinal,
        atMs: capture.at_ms,
        untilMs: capture.until_ms!,
        tally: tally(own.filter(({ kind }) => kind === 'copy')),
        looked: looks.some(({ state }) => state !== 'infra_failed') || looks.length >= LOOK_TRIES,
      };
    }),
  };
}

/** Counts runs of one kind. A time limit that was reached is a failure of the step, and a lost machine is none. */
export function tally(runs: readonly Pick<OnsetRunRow, 'state'>[]): Tally {
  const count = (...states: AttemptState[]) => runs.filter(({ state }) => states.includes(state)).length;
  return {
    passed: count('passed'),
    failed: count('command_failed', 'timed_out'),
    infra: count('infra_failed', 'canceled'),
    open: count('queued', 'launching', 'running'),
  };
}
