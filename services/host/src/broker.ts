import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIPv4 } from 'node:net';
import {
  BROKER_HEADERS,
  brokerSigningInput,
  checkpointRequest,
  checkpointResponse,
  jobEventRequest,
  type CheckpointResponse,
} from '@midstep/contract';

export interface Caller {
  readonly id: string;
  readonly labels: Readonly<Record<string, string>>;
}

export interface BrokerOptions {
  /** The worker's own answer to which machine has this address. Asked again for every request. */
  readonly whoIs: (address: string) => Promise<Caller | undefined>;
  readonly controller: string;
  readonly secret: string;
  /** Only machines of this installation are answered. */
  readonly namespace: string;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

const MAX_BODY = 4096;
const hold = (reason: string): CheckpointResponse => ({ verdict: 'hold', reason });

/**
 * The only thing a CI machine can talk to on the host. It knows two questions, passes on fields it has checked, and
 * answers one short line. The caller never says which machine it is. That comes from the worker, by address, so a
 * copy of a runner's memory is recognised as the copy however much it believes it is the original.
 *
 * A machine whose role is not `original` gets `hold` here, and nothing it said goes any further. That matters because a
 * host service can be reached from a machine that has no other way out.
 */
export function createBroker(options: BrokerOptions): Server {
  const log = options.log ?? (() => undefined);
  const server = createServer((request, response) => {
    const answer = (status: number, line: string) => {
      response.writeHead(status, { 'content-type': 'text/plain', connection: 'close' }).end(`${line}\n`);
    };
    handle(request, options, log).then(
      (reply) => answer(200, [reply.verdict, reply.barrier ?? reply.reason].filter((part) => part !== undefined).join(' ')),
      (error: unknown) => {
        const status = error instanceof Refusal ? error.status : 502;
        log(`refused status=${status} reason=${error instanceof Refusal ? error.reason : 'controller_unreachable'}`);
        answer(status, 'error');
      },
    );
  });
  // One request for each connection: who is calling is decided per request, never remembered.
  server.maxRequestsPerSocket = 1;
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxConnections = 256;
  return server;
}

class Refusal extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

async function handle(request: IncomingMessage, options: BrokerOptions, log: (line: string) => void): Promise<CheckpointResponse> {
  const path = request.url === '/v1/checkpoint' ? '/internal/checkpoint' : request.url === '/v1/job-event' ? '/internal/job-event' : null;
  if (path === null) throw new Refusal(404, 'path');
  if (request.method !== 'POST') throw new Refusal(405, 'method');
  const form = new URLSearchParams(await body(request));

  const address = (request.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const caller = await options.whoIs(address);
  if (caller === undefined) return hold('unknown_machine');
  const role = caller.labels['midstep.role'];
  if (caller.labels['midstep.ns'] !== options.namespace || role !== 'original') {
    log(`hold machine=${caller.id} role=${role ?? 'none'}`);
    return hold('not_original');
  }

  const who = { machine: caller.id, labelRole: role };
  const number = (name: string) => {
    const value = form.get(name);
    return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
  };
  const optional = (name: string, field: string) => {
    const value = number(name);
    return value === undefined ? {} : { [field]: value };
  };
  const run = { ...optional('run', 'runId'), ...optional('attempt', 'runAttempt') };
  const op = form.get('op');
  const candidate =
    path === '/internal/job-event'
      ? { ...who, event: form.get('event'), ...run }
      : op === 'register'
        ? {
            op,
            ...who,
            kind: form.get('kind'),
            ordinal: number('ordinal'),
            nonce: form.get('nonce'),
            scriptSha256: form.get('script'),
            shimVersion: form.get('shim'),
            ...run,
            ...optional('exit', 'exitCode'),
          }
        : op === 'finish'
          ? { op, ...who, ordinal: number('ordinal'), nonce: form.get('nonce'), exitCode: number('exit'), durationMs: number('ms') }
          : { op, ...who, barrier: form.get('barrier'), nonce: form.get('nonce') };
  const checked = (path === '/internal/job-event' ? jobEventRequest : checkpointRequest).safeParse(candidate);
  if (!checked.success) throw new Refusal(400, 'fields');
  return forward(path, JSON.stringify(checked.data), options);
}

async function forward(path: string, payload: string, options: BrokerOptions): Promise<CheckpointResponse> {
  const timestamp = String(Date.now());
  const nonce = randomBytes(18).toString('base64url');
  const signature = createHmac('sha256', options.secret)
    .update(brokerSigningInput({ timestamp, nonce, method: 'POST', path, bodySha256: createHash('sha256').update(payload).digest('hex') }))
    .digest('hex');
  const response = await fetch(options.controller + path, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
    headers: {
      'content-type': 'application/json',
      [BROKER_HEADERS.timestamp]: timestamp,
      [BROKER_HEADERS.nonce]: nonce,
      [BROKER_HEADERS.signature]: signature,
    },
    body: payload,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Refusal(502, `controller_${response.status}`);
  }
  return checkpointResponse.parse(await response.json());
}

function body(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Refusal(413, 'size'));
        request.pause();
      } else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** Signed is not secret. Plain HTTP is accepted only where the packets cannot leave the host or its private network. */
export function controllerUrl(value: string): string {
  const url = new URL(value);
  // Only a literal address counts. A name such as 10.example.com is anybody's.
  const privateHost = isIPv4(url.hostname) && /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && privateHost)) {
    throw new Error('the controller address must be https, or http on a private address');
  }
  return url.origin;
}
