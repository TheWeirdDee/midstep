import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import {
  checkpointRequest,
  enrollRequest,
  jobEventRequest,
  liveReplayRequest,
  onsetRequest,
  patchRequest,
  probeRequest,
  replayRequest,
  runsQuery,
  updateRepoRequest,
  workflowsQuery,
  type ErrorBody,
} from '@midstep/contract';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Auth, type Session } from '../auth/auth.ts';
import { verifyBroker } from '../auth/broker.ts';
import { Grants } from '../auth/grants.ts';
import type { IdentityProvider } from '../auth/identity.ts';
import { databaseHealthy } from '../db/open.ts';
import { AppError, audit, notFound, safeEqual } from '../domain/core.ts';
import { Repos } from '../domain/repos.ts';
import type { BatchRow, JobRow, OnsetRow, SessionRow } from '../domain/rows.ts';
import { Evidence } from '../evidence/evidence.ts';
import { Setup } from '../github/setup.ts';
import { parseDelivery, verifySignature } from '../github/webhook.ts';
import { Patches } from '../replay/patches.ts';
import type { Runtime } from '../runtime.ts';
import { ProviderError } from '../virtax/port.ts';
import { Console } from './console.ts';
import { attachTerminal } from './terminal.ts';
import { Views } from './views.ts';

export const VERSION = '0.4.1';
const CSRF_HEADER = 'x-midstep-csrf';
const KEY = /^[A-Za-z0-9_-]{8,100}$/;

export interface ServerDeps {
  readonly runtime: Runtime;
  readonly identity: IdentityProvider | null;
  /** Which code this is, for whoever compares it with recorded evidence. */
  readonly commit?: string | null;
  readonly logger?: boolean | object;
}

