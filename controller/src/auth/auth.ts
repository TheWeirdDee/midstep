import { createHash } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Db } from '../db/open.ts';
import { AppError, audit, newId, randomToken, safeEqual, sha256, type Clock } from '../domain/core.ts';
import type { Grants } from './grants.ts';
import type { IdentityProvider } from './identity.ts';

const SESSION_MS = 8 * 3_600_000;
const ATTEMPT_MS = 5 * 60_000;

export interface User {
  readonly id: string;
  readonly login: string;
  readonly kind: 'github' | 'local-operator';
  readonly github_user_id: number | null;
  readonly role: Role;
}
/** An owner runs this installation. A guest may use it for their own repositories, and nothing else. */
export type Role = 'owner' | 'guest';
export interface Session {
  readonly user: User;
  readonly csrfToken: string;
  readonly expiresAt: number;
}

type Named = { readonly kind: User['kind']; readonly github_user_id: number | null };

/** What the configuration says about somebody now. Null: nothing here is for them, whatever it was before. */
export function roleOf(config: Pick<Config, 'github' | 'localLogin'>, { kind, github_user_id: id }: Named): Role | null {
  if (kind === 'local-operator') return config.localLogin ? 'owner' : null;
  if (id === null) return null;
  return config.github.ownerIds.includes(id) ? 'owner' : config.github.guestIds.includes(id) ? 'guest' : null;
}

/**
 * Who may use the private side. Owners and guests are named, by numeric GitHub id, in this installation's own
 * configuration. Being a collaborator on a repository gives nothing here. With no sign-in configured, nobody gets in.
 */
export class Auth {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #config: Config;
  readonly #identity: IdentityProvider | null;
  readonly #grants: Grants;

  constructor(deps: { db: Db; clock: Clock; config: Config; identity: IdentityProvider | null; grants: Grants }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#config = deps.config;
    this.#identity = deps.identity;
    this.#grants = deps.grants;
  }

  get #redirectUri(): string {
    return `${this.#config.publicOrigin}/auth/github/callback`;
  }

  begin(): { url: string; state: string } {
    if (this.#identity === null) throw new AppError(503, 'auth_not_configured', 'GitHub sign-in is not configured.');
    const state = randomToken();
    const verifier = randomToken(48);
    this.#db
      .prepare(`INSERT INTO login_attempts (state_hash, kind, code_verifier, expires_at) VALUES (?, 'oauth', ?, ?)`)
      .run(sha256(state), verifier, this.#clock.now() + ATTEMPT_MS);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { url: this.#identity.authorizeUrl({ state, challenge, redirectUri: this.#redirectUri }), state };
  }

  /** `browserState` is the cookie from the browser that began. Without it a stranger's link could sign somebody in. */
  async complete(input: { code: string; state: string; browserState: string | undefined }): Promise<string> {
    const invalid = new AppError(400, 'sign_in_expired', 'This sign-in expired or was started somewhere else. Try again.');
    if (this.#identity === null || input.browserState === undefined || !safeEqual(input.browserState, input.state)) throw invalid;
    const attempt = this.#useAttempt(input.state, 'oauth');
    if (attempt?.code_verifier == null) throw invalid;
    const who = await this.#identity.exchange({ code: input.code, verifier: attempt.code_verifier, redirectUri: this.#redirectUri });
    if (roleOf(this.#config, { kind: 'github', github_user_id: who.githubUserId }) === null) {
      audit(this.#db, this.#clock, {
        actor: `github:${who.githubUserId}`,
        action: 'sign_in',
        target: 'controller',
        outcome: 'denied',
        detail: 'not_approved',
      });
      throw new AppError(403, 'not_approved', 'This GitHub account has not been approved for this installation.');
    }
    const user = this.#db
      .prepare(
        `INSERT INTO users (id, kind, github_user_id, login, created_at) VALUES (?, 'github', ?, ?, ?)
         ON CONFLICT (github_user_id) DO UPDATE SET login = excluded.login RETURNING id`,
      )
      .get(newId('usr'), who.githubUserId, who.login, this.#clock.now()) as { id: string };
    this.#grants.remember(user.id, who.repositories);
    return this.#open(user.id);
  }

  /** For an installation on the owner's own machine. The link is made by a command there, works once, and only on loopback. */
  redeemLocal(token: string): string {
    if (!this.#config.localLogin || this.#useAttempt(token, 'local') === undefined) {
      throw new AppError(400, 'link_expired', 'This link has expired or was already used. Make a new one with `npm run owner-link`.');
    }
    const existing = this.#db.prepare(`SELECT id FROM users WHERE kind = 'local-operator'`).get() as { id: string } | undefined;
    const id = existing?.id ?? newId('usr');
    if (existing === undefined) {
      this.#db
        .prepare(`INSERT INTO users (id, kind, login, created_at) VALUES (?, 'local-operator', 'local operator', ?)`)
        .run(id, this.#clock.now());
    }
    return this.#open(id);
  }

  #useAttempt(state: string, kind: 'oauth' | 'local'): { code_verifier: string | null } | undefined {
    const now = this.#clock.now();
    return this.#db
      .prepare(
        `UPDATE login_attempts SET used_at = ? WHERE state_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ? RETURNING code_verifier`,
      )
      .get(now, sha256(state), kind, now) as { code_verifier: string | null } | undefined;
  }

  #open(userId: string): string {
    const token = randomToken();
    const now = this.#clock.now();
    this.#db
      .prepare('INSERT INTO web_sessions (token_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token), userId, randomToken(), now, now + SESSION_MS);
    audit(this.#db, this.#clock, { actor: userId, action: 'sign_in', target: 'controller', outcome: 'allowed' });
    return token;
  }

  /** Checked again on every request, so taking somebody off the list ends their sessions at once. */
  session(token: string | undefined): Session | null {
    if (token === undefined) return null;
    const row = this.#db
      .prepare(
        `SELECT s.csrf_token, s.expires_at, u.id, u.login, u.kind, u.github_user_id FROM web_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
      )
      .get(sha256(token), this.#clock.now()) as (Omit<User, 'role'> & { csrf_token: string; expires_at: number }) | undefined;
    if (row === undefined) return null;
    const role = roleOf(this.#config, row);
    if (role === null) return null;
    const { csrf_token, expires_at, ...user } = row;
    return { user: { ...user, role }, csrfToken: csrf_token, expiresAt: expires_at };
  }

  end(token: string): void {
    this.#db
      .prepare('UPDATE web_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
      .run(this.#clock.now(), sha256(token));
  }

  /** A repository somebody is not a member of looks the same as one that does not exist. */
  mayUseRepo(user: User, repoId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM repo_members WHERE repo_id = ? AND user_id = ?').get(repoId, user.id) !== undefined;
  }
}

export function makeLocalLink(db: Db, clock: Clock, config: Config): string {
  if (!config.localLogin) throw new Error('MIDSTEP_LOCAL_LOGIN is not on');
  const token = randomToken();
  db.prepare(`INSERT INTO login_attempts (state_hash, kind, expires_at) VALUES (?, 'local', ?)`).run(
    sha256(token),
    clock.now() + ATTEMPT_MS,
  );
  return `${config.publicOrigin}/auth/local?token=${token}`;
}
