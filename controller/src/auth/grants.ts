import type { Clock } from '../domain/core.ts';
import type { GitHubApi, Grant } from '../github/client.ts';
import type { User } from './auth.ts';

/** How long the App's own list is good for. It is read again for each page otherwise. */
const FRESH_MS = 20_000;

export interface Granted {
  readonly repositories: readonly Grant[];
  readonly at: number;
}

/**
 * Which repositories each person could connect. GitHub says so when they sign in, and the answer is kept in memory only:
 * it holds the names of private repositories, and after a restart it can be read again.
 */
export class Grants {
  readonly #github: GitHubApi | null;
  readonly #clock: Clock;
  readonly #known = new Map<string, Granted>();

  constructor(github: GitHubApi | null, clock: Clock) {
    this.#github = github;
    this.#clock = clock;
  }

  /** Null means that GitHub did not say. What it said before still stands then. */
  remember(userId: string, repositories: readonly Grant[] | null): void {
    if (repositories !== null) this.#known.set(userId, { repositories, at: this.#clock.now() });
  }

  /**
   * The operator of a local installation has no account here to ask GitHub with, but holds the key of the App. So they
   * see what the App sees.
   */
  async of(user: User): Promise<Granted | null> {
    const known = this.#known.get(user.id) ?? null;
    if (user.kind !== 'local-operator' || this.#github === null) return known;
    if (known !== null && this.#clock.now() - known.at < FRESH_MS) return known;
    this.remember(user.id, await this.#github.installed());
    return this.#known.get(user.id) ?? null;
  }
}
