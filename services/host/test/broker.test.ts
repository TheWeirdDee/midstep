import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { verifyBroker } from '../../../controller/src/auth/broker.ts';
import { openDatabase } from '../../../controller/src/db/open.ts';
import { systemClock } from '../../../controller/src/domain/core.ts';
import { controllerUrl, createBroker, type Caller } from '../src/broker.ts';

const SECRET = 'test-only-secret-test-only-secret-00';
const db = openDatabase(':memory:');
let caller: Caller | undefined;
let seen: { path: string; body: unknown; genuine: boolean }[];
let reply: { status: number; body: unknown };
let controller: Server;
let broker: Server;
let url: string;

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeEach(async () => {
  caller = { id: 'mch_abc', labels: { 'midstep.ns': 'ns', 'midstep.role': 'original' } };
  seen = [];
  reply = { status: 200, body: { verdict: 'wait' } };
  controller = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const path = request.url ?? '';
      const genuine = verifyBroker(db, systemClock, SECRET, { method: request.method ?? '', path, headers: request.headers, body });
      seen.push({ path, body: JSON.parse(body.toString()), genuine });
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  broker = createBroker({ whoIs: async () => caller, controller: await listen(controller), secret: SECRET, namespace: 'ns' });
  url = await listen(broker);
});
afterEach(() => {
  broker.close();
  broker.closeAllConnections();
  controller.close();
  controller.closeAllConnections();
});

const nonce = 'a'.repeat(32);
const ask = async (fields: Record<string, string>, path = '/v1/checkpoint') => {
  const response = await fetch(url + path, { method: 'POST', body: new URLSearchParams(fields) });
  return `${response.status} ${(await response.text()).trim()}`;
};
const register = { op: 'register', kind: 'pre', ordinal: '1', nonce, script: 'b'.repeat(64), shim: '1', run: '7', attempt: '1' };

test('passes on what it checked, signed, with the machine the worker named', async () => {
  reply.body = { verdict: 'registered', barrier: 'bar_1' };
  // A caller that names a machine of its own is not heard: the field does not exist.
  expect(await ask({ ...register, machine: 'mch_other', labelRole: 'original' })).toBe('200 registered bar_1');
  expect(seen).toEqual([
    {
      path: '/internal/checkpoint',
      genuine: true,
      body: {
        op: 'register',
        machine: 'mch_abc',
        labelRole: 'original',
        kind: 'pre',
        ordinal: 1,
        nonce,
        scriptSha256: 'b'.repeat(64),
        shimVersion: '1',
        runId: 7,
        runAttempt: 1,
      },
    },
  ]);
  expect(await ask({ event: 'job-started', run: '7' }, '/v1/job-event')).toBe('200 registered bar_1');
});

test('a fork, a stranger and somebody else’s machine are held here, and nothing they say goes further', async () => {
  const others: (Caller | undefined)[] = [
    undefined,
    { id: 'mch_f', labels: { 'midstep.ns': 'ns', 'midstep.role': 'fork' } },
    { id: 'mch_x', labels: {} },
    { id: 'mch_y', labels: { 'midstep.ns': 'other', 'midstep.role': 'original' } },
  ];
  for (const other of others) {
    caller = other;
    expect(await ask({ op: 'poll', barrier: 'bar_1', nonce })).toMatch(/^200 hold /);
    expect(await ask({ event: 'job-completed' }, '/v1/job-event')).toMatch(/^200 hold /);
  }
  expect(seen).toEqual([]);
});

test('is no proxy: other paths, methods, fields and sizes are refused', async () => {
  expect(await ask(register, '/internal/checkpoint')).toBe('404 error');
  expect(await ask(register, '/v1/checkpoint/../../api/jobs')).toBe('404 error');
  expect((await fetch(`${url}/v1/checkpoint`)).status).toBe(405);
  expect(await ask({ ...register, ordinal: '-1' })).toBe('400 error');
  expect(await ask({ ...register, op: 'release' })).toBe('400 error');
  expect(await ask({ op: 'poll', barrier: 'bar_1', nonce: '../../x' })).toBe('400 error');
  expect(await ask({ ...register, pad: 'x'.repeat(5000) })).toBe('413 error');
  expect(seen).toEqual([]);
});

test('a controller that fails or talks nonsense never turns into permission', async () => {
  reply = { status: 500, body: { verdict: 'release' } };
  expect(await ask({ op: 'poll', barrier: 'bar_1', nonce })).toBe('502 error');
  reply = { status: 200, body: { verdict: 'go' } };
  expect(await ask({ op: 'poll', barrier: 'bar_1', nonce })).toBe('502 error');
  controller.closeAllConnections();
  await new Promise((resolve) => controller.close(resolve));
  expect(await ask({ op: 'poll', barrier: 'bar_1', nonce })).toBe('502 error');
});

test('the controller has to be reached over https or a private address', () => {
  expect(controllerUrl('https://midstep.example/x')).toBe('https://midstep.example');
  expect(controllerUrl('http://10.0.0.5:8787')).toBe('http://10.0.0.5:8787');
  for (const bad of ['http://midstep.example', 'http://8.8.8.8', 'ftp://10.0.0.5', 'http://10.evil.example']) {
    expect(() => controllerUrl(bad)).toThrow();
  }
});
