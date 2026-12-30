import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { systemClock } from '../src/domain/core.ts';
import { GitHubIdentity } from '../src/auth/identity.ts';
import { GitHubClient } from '../src/github/client.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

let server: Server;
let client: GitHubClient;
let baseUrl: string;
let seen: { call: string; authorization: string; body: unknown }[];
let answers: Record<string, [status: number, body: unknown]>;

beforeEach(async () => {
  seen = [];
  answers = {};
  server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      const call = `${request.method} ${request.url}`;
      seen.push({ call, authorization: request.headers.authorization ?? '', body: text === '' ? null : JSON.parse(text) });
      const [status, body] = answers[call] ?? [404, {}];
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new GitHubClient({ appId: '7', privateKey, clock: systemClock, baseUrl });
});
afterEach(() => server.close());

test('an installation is found by the name of the repository, with a token for nothing else', async () => {
  answers = {
    'GET /repos/Owner/repo/installation': [200, { id: 77 }],
    'POST /app/installations/77/access_tokens': [
      201,
      { token: 't', expires_at: 'later', repositories: [{ id: 5, full_name: 'owner/repo' }] },
    ],
  };
  expect(await client.find('Owner/repo')).toEqual({ fullName: 'owner/repo', githubRepoId: 5, installationId: 77 });
  expect(seen[1]?.body).toEqual({ repositories: ['repo'], permissions: { metadata: 'read' } });

  const [header = '', claims = '', signature = ''] = (seen[0]?.authorization ?? '').replace('Bearer ', '').split('.');
  expect(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url')).toBe(true);
  const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, number>;
  expect(iss).toBe('7');
  // GitHub refuses more than ten minutes.
  expect((exp ?? 0) - (iat ?? 0)).toBeLessThanOrEqual(600);
});

test('whether a runner is still registered is asked with a token that can only read', async () => {
  answers = {
    'POST /app/installations/77/access_tokens': [201, { token: 't', expires_at: '2099-01-01T00:00:00Z' }],
    'GET /repos/owner/repo/actions/runners/9': [200, { id: 9 }],
    'GET /repos/owner/repo/actions/runners/11': [500, {}],
  };
  const repo = { fullName: 'owner/repo', githubRepoId: 5, installationId: 77 };
  expect(await client.knowsRunner(repo, 9)).toBe(true);
  expect(await client.knowsRunner(repo, 10)).toBe(false);
  // Any other answer says nothing about the runner.
  await expect(client.knowsRunner(repo, 11)).rejects.toMatchObject({ status: 500 });
  expect(seen[0]?.body).toEqual({ repository_ids: [5], permissions: { administration: 'read' } });
});

test('a repository without the App is not found', async () => {
  await expect(client.find('owner/other')).rejects.toMatchObject({ status: 404 });
});

const token = [201, { token: 't', expires_at: '2099-01-01T00:00:00Z' }] as [number, unknown];
const listed = (id: number, admin?: boolean) => ({
  id,
  full_name: `owner/r${id}`,
  default_branch: 'main',
  private: id % 2 === 0,
  ...(admin === undefined ? {} : { permissions: { admin, pull: true } }),
});

test('a sign-in reads who it is and what they administer, with their own token, and gives back no token', async () => {
  const identity = new GitHubIdentity({ clientId: 'c', clientSecret: 's', webUrl: baseUrl, apiUrl: baseUrl });
  const exchange = () => identity.exchange({ code: 'x', verifier: 'v', redirectUri: 'http://here' });
  answers = {
    'POST /login/oauth/access_token': [200, { access_token: 'theirs' }],
    'GET /user': [200, { id: 5, login: 'dev' }],
    'GET /user/installations?per_page=100': [200, { installations: [{ id: 7 }, { id: 8, suspended_at: '2026-01-01T00:00:00Z' }] }],
    'GET /user/installations/7/repositories?per_page=100&page=1': [200, { repositories: [listed(1, true), listed(2, false), listed(3)] }],
  };
  const who = await exchange();
  expect(who).toEqual({
    githubUserId: 5,
    login: 'dev',
    // Somebody who can only read or push may not register runners on GitHub, so not here either.
    repositories: [{ githubRepoId: 1, installationId: 7, fullName: 'owner/r1', defaultBranch: 'main', private: false }],
  });
  expect(seen.slice(1).map((request) => request.authorization)).toEqual(['Bearer theirs', 'Bearer theirs', 'Bearer theirs']);
  expect(JSON.stringify(who)).not.toContain('theirs');
  // Without the list they are still who they are.
  answers['GET /user/installations?per_page=100'] = [500, {}];
  expect(await exchange()).toMatchObject({ githubUserId: 5, repositories: null });
});

test('the App lists what it is installed on, page after page, and leaves out what is suspended', async () => {
  const page = (from: number, count: number) => ({ repositories: Array.from({ length: count }, (_, i) => listed(from + i)) });
  answers = {
    'GET /app/installations?per_page=100': [200, [{ id: 77 }, { id: 78, suspended_at: '2026-01-01T00:00:00Z' }]],
    'POST /app/installations/77/access_tokens': token,
    'GET /installation/repositories?per_page=100&page=1': [200, page(1, 100)],
    'GET /installation/repositories?per_page=100&page=2': [200, page(101, 1)],
  };
  const all = await client.installed();
  expect(all).toHaveLength(101);
  expect(all[100]).toEqual({ githubRepoId: 101, installationId: 77, fullName: 'owner/r101', defaultBranch: 'main', private: false });
  expect(seen[1]?.body).toEqual({ permissions: { metadata: 'read' } });
});

test('files, folders and commits are read with a token that can only read them', async () => {
  const repo = { fullName: 'owner/repo', githubRepoId: 5, installationId: 77 };
  answers = {
    'POST /app/installations/77/access_tokens': token,
    'GET /repos/owner/repo/contents/.github/workflows?ref=release%2F1': [
      200,
      [
        { name: 'ci.yml', type: 'file' },
        { name: 'old', type: 'dir' },
      ],
    ],
    'GET /repos/owner/repo/contents/.github/workflows/ci.yml?ref=main': [200, { on: 'push' }],
    'GET /repos/owner/repo/commits?sha=main&per_page=3': [
      200,
      [{ sha: 'a'.repeat(40), commit: { message: 'first line\n\nmore', author: { name: 'dev', date: '2026-12-30T00:00:00Z' } } }],
    ],
  };
  expect(await client.folder(repo, '.github/workflows', 'release/1')).toEqual(['ci.yml']);
  expect(await client.folder(repo, '.github/workflows', 'main')).toBeNull();
  expect(await client.file(repo, '.github/workflows/ci.yml', 'main')).toBe('{"on":"push"}');
  expect(await client.file(repo, 'none.yml', 'main')).toBeNull();
  expect(await client.commits(repo, 'main', 3)).toEqual([
    { sha: 'a'.repeat(40), message: 'first line', author: 'dev', at: '2026-12-30T00:00:00Z' },
  ]);
  expect(seen.filter(({ call }) => call.startsWith('POST')).map(({ body }) => body)).toEqual([
    { repository_ids: [5], permissions: { contents: 'read' } },
  ]);
});

test('the App says where it can be installed, and how it stands on a repository', async () => {
  answers = {
    'GET /app': [200, { name: 'Mine', slug: 'mine' }],
    'GET /repos/owner/repo/installation': [200, { id: 7, permissions: { checks: 'write' }, events: ['check_run'], suspended_at: null }],
  };
  expect(await client.app()).toEqual({ name: 'Mine', installUrl: 'https://github.com/apps/mine/installations/new' });
  expect(await client.installation('owner/repo')).toEqual({
    id: 7,
    permissions: { checks: 'write' },
    events: ['check_run'],
    suspended: false,
  });
  expect(await client.installation('owner/none')).toBeNull();
});
