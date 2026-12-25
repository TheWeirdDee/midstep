import { z } from 'zod';
import { AppError } from '../domain/core.ts';

export interface Identity {
  readonly githubUserId: number;
  readonly login: string;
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

  /** The user's token lives in this function only. It is used once to read the numeric id and is never stored. */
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
    const user = z.object({ id: z.number().int().positive(), login: z.string().max(100) }).safeParse(
      await this.#json(`${this.#api}/user`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token.data.access_token}`, 'user-agent': 'midstep' },
      }),
    );
    if (!user.success) throw refused();
    return { githubUserId: user.data.id, login: user.data.login };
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
