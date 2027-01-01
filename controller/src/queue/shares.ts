import { roleOf } from '../auth/auth.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/open.ts';

/**
 * How several repositories get along on one cluster. They take turns, whoever asked for more at once. Guests have less
 * to use than owners, and nothing that a guest does removes what belongs to somebody else. On an installation with one
 * repository none of this changes anything.
 */
export class Shares {
  readonly #db: Db;
  readonly #config: Config;

  constructor(db: Db, config: Config) {
    this.#db = db;
    this.#config = config;
  }

  /**
   * The order in which waiting work is started. Each repository's first piece comes before anybody's second, and what a
   * repository has at work counts as well. Between two that are level, the one that was served longer ago is next.
   * Within one repository the order stays as it is: oldest first.
   */
  inTurn<T extends { readonly repo_id: string }>(waiting: readonly T[]): T[] {
    if (new Set(waiting.map((each) => each.repo_id)).size < 2) return [...waiting];
    const served = this.#served();
    const taken = new Map([...served].map(([repo, { now }]) => [repo, now]));
    return waiting
      .map((each) => {
        const turn = taken.get(each.repo_id) ?? 0;
        taken.set(each.repo_id, turn + 1);
        return { each, turn, last: served.get(each.repo_id)?.last ?? 0 };
      })
      .toSorted((a, b) => a.turn - b.turn || a.last - b.last)
      .map(({ each }) => each);
  }

  /** How many machines each repository has now, or is about to have, and when it was last given one. */
  #served(): Map<string, { now: number; last: number }> {
    const rows = this.#db
      .prepare(
        `SELECT repo_id, SUM(released_at IS NULL) AS now, MAX(created_at) AS last FROM (
           SELECT j.repo_id, r.released_at, r.created_at FROM reservations r JOIN jobs j ON j.slot = r.holder
           UNION ALL
           SELECT j.repo_id, r.released_at, r.created_at FROM reservations r JOIN replay_attempts a ON a.id = r.holder
             JOIN replay_batches b ON b.id = a.batch_id JOIN jobs j ON j.id = b.job_id
           UNION ALL
           SELECT j.repo_id, r.released_at, r.created_at FROM reservations r JOIN inspection_sessions s ON s.id = r.holder
             JOIN jobs j ON j.id = s.job_id
           UNION ALL
           SELECT j.repo_id, r.released_at, r.created_at FROM reservations r JOIN onset_runs o ON o.id = r.holder
             JOIN onset_searches s ON s.id = o.search_id JOIN jobs j ON j.id = s.job_id
         ) GROUP BY repo_id`,
      )
      .all() as { repo_id: string; now: number; last: number }[];
    return new Map(rows.map(({ repo_id, now, last }) => [repo_id, { now, last }]));
  }

  /** Whether only guests have connected it. One that nobody has connected is the driver's, which an owner runs. */
  ofGuests(repoId: string): boolean {
    const members = this.#db
      .prepare('SELECT u.kind, u.github_user_id FROM repo_members m JOIN users u ON u.id = m.user_id WHERE m.repo_id = ?')
      .all(repoId) as { kind: 'github' | 'local-operator'; github_user_id: number | null }[];
    return members.length > 0 && members.every((member) => member.kind === 'github' && roleOf(this.#config, member) !== 'owner');
  }

  /** A guest's repository may fill half of the places for points. Two are the least that a failed step needs. */
  get pointsOfGuest(): number {
    return Math.max(2, Math.floor(this.#config.limits.points / 2));
  }
}
