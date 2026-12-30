import { z } from 'zod';
import { AppError } from '../domain/core.ts';
import { MAX_GRANTS, MAX_PAGES, repositoryPage, toGrant, type Grant } from '../github/client.ts';

export interface Identity {
  readonly githubUserId: number;
  readonly login: string;
  /** The repositories that this person administers and that have the App. Null when GitHub did not say. */
  readonly repositories: readonly Grant[] | null;
}

/** Turns a sign-in code into who signed in. */
export interface IdentityProvider {
  authorizeUrl(input: { state: string; challenge: string; redirectUri: string }): string;
  exchange(input: { code: string; verifier: string; redirectUri: string }): Promise<Identity>;
}

const refused = () => new AppError(502, 'github_sign_in_failed', 'GitHub did not confirm this sign-in. Try again.', true);

export class GitHubIdentity implements IdentityProvider {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #web: string;
  readonly #api: string;

  constructor(options: { clientId: string; clientSecret: string; webUrl?: string; apiUrl?: string }) {
    this.#clientId = options.clientId;
    this.#clientSecret = options.clientSecret;
    this.#web = options.webUrl ?? 'https://github.com';
    this.#api = options.apiUrl ?? 'https://api.github.com';
  }

  /** No scope is asked for: the answer to "who is this" needs none. */
  authorizeUrl(input: { state: string; challenge: string; redirectUri: string }): string {
    const url = new URL('/login/oauth/authorize', this.#web);
    url.search = new URLSearchParams({
      client_id: this.#clientId,
      redirect_uri: input.redirectUri,
      state: input.state,
      code_challenge: input.challenge,
      code_challenge_method: 'S256',
      allow_signup: 'false',
    }).toString();
    return url.href;
  }

  /** The user's token lives in this function only. It reads who they are and which repositories are theirs, and is never stored. */
  async exchange(input: { code: string; verifier: string; redirectUri: string }): Promise<Identity> {
    const token = z.object({ access_token: z.string().min(1) }).safeParse(
      await this.#json(`${this.#web}/login/oauth/access_token`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: this.#clientId,
          client_secret: this.#clientSecret,
          code: input.code,
          code_verifier: input.verifier,
          redirect_uri: input.redirectUri,
        }),
      }),
    );
    if (!token.success) throw refused();
    const read = (path: string) =>
      this.#json(`${this.#api}${path}`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token.data.access_token}`, 'user-agent': 'midstep' },
      });
    const user = z.object({ id: z.number().int().positive(), login: z.string().max(100) }).safeParse(await read('/user'));
    if (!user.success) throw refused();
    return { githubUserId: user.data.id, login: user.data.login, repositories: await this.#repositories(read) };
  }

  /** Being able to see a repository is not enough: the App can register runners there, which only its administrators may. */
  async #repositories(read: (path: string) => Promise<unknown>): Promise<Grant[] | null> {
    const installations = z
      .object({ installations: z.array(z.object({ id: z.number(), suspended_at: z.string().nullable().optional() })) })
      .safeParse(await read('/user/installations?per_page=100'));
    if (!installations.success) return null;
    const grants: Grant[] = [];
    for (const { id, suspended_at } of installations.data.installations) {
      if (suspended_at != null) continue;
      for (let page = 1; grants.length < MAX_GRANTS && page <= MAX_PAGES; page += 1) {
        const answer = repositoryPage.safeParse(await read(`/user/installations/${id}/repositories?per_page=100&page=${page}`));
        if (!answer.success) return null;
        const { repositories } = answer.data;
        grants.push(...repositories.filter((repo) => repo.permissions?.admin === true).map((repo) => toGrant(id, repo)));
        if (repositories.length < 100) break;
      }
    }
    return grants;
  }

  async #json(url: string, init: RequestInit): Promise<unknown> {
    try {
      const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
}