export async function buildServer({ runtime, identity, commit = null, logger = false }: ServerDeps): Promise<FastifyInstance> {
  const { db, clock, config } = runtime;
  const secure = config.publicOrigin.startsWith('https:');
  // The __Host- prefix makes the browser refuse the cookie unless it is Secure, for the whole host, and has no Domain.
  const sessionCookie = secure ? '__Host-midstep' : 'midstep_session';
  const stateCookie = secure ? '__Host-midstep-state' : 'midstep_state';
  const cookieOptions = { path: '/', httpOnly: true, secure, sameSite: 'lax' } as const;

  const grants = new Grants(runtime.github, clock);
  const auth = new Auth({ db, clock, config, identity, grants });
  const repos = new Repos(db, clock, runtime.github, grants);
  const setup = new Setup({ db, clock, github: runtime.github, grants, jobMinutes: config.limits.jobTtlMs / 60_000 });
  const patches = new Patches(db, clock, runtime.github);
  const evidence = new Evidence(db, clock, config.resultsDir);
  const views = new Views(db);
  const overview = new Console({ db, clock, views, ledger: runtime.ledger, resources: runtime.resources });

  const app = Fastify({
    logger,
    trustProxy: config.trustProxy,
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
    requestTimeout: 30_000,
    logController: new LogController({ disableRequestLogging: true }),
  });
  // Bodies stay as the bytes that were sent. Signatures are over those bytes, and each route parses what it expects.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    max: 300,
    timeWindow: 60_000,
    errorResponseBuilder: () => new AppError(429, 'rate_limited', 'Too many requests. Wait a minute.', true),
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'x-correlation-id': request.id,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      ...(secure ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    });
    if (/^\/(api|auth|internal|webhooks|healthz)\b/.test(request.url)) reply.header('cache-control', 'no-store');
  });

  app.setErrorHandler((error, request, reply) => {
    const known = toAppError(error);
    if (known.status >= 500)
      request.log.error({ code: known.code, error: error instanceof Error ? error.name : 'unknown' }, 'request failed');
    const body: ErrorBody = {
      error: { code: known.code, message: known.message, correlationId: request.id, retryable: known.retryable },
    };
    return reply.status(known.status).send(body);
  });

  const signedIn = (request: FastifyRequest): Session => {
    const session = auth.session(request.cookies[sessionCookie]);
    if (session === null) throw new AppError(401, 'signed_out', 'Sign in to see this.');
    return session;
  };

  /** Every change needs the cookie, a token only our own page can read, and an Origin header that is ours. */
  const writer = (request: FastifyRequest): Session => {
    const session = signedIn(request);
    const token = request.headers[CSRF_HEADER];
    if (request.headers.origin !== config.publicOrigin || typeof token !== 'string' || !safeEqual(token, session.csrfToken)) {
      audit(db, clock, { actor: session.user.id, action: 'csrf', target: request.routeOptions.url ?? 'unknown', outcome: 'denied' });
      throw new AppError(403, 'csrf', 'This request did not come from the Midstep page. Reload and try again.');
    }
    return session;
  };

  /** The public page is this installation's own. A guest has no say in what is on it. */
  const owner = (request: FastifyRequest): Session => {
    const session = writer(request);
    if (session.user.role !== 'owner') throw new AppError(403, 'owners_only', 'Only an owner of this installation can do this.');
    return session;
  };

  const idempotencyKey = (request: FastifyRequest): string => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !KEY.test(key)) throw new AppError(400, 'idempotency_key', 'An Idempotency-Key header is required.');
    return key;
  };

  /** Somebody else's run and a run that does not exist get the same answer. */
  const jobFor = (session: Session, id: string): JobRow => {
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    if (job === undefined || !auth.mayUseRepo(session.user, job.repo_id)) {
      if (job !== undefined) audit(db, clock, { actor: session.user.id, action: 'job.read', target: id, outcome: 'denied' });
      throw notFound('The run');
    }
    return job;
  };
  const batchFor = (session: Session, id: string): BatchRow => {
    const batch = db.prepare('SELECT * FROM replay_batches WHERE id = ?').get(id) as BatchRow | undefined;
    if (batch === undefined) throw notFound('The replay');
    jobFor(session, batch.job_id);
    return batch;
  };
  const onsetFor = (session: Session, id: string): OnsetRow => {
    const search = db.prepare('SELECT * FROM onset_searches WHERE id = ?').get(id) as OnsetRow | undefined;
    if (search === undefined) throw notFound('The search');
    jobFor(session, search.job_id);
    return search;
  };
  const sessionFor = (session: Session, id: string): SessionRow => {
    const row = db.prepare('SELECT * FROM inspection_sessions WHERE id = ?').get(id) as SessionRow | undefined;
    if (row === undefined) throw notFound('The session');
    jobFor(session, row.job_id);
    return row;
  };
  const repoFor = (session: Session, id: string): string => {
    if (!auth.mayUseRepo(session.user, id)) throw notFound('The repository');
    return id;
  };

  // Public.
  app.get('/healthz', async (_request, reply) => {
    const database = databaseHealthy(db);
    const { connected } = runtime.capabilities.status(VERSION).infrastructure;
    return reply.status(database ? 200 : 503).send({
      status: database ? 'ok' : 'degraded',
      database: database ? 'ok' : 'error',
      infrastructure: connected ? 'connected' : 'not_connected',
    });
  });
  app.get('/api/status', async () => ({ ...runtime.capabilities.status(VERSION, commit), live: runtime.visitors.open }));
  app.get('/api/public/results', async () => evidence.results());

  // The one failed machine that an owner has opened to everybody. Nobody is signed in here, so a start only has to come
  // from our own page, and a copy or a replay is known only to whoever was told its id.
  const { visitors } = runtime;
  const starts = { config: { rateLimit: { max: 12, timeWindow: 10 * 60_000 } } };
  const asks = { config: { rateLimit: { max: 60, timeWindow: 60_000 } } };
  const ourPage = (request: FastifyRequest): void => {
    if (request.headers.origin !== config.publicOrigin) {
      throw new AppError(403, 'csrf', 'This request did not come from the Midstep page. Reload and try again.');
    }
  };
  app.get('/api/live', async () => visitors.view());
  app.post('/api/live/copies', starts, async (request, reply) => {
    ourPage(request);
    return reply.status(202).send(visitors.copy(idempotencyKey(request)));
  });
  app.get('/api/live/copies/:id', async (request) => visitors.seeCopy(param(request, 'id')));
  app.post('/api/live/copies/:id/ask', asks, async (request) => {
    ourPage(request);
    return visitors.ask(param(request, 'id'), json(request, probeRequest).probe);
  });
  app.post('/api/live/copies/:id/close', asks, async (request) => {
    ourPage(request);
    return visitors.closeCopy(param(request, 'id'));
  });
  app.post('/api/live/replays', starts, async (request, reply) => {
    ourPage(request);
    return reply.status(202).send(visitors.replay(json(request, liveReplayRequest).changed, idempotencyKey(request)));
  });
  app.get('/api/live/replays/:id', async (request) => visitors.seeReplay(param(request, 'id')));

  // Sign-in.
  const strict = { config: { rateLimit: { max: 20, timeWindow: 60_000 } } };
  /** Whoever signs in again to have GitHub's list read once more goes back to where it is shown. Nothing else is a target. */
  const backTo = z.object({ to: z.literal('connect') });
  app.get('/auth/github/start', strict, async (request, reply) => {
    const { url, state } = auth.begin();
    const value = backTo.safeParse(request.query).success ? `${state}.connect` : state;
    return reply.setCookie(stateCookie, value, { ...cookieOptions, maxAge: 300 }).redirect(url);
  });
  app.get('/auth/github/callback', strict, async (request, reply) => {
    reply.clearCookie(stateCookie, cookieOptions);
    const query = z.object({ code: z.string().max(200), state: z.string().max(200) }).safeParse(request.query);
    try {
      if (!query.success) throw new AppError(400, 'sign_in_canceled', 'Sign-in was not finished.');
      const [browserState, connect] = request.cookies[stateCookie]?.split('.') ?? [];
      const token = await auth.complete({ ...query.data, browserState });
      return await reply
        .setCookie(sessionCookie, token, cookieOptions)
        .redirect(connect === undefined ? '/app' : '/app/repositories/connect');
    } catch (error) {
      return reply.redirect(`/app?sign-in=${encodeURIComponent(toAppError(error).code)}`);
    }
  });
  app.get('/auth/local', strict, async (request, reply) => {
    const { token } = z.object({ token: z.string().max(200) }).parse(request.query);
    return reply.setCookie(sessionCookie, auth.redeemLocal(token), cookieOptions).redirect('/app');
  });
  app.get('/api/me', async (request) => {
    const { user, csrfToken, expiresAt } = signedIn(request);
    return {
      user: { id: user.id, login: user.login, kind: user.kind, role: user.role },
      csrfToken,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  });
  app.post('/api/logout', async (request, reply) => {
    writer(request);
    auth.end(request.cookies[sessionCookie]!);
    return reply.clearCookie(sessionCookie, cookieOptions).status(204).send();
  });

  /** Each of these goes to GitHub, which counts what one App asks for all of its repositories together. */
  const asksGitHub = { config: { rateLimit: { max: 60, timeWindow: 60_000 } } };

  // Owners and guests, each for the repositories they have connected.
  app.get('/api/overview', async (request) => overview.overview(signedIn(request).user));
  app.get('/api/runs', async (request) => overview.runs(signedIn(request).user, runsQuery.parse(request.query)));
  app.get('/api/runs/:key/jobs', async (request) => overview.jobsOf(signedIn(request).user, param(request, 'key')));
  app.get('/api/points', async (request) => overview.points(signedIn(request).user));
  app.get('/api/cluster', async (request) => overview.cluster(signedIn(request).user));
  app.get('/api/jobs/:id', async (request) => views.jobDetail(jobFor(signedIn(request), param(request, 'id')), clock.now()));
  app.post('/api/jobs/:id/steps/:step/inspect', async (request, reply) => {
    const session = writer(request);
    const job = jobFor(session, param(request, 'id'));
    const id = runtime.inspections.request({
      jobId: job.id,
      stepId: param(request, 'step'),
      actor: session.user.id,
      key: idempotencyKey(request),
    });
    return reply.status(202).send(views.session(sessionFor(session, id)));
  });
  app.post('/api/jobs/:id/steps/:step/replays', async (request, reply) => {
    const session = writer(request);
    const job = jobFor(session, param(request, 'id'));
    const { count, patchId } = json(request, replayRequest);
    const id = runtime.replays.request({
      jobId: job.id,
      stepId: param(request, 'step'),
      count,
      patchId,
      actor: session.user.id,
      key: idempotencyKey(request),
    });
    return reply.status(202).send(views.batch(batchFor(session, id)));
  });
  app.post('/api/jobs/:id/steps/:step/onsets', async (request, reply) => {
    const session = writer(request);
    const job = jobFor(session, param(request, 'id'));
    const { copies, copiesMax, recordings, settle } = json(request, onsetRequest);
    const id = runtime.onset.request({
      jobId: job.id,
      stepId: param(request, 'step'),
      copies,
      copiesMax,
      recordings,
      intervalMs: null,
      settle,
      stop: 'write',
      actor: session.user.id,
      key: idempotencyKey(request),
    });
    return reply.status(202).send(views.onset(onsetFor(session, id)));
  });
  app.post('/api/jobs/:id/patches', async (request, reply) => {
    const session = writer(request);
    const job = jobFor(session, param(request, 'id'));
    const id = await patches.create(session.user, job, json(request, patchRequest).targetSha);
    return reply.status(201).send(views.patch(id));
  });
  app.get('/api/jobs/:id/commits', asksGitHub, async (request) => patches.later(jobFor(signedIn(request), param(request, 'id'))));
  app.get('/api/jobs/:id/patches/:patch', async (request) => {
    const job = jobFor(signedIn(request), param(request, 'id'));
    const found = db.prepare('SELECT id FROM patches WHERE id = ? AND job_id = ?').get(param(request, 'patch'), job.id);
    if (found === undefined) throw notFound('The change');
    return views.patch((found as { id: string }).id);
  });
  app.post('/api/jobs/:id/publish', async (request) => {
    const session = owner(request);
    return evidence.publish(jobFor(session, param(request, 'id')).id, session.user.id);
  });
  app.delete('/api/jobs/:id/publish', async (request, reply) => {
    const session = owner(request);
    evidence.unpublish(jobFor(session, param(request, 'id')).id, session.user.id);
    return reply.status(204).send();
  });
  app.get('/api/replays/:id', async (request) => views.batch(batchFor(signedIn(request), param(request, 'id'))));
  app.post('/api/replays/:id/cancel', async (request) => {
    const session = writer(request);
    const { id } = batchFor(session, param(request, 'id'));
    runtime.replays.cancel(id, session.user.id);
    return views.batch(batchFor(session, id));
  });
  app.get('/api/onsets/:id', async (request) => views.onset(onsetFor(signedIn(request), param(request, 'id'))));
  app.post('/api/onsets/:id/cancel', async (request) => {
    const session = writer(request);
    const { id } = onsetFor(session, param(request, 'id'));
    runtime.onset.cancel(id, session.user.id);
    return views.onset(onsetFor(session, id));
  });
  app.get('/api/sessions/:id', async (request) => views.session(sessionFor(signedIn(request), param(request, 'id'))));
  app.post('/api/sessions/:id/close', async (request) => {
    const session = writer(request);
    const { id } = sessionFor(session, param(request, 'id'));
    runtime.inspections.close(id, session.user.id);
    return views.session(sessionFor(session, id));
  });
  app.post('/api/sessions/:id/probe', async (request) => {
    const session = writer(request);
    const { id } = sessionFor(session, param(request, 'id'));
    return runtime.inspections.probe(id, json(request, probeRequest).probe, session.user.id);
  });
  app.post('/api/sessions/:id/terminal-ticket', async (request, reply) => {
    const session = writer(request);
    const { id } = sessionFor(session, param(request, 'id'));
    const { ticket, expiresAt } = runtime.inspections.issueTicket(id, session.user.id);
    return reply.status(201).send({ ticket, expiresAt: new Date(expiresAt).toISOString() });
  });
  app.get('/api/repos', async (request) => ({ repos: repos.list(signedIn(request).user).map((repo) => views.repo(repo)) }));
  app.post('/api/repos', async (request, reply) => {
    const session = writer(request);
    return reply.status(201).send(views.repo(await repos.enroll(session.user, json(request, enrollRequest))));
  });
  app.patch('/api/repos/:id', async (request) => {
    const session = writer(request);
    return views.repo(await repos.update(session.user, repoFor(session, param(request, 'id')), json(request, updateRepoRequest)));
  });
  app.post('/api/repos/:id/check', asksGitHub, async (request) => {
    const session = writer(request);
    return views.repo(await repos.check(session.user, repoFor(session, param(request, 'id'))));
  });
  app.get('/api/repos/:id/setup', asksGitHub, async (request) => {
    const repo = repos.get(repoFor(signedIn(request), param(request, 'id')));
    return { repo: views.repo(repo), ...(await setup.of(repo)), lastJob: views.lastJob(repo.id, clock.now()) };
  });
  // What could be connected, as GitHub said at the last sign-in.
  app.get('/api/github', async (request) => setup.github(signedIn(request).user));
  app.get('/api/github/repositories/:id/workflows', asksGitHub, async (request) => {
    const { user } = signedIn(request);
    const { branch } = workflowsQuery.parse(request.query);
    return setup.workflows(user, Number(param(request, 'id')), branch);
  });

  // Machines.
  app.post(
    '/webhooks/github',
    { bodyLimit: 1024 * 1024, config: { rateLimit: { max: 1200, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { webhookSecret } = config.github;
      if (webhookSecret === null) throw new AppError(503, 'webhook_not_configured', 'No webhook secret is set.');
      const raw = rawBody(request);
      const header = (name: string) => (typeof request.headers[name] === 'string' ? request.headers[name] : undefined);
      if (!verifySignature(webhookSecret, raw, header('x-hub-signature-256'))) {
        throw new AppError(401, 'bad_signature', 'The signature does not match.');
      }
      const delivery = header('x-github-delivery');
      const event = header('x-github-event');
      if (delivery === undefined || !/^[0-9A-Za-z-]{8,64}$/.test(delivery) || event === undefined) {
        throw new AppError(400, 'bad_delivery', 'The delivery headers are missing.');
      }
      const parsed = parseDelivery(event, parseJson(raw));
      if ('malformed' in parsed) throw new AppError(400, 'bad_payload', 'The event is not in the expected form.');
      if ('unsupported' in parsed) return reply.status(202).send({ outcome: 'ignored' });
      if (parsed.event === 'ping') return { outcome: 'pong' };
      // Written down before it is acknowledged. The work happens afterwards.
      const outcome = runtime.deliveries.receive(delivery, parsed, raw);
      if (outcome === 'conflict') throw new AppError(409, 'delivery_conflict', 'This delivery id was used for a different body.');
      return reply.status(202).send({ outcome });
    },
  );

  const internal = { config: { rateLimit: { max: 6000, timeWindow: 60_000 } } };
  const fromBroker = (request: FastifyRequest): Buffer => {
    if (config.brokerSecret === null) throw new AppError(503, 'broker_not_configured', 'The host broker has no shared secret.');
    const raw = rawBody(request);
    if (!verifyBroker(db, clock, config.brokerSecret, { method: request.method, path: request.url, headers: request.headers, body: raw })) {
      throw new AppError(401, 'bad_signature', 'The signature does not match.');
    }
    return raw;
  };
  app.post('/internal/checkpoint', internal, async (request) =>
    runtime.checkpoint(checkpointRequest.parse(parseJson(fromBroker(request)))),
  );
  app.post('/internal/job-event', internal, async (request) => {
    const event = jobEventRequest.parse(parseJson(fromBroker(request)));
    if (!runtime.checkpoints.isOriginal(event.machine, event.labelRole)) return { verdict: 'hold', reason: 'not_original' };
    runtime.nudge();
    return { verdict: 'ok' };
  });

  // The web app. Unknown API paths answer as an API, and any other path is the app's to route.
  const dist = resolve(config.webDist);
  const built = existsSync(`${dist}/index.html`);
  if (built) {
    await app.register(fastifyStatic, {
      root: dist,
      wildcard: false,
      // The build leaves a brotli and a gzip file next to each text file.
      preCompressed: true,
      setHeaders: (reply, path) => {
        reply.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  app.setNotFoundHandler(async (request, reply) => {
    if (!built || !['GET', 'HEAD'].includes(request.method) || /^\/(api|auth|internal|webhooks|assets)\b/.test(request.url))
      throw notFound('The page');
    return page(reply);
  });
  const page = (reply: FastifyReply) => reply.type('text/html').header('cache-control', 'no-cache').sendFile('index.html');

  const detach = attachTerminal(app.server, { runtime, auth, cookieName: sessionCookie, publicOrigin: config.publicOrigin });
  app.addHook('preClose', async () => detach());
  return app;
}

function param(request: FastifyRequest, name: string): string {
  const value = (request.params as Record<string, string | undefined>)[name];
  if (value === undefined || value.length > 64) throw notFound('That');
  return value;
}

function rawBody(request: FastifyRequest): Buffer {
  if (!Buffer.isBuffer(request.body)) throw new AppError(400, 'bad_body', 'A JSON body is required.');
  return request.body;
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(400, 'bad_json', 'The body is not valid JSON.');
  }
}

function json<S extends z.ZodType>(request: FastifyRequest, schema: S): z.output<S> {
  return schema.parse(parseJson(rawBody(request)));
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof z.ZodError) {
    const fields = [...new Set(error.issues.map((issue) => issue.path.join('.') || 'body'))].join(', ');
    return new AppError(400, 'invalid_request', `Check these fields: ${fields}.`);
  }
  if (error instanceof ProviderError) {
    return new AppError(
      503,
      `provider_${error.kind}`,
      'The cluster could not do this just now.',
      error.kind !== 'invalid' && error.kind !== 'forbidden',
    );
  }
  // Fastify's own refusals, such as a body that is too large or of the wrong type.
  const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 500;
  if (status === 413) return new AppError(413, 'too_large', 'The body is too large.');
  if (status === 415) return new AppError(415, 'unsupported_media_type', 'Send application/json.');
  if (status >= 400 && status < 500) return new AppError(status, 'bad_request', 'The request could not be read.');
  return new AppError(500, 'internal_error', 'Something went wrong here. The correlation id finds it in the log.');
}
