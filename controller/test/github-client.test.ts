import { createVerify, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { systemClock } from '../src/domain/core.ts';
import { GitHubClient } from '../src/github/client.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});

let server: Server;
let client: GitHubClient;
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
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
