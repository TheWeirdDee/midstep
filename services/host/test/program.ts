/**
 * Runs the built broker the way a worker does: straight from the image's files, with --listen=, --config= and --worker=.
 *
 *   docker build -f services/host/Dockerfile -t midstep-broker .
 *   node services/host/test/program.ts
 *
 * The worker here is a stand-in, but it answers on a real socket with the protocol files of the real SDK. It needs Linux
 * and Docker, which CI has.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPackageDefinition, Server, ServerCredentials, status, type ServiceClientConstructor } from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { program as installed } from '../../../scripts/program.ts';

const dir = mkdtempSync(join(tmpdir(), 'midstep-broker-'));
const DOCKER = installed('docker');
const docker = (...args: string[]) => execFileSync(DOCKER, args, { encoding: 'utf8' }).trim();

const container = docker('create', 'midstep-broker');
docker('cp', `${container}:/app`, dir);
docker('rm', container);

let role: string | null = 'original';
/** A worker always says what the machine is made of, and the SDK relies on it. */
const machine = {
  id: 'mch_00000000000000000001',
  name: 'x',
  shape: { cpus: 2, memory: 4 * 1024 ** 3, kind: 'KIND_OCI', devices: [] },
  phase: 'PHASE_RUNNING',
  wanted: 'PHASE_RUNNING',
};
const definition = loadSync('virtax/cluster/hosted.proto', { includeDirs: [join(dir, 'app', 'proto')], keepCase: true });
const { virtax } = loadPackageDefinition(definition) as unknown as { virtax: { cluster: { Hosted: ServiceClientConstructor } } };
const worker = new Server();
worker.addService(virtax.cluster.Hosted.service, {
  WhoIs: (call: { request: { address: string } }, answer: (error: object | null, machine?: object) => void) => {
    assert.equal(call.request.address, '127.0.0.1');
    if (role === null) answer({ code: status.NOT_FOUND, details: 'no machine on this worker has this address' });
    else answer(null, { ...machine, labels: { 'midstep.ns': 'ns', 'midstep.role': role } });
  },
  Call: () => undefined,
});
const socket = join(dir, 'worker.sock');
await new Promise<void>((resolve, reject) => {
  worker.bindAsync(`unix://${socket}`, ServerCredentials.createInsecure(), (error) => (error === null ? resolve() : reject(error)));
});

const heard: unknown[] = [];
const controller = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    heard.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"verdict":"registered","barrier":"bar_1"}');
  });
});
await new Promise<void>((resolve) => controller.listen(9797, '127.0.0.1', resolve));

const config = join(dir, 'config.json');
writeFileSync(config, JSON.stringify({ controller: 'http://127.0.0.1:9797', namespace: 'ns' }));
const program = join(dir, 'app', 'dist', 'internal', 'midstep-host');
chmodSync(program, 0o755);
const broker = spawn(program, ['--listen=127.0.0.1', `--config=${config}`, `--worker=${socket}`], {
  // A worker gives a host service PATH and its own variables, and nothing else.
  env: { PATH: '/usr/bin:/bin', MIDSTEP_BROKER_SECRET: 'test-only-'.repeat(4) },
  stdio: ['ignore', 'inherit', 'inherit'],
});

const ask = async (): Promise<string> => {
  const body = new URLSearchParams({
    op: 'register',
    kind: 'pre',
    ordinal: '1',
    nonce: 'a'.repeat(32),
    script: 'b'.repeat(64),
    shim: '1',
    run: '7',
    attempt: '1',
  });
  const response = await fetch('http://127.0.0.1:8080/v1/checkpoint', { method: 'POST', body });
  return `${response.status} ${(await response.text()).trim()}`;
};
try {
  for (let tries = 0; ; tries += 1) {
    if (await fetch('http://127.0.0.1:8080/').then(Boolean, () => false)) break;
    assert.ok(tries < 50, 'the broker did not start');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(await ask(), '200 registered bar_1');
  assert.equal(heard.length, 1);
  assert.partialDeepStrictEqual(heard[0], { machine: 'mch_00000000000000000001', labelRole: 'original', op: 'register' });
  console.log('ok    a runner’s question reaches the controller, with the machine the worker named');
  role = 'fork';
  assert.equal(await ask(), '200 hold not_original');
  role = null;
  assert.equal(await ask(), '200 hold unknown_machine');
  assert.equal(heard.length, 1);
  console.log('ok    a copy and an unknown caller are held, and the controller hears nothing');
} finally {
  broker.kill('SIGTERM');
  controller.close();
  worker.forceShutdown();
}
