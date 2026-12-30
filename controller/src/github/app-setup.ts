import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';

/** The two files that get the App's settings and its key. Git ignores both names, so the choice is not left to the caller. */
export const ENV_FILE = '.env';
export const KEY_FILE = 'github-app.pem';

/**
 * Makes the owner's GitHub App from a manifest. GitHub asks the owner first, and gives the App's secrets to this program
 * once. They go straight into files, so nobody has to copy them and nothing prints them.
 */
export interface AppSetup {
  /** The controller's public address. GitHub sends its webhooks there. */
  readonly origin: string;
  readonly name: string;
  /** The folder that the controller is started in. */
  readonly folder: string;
  readonly github?: { readonly web: string; readonly api: string };
}

export interface MadeApp {
  readonly slug: string;
  readonly installUrl: string;
}

const word = z.string().regex(/^[\w.-]+$/);
/** What GitHub answers. The values go into a file of settings, so none of them may hold a line break. */
const conversion = z.object({
  id: z.int().positive(),
  slug: word,
  owner: z.object({ id: z.int().positive() }),
  client_id: word,
  client_secret: word,
  webhook_secret: word.min(32),
  pem: z.string().regex(/^-----BEGIN (RSA )?PRIVATE KEY-----\n[\w+/=\n]+-----END (RSA )?PRIVATE KEY-----\n?$/),
});

export const PERMISSIONS = { actions: 'read', administration: 'write', checks: 'write', contents: 'read', metadata: 'read' } as const;

export const manifest = (origin: string, name: string, redirectUrl: string) => ({
  name,
  url: origin,
  description: 'Opens the machine of a failed CI step, and runs the step again.',
  public: false,
  redirect_url: redirectUrl,
  callback_urls: [`${origin}/auth/github/callback`],
  // Where GitHub sends somebody who has installed the App: to the list of repositories, which is read again on the way.
  setup_url: `${origin}/auth/github/start?to=connect`,
  setup_on_update: true,
  hook_attributes: { url: `${origin}/webhooks/github`, active: true },
  default_permissions: PERMISSIONS,
  default_events: ['workflow_job', 'check_run'],
});

/** Sets each value in the text of an .env file. A value that somebody has set already is never replaced. */
export function fillEnv(text: string, values: Readonly<Record<string, string>>): string {
  const lines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
  for (const [name, value] of Object.entries(values)) {
    const at = lines.findIndex((line) => line.startsWith(`${name}=`));
    if (at === -1) lines.push(`${name}=${value}`);
    else if (lines[at] === `${name}=`) lines[at] = `${name}=${value}`;
    else throw new Error(`${name} is set already. Nothing was changed.`);
  }
  return `${lines.join('\n')}\n`;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title} · Midstep</title>` +
  `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem}</style>` +
  `<h1>${title}</h1>${body}</html>`;

export async function startAppSetup(setup: AppSetup): Promise<{ url: string; done: Promise<MadeApp>; close: () => void }> {
  const { origin, name, folder, github = { web: 'https://github.com', api: 'https://api.github.com' } } = setup;
  const envFile = join(folder, ENV_FILE);
  const keyFile = join(folder, KEY_FILE);
  const read = () => (existsSync(envFile) ? readFileSync(envFile, 'utf8') : '');
  const settings = (values: Partial<Record<'id' | 'webhook' | 'client' | 'secret' | 'owner', string>> = {}) => ({
    GITHUB_APP_ID: values.id ?? '',
    GITHUB_APP_PRIVATE_KEY_FILE: values.id === undefined ? '' : KEY_FILE,
    GITHUB_WEBHOOK_SECRET: values.webhook ?? '',
    GITHUB_OAUTH_CLIENT_ID: values.client ?? '',
    GITHUB_OAUTH_CLIENT_SECRET: values.secret ?? '',
    MIDSTEP_OWNER_GITHUB_IDS: values.owner ?? '',
  });
  // Both are found out before GitHub is asked for anything: its answer comes only once.
  fillEnv(read(), settings());
  if (existsSync(keyFile)) throw new Error(`${KEY_FILE} exists already. Nothing was changed.`);

  const state = randomBytes(32).toString('base64url');
  const made = Promise.withResolvers<MadeApp>();
  let used = false;

  const create = async (code: string): Promise<MadeApp> => {
    const response = await fetch(`${github.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'midstep' },
    });
    if (!response.ok) throw new Error(`GitHub answered with ${response.status}.`);
    const app = conversion.safeParse(await response.json());
    if (!app.success) throw new Error('GitHub’s answer was not the one that its documentation describes.');
    const { id, slug, owner, pem, client_id, client_secret, webhook_secret } = app.data;
    writeFileSync(keyFile, pem, { mode: 0o600, flag: 'wx' });
    try {
      const values = settings({
        id: String(id),
        webhook: webhook_secret,
        client: client_id,
        secret: client_secret,
        owner: String(owner.id),
      });
      writeFileSync(envFile, fillEnv(read(), values), { mode: 0o600 });
    } catch (error) {
      rmSync(keyFile, { force: true });
      throw error;
    }
    return { slug, installUrl: `${github.web}/apps/${slug}/installations/new` };
  };

  const server = createServer((request, response) => {
    const here = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const answer = (status: number, title: string, body: string) => {
      response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        connection: 'close',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${github.web}; frame-ancestors 'none'; base-uri 'none'`,
      });
      response.end(page(title, body));
    };
    const url = new URL(request.url ?? '/', `http://${here}`);
    // Another site may lead a browser here under a name of its own. It must not see the state.
    if (request.headers.host !== here || request.method !== 'GET') {
      answer(403, 'Not allowed', '');
    } else if (url.pathname === '/') {
      const wanted = escape(JSON.stringify(manifest(origin, name, `http://${here}/made`)));
      answer(
        200,
        'Make the GitHub App',
        `<p>GitHub shows you what the App may do, and makes it when you agree. It belongs to your account, and nobody else can install it.</p>` +
          `<p>Its webhooks go to <strong>${escape(origin)}</strong>. Its keys go into <code>${escape(envFile)}</code> and <code>${escape(keyFile)}</code> on this computer.</p>` +
          `<p>Sign in to <a href="${github.web}" target="_blank" rel="noreferrer">GitHub</a> first, in this browser.</p>` +
          `<form method="post" action="${github.web}/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${wanted}">` +
          `<button>Continue to GitHub</button></form>`,
      );
    } else if (url.pathname === '/made' && url.searchParams.get('state') === state && url.searchParams.has('code') && !used) {
      used = true;
      create(url.searchParams.get('code') ?? '').then(
        (app) => {
          answer(
            200,
            'The App is made',
            `<p>Its keys are stored. Now <a href="${app.installUrl}">install it</a> on the one repository you want to use.</p>`,
          );
          made.resolve(app);
        },
        (error: unknown) => {
          answer(502, 'The App’s keys were not stored', '<p>The terminal says why. Delete the App on GitHub and start again.</p>');
          made.reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    } else {
      answer(404, 'Not found', '');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, done: made.promise, close: () => server.close() };
}
