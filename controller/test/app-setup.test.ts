import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { fillEnv, startAppSetup } from '../src/github/app-setup.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
});
const APP = {
  id: 321,
  slug: 'midstep-test',
  owner: { id: 4242, login: 'owner' },
  client_id: 'Iv23.test',
  client_secret: 'c'.repeat(40),
  webhook_secret: 'd'.repeat(40),
  pem: privateKey,
};

let dir: string;
let github: Server;
let asked: string[];
let answer: { status: number; body: unknown };
const closers: (() => void)[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'midstep-app-'));
  asked = [];
  answer = { status: 201, body: APP };
  github = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((done) => github.listen(0, '127.0.0.1', done));
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  github.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = async () => {
  const setup = await startAppSetup({
    origin: 'https://ci.example.test',
    name: 'Midstep "test"',
    folder: dir,
    github: { web: 'https://github.com', api: `http://127.0.0.1:${(github.address() as AddressInfo).port}` },
  });
  closers.push(setup.close);
  // A test that expects a failure looks at it later.
  setup.done.catch(() => undefined);
  const html = await (await fetch(setup.url)).text();
  const state = /state=([\w-]+)"/.exec(html)?.[1] ?? '';
  return { ...setup, html, state };
};
const env = () => readFileSync(join(dir, '.env'), 'utf8');

test('the App asks GitHub for what the documents say, and for nothing else', async () => {
  const { html, url } = await start();
  const value = /name="manifest" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const sent = JSON.parse(value.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))) as Record<string, unknown>;
  expect(sent).toMatchObject({
    name: 'Midstep "test"',
    public: false,
    redirect_url: `${url}made`,
    callback_urls: ['https://ci.example.test/auth/github/callback'],
    setup_url: 'https://ci.example.test/auth/github/start?to=connect',
    hook_attributes: { url: 'https://ci.example.test/webhooks/github', active: true },
    default_events: ['workflow_job', 'check_run'],
  });
  const documented = [
    ...readFileSync(join(import.meta.dirname, '../../docs/github-app.md'), 'utf8').matchAll(/^\| (\w+) +\| (Read[a-z ]*?) +\|/gm),
  ];
  expect(sent['default_permissions']).toEqual(
    Object.fromEntries(documented.map(([, name = '', access]) => [name.toLowerCase(), access === 'Read' ? 'read' : 'write'])),
  );
});

test('the keys go from GitHub into the files, and the controller accepts them', async () => {
  writeFileSync(join(dir, '.env'), 'VIRTAX_API=10.0.0.5\r\nGITHUB_APP_ID=\r\n# a remark\r\n');
  const { url, state, done } = await start();
  const response = await fetch(`${url}made?code=one%2Ftime&state=${state}`);
  const shown = await response.text();
  expect(await done).toEqual({ slug: 'midstep-test', installUrl: 'https://github.com/apps/midstep-test/installations/new' });
  expect(shown).toContain('https://github.com/apps/midstep-test/installations/new');
  for (const secret of [APP.client_secret, APP.webhook_secret, 'PRIVATE KEY']) expect(shown).not.toContain(secret);
  expect(asked).toEqual(['POST /app-manifests/one%2Ftime/conversions']);
  expect(readFileSync(join(dir, 'github-app.pem'), 'utf8')).toBe(privateKey);
  expect(env()).toMatch(/^VIRTAX_API=10\.0\.0\.5\nGITHUB_APP_ID=321\n# a remark\n/);
  const values = Object.fromEntries(
    env()
      .split('\n')
      .filter((line) => /^(GITHUB|MIDSTEP)_/.test(line))
      .map((line) => line.split('=', 2)),
  ) as Record<string, string>;
  expect(loadConfig(values).github).toMatchObject({ webhookSecret: APP.webhook_secret, app: { id: '321' } });

  // The link works once.
  expect((await fetch(`${url}made?code=again&state=${state}`)).status).toBe(404);
  expect(asked).toHaveLength(1);
});

test('nobody else can finish it or read its page', async () => {
  const { url } = await start();
  expect((await fetch(`${url}made?code=x&state=wrong`)).status).toBe(404);
  const status = await new Promise((done, fail) => {
    request(url, { headers: { host: 'evil.example.test' } }, (res) => done(res.resume().statusCode))
      .on('error', fail)
      .end();
  });
  expect(status).toBe(403);
  expect(asked).toEqual([]);
});

test.each([
  ['GitHub refuses', { status: 422, body: {} }],
  ['a value would add a line to the settings', { status: 201, body: { ...APP, client_secret: 'x\nVIRTAX_API=elsewhere' } }],
])('nothing is stored when %s', async (_, given) => {
  answer = given;
  const { url, state, done } = await start();
  expect((await fetch(`${url}made?code=x&state=${state}`)).status).toBe(502);
  await expect(done).rejects.toThrow(/GitHub/);
  expect([existsSync(join(dir, '.env')), existsSync(join(dir, 'github-app.pem'))]).toEqual([false, false]);
});

test('settings that are there already are never replaced', async () => {
  expect(() => fillEnv('GITHUB_APP_ID=7\n', { GITHUB_APP_ID: '8' })).toThrow('GITHUB_APP_ID is set already');
  writeFileSync(join(dir, '.env'), 'GITHUB_WEBHOOK_SECRET=mine\n');
  await expect(start()).rejects.toThrow('GITHUB_WEBHOOK_SECRET is set already');
  writeFileSync(join(dir, '.env'), '');
  writeFileSync(join(dir, 'github-app.pem'), 'mine');
  await expect(start()).rejects.toThrow('exists already');
  expect(asked).toEqual([]);
});
