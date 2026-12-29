import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import {
  batchView,
  jobDetail,
  meResponse,
  publicResults,
  reposResponse,
  sessionView,
  statusResponse,
  type BatchView,
  type ErrorBody,
  type PatchView,
  type RepoView,
  type SessionView,
} from '@midstep/contract';
import { makeLocalLink } from '../src/auth/auth.ts';
import { Repos } from '../src/domain/repos.ts';
import { GitHubError } from '../src/github/client.ts';
import { Harness, OWNER, REPO, SHA } from './harness.ts';

let h: Harness;
afterEach(() => h.stop());
const code = (response: { json: () => unknown }) => (response.json() as ErrorBody).error.code;

describe('sign-in', () => {
  test('gives an owner a session, and the cookie is not what is stored', async () => {
    h = await Harness.start();
    await h.signIn();
    expect(meResponse.parse((await h.get('/api/me')).json()).user).toMatchObject({ login: 'owner', kind: 'github' });
    const [, token] = h.cookie.split('=');
    expect(JSON.stringify(h.db.prepare('SELECT * FROM web_sessions').all())).not.toContain(token);
    expect(h.identity.exchanged[0]!.verifier.length).toBeGreaterThanOrEqual(43);
  });

  test('refuses people who are not on the list, and ends sessions of people taken off it', async () => {
    h = await Harness.start();
    h.identity.who = { githubUserId: OWNER + 1, login: 'stranger' };
    await expect(h.signIn()).rejects.toThrow('sign-in=not_an_owner');
    h.identity.who = { githubUserId: OWNER, login: 'owner' };
    await h.signIn();
    (h.config.github as { ownerIds: readonly number[] }).ownerIds = [1];
    expect((await h.get('/api/me')).statusCode).toBe(401);
  });

  test('a sign-in begun in another browser, repeated, or too old is refused', async () => {
    h = await Harness.start();
    const begin = async () => {
      const response = await h.app.inject('/auth/github/start');
      return new URL(response.headers.location as string).searchParams.get('state')!;
    };
    const finish = async (state: string, cookie: string) =>
      (await h.app.inject({ url: `/auth/github/callback?code=x&state=${state}`, headers: { cookie } })).headers.location;
    const mine = await begin();
    const theirs = await begin();
    expect(await finish(theirs, `midstep_state=${mine}`)).toBe('/app?sign-in=sign_in_expired');
    expect(await finish(mine, '')).toBe('/app?sign-in=sign_in_expired');
    expect(await finish(mine, `midstep_state=${mine}`)).toBe('/app');
    expect(await finish(mine, `midstep_state=${mine}`)).toBe('/app?sign-in=sign_in_expired');
    h.clock.advance(6 * 60_000);
    expect(await finish(theirs, `midstep_state=${theirs}`)).toBe('/app?sign-in=sign_in_expired');
    expect((await h.app.inject('/auth/github/callback?error=access_denied')).headers.location).toBe('/app?sign-in=sign_in_canceled');
  });

  test('sessions end after eight hours and at sign-out', async () => {
    h = await Harness.start();
    await h.signIn();
    h.clock.advance(8 * 3_600_000 + 1);
    expect((await h.get('/api/me')).statusCode).toBe(401);
    await h.signIn();
    expect((await h.write('POST', '/api/logout')).statusCode).toBe(204);
    expect((await h.get('/api/me')).statusCode).toBe(401);
  });

  test('a local link works once, and only where local sign-in is on', async () => {
    h = await Harness.start({ env: { MIDSTEP_LOCAL_LOGIN: 'true' } });
    const path = new URL(makeLocalLink(h.db, h.clock, h.config));
    expect((await h.app.inject(path.pathname + path.search)).headers.location).toBe('/app');
    expect(code(await h.app.inject(path.pathname + path.search))).toBe('link_expired');
    expect((await h.app.inject('/auth/local')).statusCode).toBe(400);
  });

  test('cookies on https are locked to the host', async () => {
    h = await Harness.start({ env: { MIDSTEP_PUBLIC_ORIGIN: 'https://midstep.example' } });
    const response = await h.app.inject('/auth/github/start');
    expect(response.headers['set-cookie']).toMatch(/^__Host-midstep-state=.*Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(response.headers['strict-transport-security']).toBeDefined();
  });
});

describe('access', () => {
  test('every private route refuses somebody who is not signed in', async () => {
    h = await Harness.start();
    const routes: ['GET' | 'POST' | 'PATCH' | 'DELETE', string][] = [
      ['GET', '/api/me'],
      ['GET', '/api/overview'],
      ['GET', '/api/runs'],
      ['GET', '/api/runs/1-1/jobs'],
      ['GET', '/api/points'],
      ['GET', '/api/cluster'],
      ['GET', '/api/jobs/job_x/patches/pat_x'],
      ['GET', '/api/jobs/job_x'],
      ['GET', '/api/replays/rep_x'],
      ['GET', '/api/sessions/ses_x'],
      ['GET', '/api/repos'],
      ['POST', '/api/logout'],
      ['POST', '/api/jobs/job_x/steps/step_x/inspect'],
      ['POST', '/api/jobs/job_x/steps/step_x/replays'],
      ['POST', '/api/jobs/job_x/patches'],
      ['POST', '/api/jobs/job_x/publish'],
      ['DELETE', '/api/jobs/job_x/publish'],
      ['POST', '/api/replays/rep_x/cancel'],
      ['POST', '/api/sessions/ses_x/close'],
      ['POST', '/api/sessions/ses_x/probe'],
      ['POST', '/api/sessions/ses_x/terminal-ticket'],
      ['POST', '/api/repos'],
      ['PATCH', '/api/repos/repo_x'],
    ];
    for (const [method, url] of routes) {
      const response = await h.app.inject({ method, url });
      expect([method, url, response.statusCode, code(response)]).toEqual([method, url, 401, 'signed_out']);
    }
  });

  test('a write needs our origin and the token of the session', async () => {
    h = await Harness.start();
    await h.signIn();
    for (const headers of [{ origin: 'https://evil.example' }, { origin: '' }, { 'x-midstep-csrf': 'wrong' }, { 'x-midstep-csrf': '' }]) {
      expect(code(await h.write('POST', '/api/repos', {}, headers))).toBe('csrf');
    }
    expect(h.count(`SELECT COUNT(*) AS n FROM audit_events WHERE action = 'csrf' AND outcome = 'denied'`)).toBe(4);
  });

  test('another owner’s run looks exactly like one that does not exist', async () => {
    h = await Harness.start({ env: { MIDSTEP_OWNER_GITHUB_IDS: `${OWNER},7` } });
    const { job, failed } = await h.failedJob();
    const asked = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    h.identity.who = { githubUserId: 7, login: 'second' };
    await h.signIn();
    const body = async (url: string) => {
      const response = await h.get(url);
      const { error } = response.json<ErrorBody>();
      return [response.statusCode, error.code, error.message];
    };
    expect(await body(`/api/jobs/${job.id}`)).toEqual(await body('/api/jobs/job_000000000000000000000000'));
    expect((await h.get(`/api/replays/${asked.json<BatchView>().id}`)).statusCode).toBe(404);
    expect((await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).statusCode).toBe(404);
  });
});

describe('answers', () => {
  test('fit the contract the web app reads', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    const batch = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 2 });
    const session = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
    await h.rounds();
    const read = async (url: string) => (await h.get(url)).json<unknown>();
    const answers = [
      [batchView, await read(`/api/replays/${batch.json<BatchView>().id}`)],
      [sessionView, await read(`/api/sessions/${session.json<SessionView>().id}`)],
      [jobDetail, await read(`/api/jobs/${job.id}`)],
      [reposResponse, await read('/api/repos')],
      [statusResponse, await read('/api/status')],
      [publicResults, await read('/api/public/results')],
    ] as const;
    for (const [shape, answer] of answers) expect(shape.safeParse(answer).error).toBeUndefined();
  });

  test('never carry an id of the cluster', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
    await h.rounds(1);
    const ids = (h.db.prepare('SELECT provider_id AS id FROM resources').all() as { id: string }[]).map((row) => row.id);
    expect(ids.length).toBeGreaterThan(5);
    const seen = (await h.get(`/api/jobs/${job.id}`)).body + (await h.app.inject('/api/status')).body;
    for (const id of ids) expect(seen).not.toContain(id);
  });

  test('errors have one shape, and headers are strict everywhere', async () => {
    h = await Harness.start();
    const missing = await h.app.inject('/api/nothing');
    expect(missing.json()).toEqual({
      error: { code: 'not_found', message: expect.any(String), correlationId: missing.headers['x-correlation-id'], retryable: false },
    });
    expect(missing.headers).toMatchObject({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' });
    expect(missing.headers['content-security-policy']).toContain("default-src 'none'");
    expect(missing.headers['content-security-policy']).not.toContain('unsafe');
    expect(missing.headers['access-control-allow-origin']).toBeUndefined();
    await h.signIn();
    expect(code(await h.write('POST', '/api/repos', { fullName: 'x' }))).toBe('invalid_request');
    expect((await h.write('POST', '/api/repos', 'x'.repeat(70_000))).statusCode).toBe(413);
    const xml = await h.write('POST', '/api/repos', {}, { 'content-type': 'text/xml' });
    expect(xml.statusCode).toBe(415);
  });

  test('too many requests are turned away', async () => {
    h = await Harness.start();
    const statuses = await Promise.all(Array.from({ length: 25 }, async () => (await h.app.inject('/auth/github/start')).statusCode));
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);
  });
});

describe('webhooks', () => {
  const queued = () => ({ action: 'queued', workflow_job: h.workflowJob() });

  test('are refused without a genuine signature over the exact bytes', async () => {
    h = await Harness.start();
    await h.enroll();
    for (const signature of ['', 'sha256=', `sha256=${'0'.repeat(64)}`, 'sha1=abc']) {
      expect((await h.webhook('workflow_job', queued(), { signature })).statusCode).toBe(401);
    }
    expect(h.count('SELECT COUNT(*) AS n FROM webhook_deliveries')).toBe(0);
  });

  test('sent twice are handled once, and one id with two bodies is refused', async () => {
    h = await Harness.start();
    await h.enroll();
    expect((await h.webhook('workflow_job', queued(), { delivery: 'delivery-same' })).json()).toEqual({ outcome: 'accepted' });
    expect((await h.webhook('workflow_job', queued(), { delivery: 'delivery-same' })).json()).toEqual({ outcome: 'duplicate' });
    const other = await h.webhook('workflow_job', { ...queued(), action: 'completed' }, { delivery: 'delivery-same' });
    expect(other.statusCode).toBe(409);
    // The same event under a new id, as when somebody presses Redeliver, does not make a second job either.
    await h.webhook('workflow_job', queued());
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  test('that were given up on are worked on again when GitHub sends them again', async () => {
    h = await Harness.start();
    await h.enroll();
    h.github.failure = new GitHubError(503, null);
    await h.webhook('workflow_job', queued(), { delivery: 'delivery-again' });
    for (let i = 0; i < 8; i += 1) {
      await h.rounds(1);
      h.clock.advance(10 * 60_000);
    }
    expect(h.db.prepare('SELECT state, outcome FROM webhook_deliveries').get()).toEqual({ state: 'failed', outcome: 'github_503' });
    h.github.failure = null;
    // The same id, as when somebody presses Redeliver on GitHub.
    expect((await h.webhook('workflow_job', queued(), { delivery: 'delivery-again' })).json()).toEqual({ outcome: 'accepted' });
    expect((await h.webhook('workflow_job', queued(), { delivery: 'delivery-again' })).json()).toEqual({ outcome: 'duplicate' });
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  test('in the wrong order still end in the right place', async () => {
    h = await Harness.start();
    await h.enroll();
    await h.webhook('workflow_job', {
      action: 'completed',
      workflow_job: h.workflowJob({ conclusion: 'success', runner_name: 'other', runner_id: 3 }),
    });
    await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ runner_name: 'other', runner_id: 3 }) });
    await h.webhook('workflow_job', queued());
    await h.rounds(2);
    expect(h.job().state).toBe('passed');
    expect(h.github.runners).toEqual([]);
  });

  test('ask for a machine only when GitHub itself says the run is trusted', async () => {
    h = await Harness.start();
    await h.enroll();
    const wrong = [
      { event: 'pull_request' },
      { event: 'pull_request_target' },
      { event: 'workflow_run' },
      { path: '.github/workflows/other.yml' },
      { headBranch: 'feature' },
      { headRepositoryId: 5 },
      { headSha: 'c'.repeat(40) },
    ];
    const good = h.github.run_;
    for (const change of wrong) {
      h.github.run_ = { ...good, ...change };
      await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 100 + wrong.indexOf(change) }) });
      // GitHub is asked when the event is worked on, not when it comes in.
      await h.rounds(1);
    }
    h.github.run_ = good;
    await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ id: 200, labels: ['ubuntu-latest'] }) });
    await h.webhook('workflow_job', { ...queued(), installation: { id: 5 } });
    await h.webhook('workflow_job', { ...queued(), repository: { id: 5, full_name: REPO.name } });
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(0);
    const outcomes = h.db.prepare('SELECT state, outcome FROM webhook_deliveries ORDER BY rowid').all() as {
      state: string;
      outcome: string;
    }[];
    expect(outcomes.map((o) => o.outcome)).toEqual([
      'untrusted_event',
      'untrusted_event',
      'untrusted_event',
      'untrusted_workflow',
      'untrusted_ref',
      'outside_repository',
      'sha_mismatch',
      'labels',
      'installation_mismatch',
      'not_enrolled',
    ]);
  });

  test('an outside job that takes our runner loses the machine, and the trusted job gets another', async () => {
    h = await Harness.start();
    await h.enroll();
    await h.webhook('workflow_job', queued());
    await h.rounds(2);
    const { runner_name, machine_id } = h.job();
    h.github.run_ = { ...h.github.run_, event: 'pull_request', headRepositoryId: 666 };
    await h.webhook('workflow_job', { action: 'in_progress', workflow_job: h.workflowJob({ id: 77, runner_name, runner_id: 500 }) });
    await h.rounds(1);
    expect(h.db.prepare('SELECT outcome FROM webhook_deliveries ORDER BY rowid DESC').get()).toEqual({
      outcome: 'evicted:outside_repository',
    });
    h.clock.advance(5000);
    await h.rounds(4);
    expect((await h.port.inventory()).map((thing) => thing.id)).not.toContain(machine_id);
    expect(h.job()).toMatchObject({ github_job_id: 9001, state: 'provisioning' });
    expect(h.job().machine_id).not.toBe(machine_id);
    expect(h.github.runners).toHaveLength(2);
  });

  test('wait and are tried again while GitHub is down', async () => {
    h = await Harness.start();
    await h.enroll();
    h.github.failure = new GitHubError(503, null);
    await h.webhook('workflow_job', queued());
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(0);
    h.github.failure = null;
    h.clock.advance(5000);
    await h.rounds(1);
    expect(h.count('SELECT COUNT(*) AS n FROM jobs')).toBe(1);
  });

  test('of other kinds, or not in the expected form, change nothing', async () => {
    h = await Harness.start();
    expect((await h.webhook('ping', { zen: 'x' })).json()).toEqual({ outcome: 'pong' });
    expect((await h.webhook('push', {})).json()).toEqual({ outcome: 'ignored' });
    expect((await h.webhook('workflow_job', { action: 'queued', workflow_job: {} })).statusCode).toBe(400);
  });
});

describe('the broker channel', () => {
  const body = { op: 'poll', machine: 'mch_x', labelRole: 'original', barrier: 'bar_x', nonce: 'nonce-0000000000000001' };
  const path = '/internal/checkpoint';

  test('takes a signed request once, soon after it was made', async () => {
    h = await Harness.start();
    expect((await h.broker(path, body)).json()).toEqual({ verdict: 'hold', reason: 'unknown_machine' });
    expect((await h.broker(path, body, { secret: 'another-secret-another-secret-000000' })).statusCode).toBe(401);
    expect((await h.broker(path, body, { sentBody: JSON.stringify({ ...body, machine: 'mch_y' }) })).statusCode).toBe(401);
    for (const drift of [-61_000, 61_000]) {
      expect((await h.broker(path, body, { timestamp: String(h.clock.now() + drift) })).statusCode).toBe(401);
    }
    const nonce = 'used-once-used-once-used';
    expect((await h.broker(path, body, { nonce })).statusCode).toBe(200);
    expect((await h.broker(path, body, { nonce })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'POST', url: path, payload: body })).statusCode).toBe(401);
  });

  test('a signature for one path does not open another', async () => {
    h = await Harness.start();
    const signed = await h.broker('/internal/job-event', { machine: 'mch_x', labelRole: 'fork', event: 'job-started' });
    expect(signed.json()).toEqual({ verdict: 'hold', reason: 'not_original' });
  });
});

describe('repositories', () => {
  test('are enrolled when GitHub agrees that they are what the owner said', async () => {
    h = await Harness.start();
    await h.signIn();
    const input = (extra: object) => ({
      githubRepoId: REPO.id,
      installationId: REPO.installation,
      fullName: REPO.name,
      trustedRef: 'refs/heads/main',
      trustedWorkflow: '.github/workflows/ci.yml',
      confirmsNoSecrets: true,
      ...extra,
    });
    const post = async (extra: object) => (await h.write('POST', '/api/repos', input(extra))).json<RepoView>();
    expect(await post({ fullName: 'owner/renamed', githubRepoId: 2 })).toMatchObject({
      eligibility: 'blocked',
      eligibilityReason: 'repository_mismatch',
    });
    expect(await post({ fullName: 'owner/none', githubRepoId: 3, installationId: null })).toMatchObject({ eligibility: 'pending' });
    expect(await post({})).toMatchObject({ eligibility: 'eligible', policyVersion: 1 });
    expect(code(await h.write('POST', '/api/repos', input({})))).toBe('already_enrolled');
    for (const extra of [
      { confirmsNoSecrets: false },
      { trustedRef: 'refs/pull/1/merge' },
      { trustedWorkflow: '../x.yml' },
      { extra: 1 },
    ]) {
      expect(code(await h.write('POST', '/api/repos', input(extra)))).toBe('invalid_request');
    }
  });

  test('enrolled on the server are there for its owners, once they have signed in', async () => {
    h = await Harness.start();
    const input = {
      githubRepoId: REPO.id,
      installationId: REPO.installation,
      fullName: REPO.name,
      trustedRef: 'refs/heads/main',
      trustedWorkflow: '.github/workflows/ci.yml',
      captureMode: 'rolling' as const,
      retentionHours: 24,
      confirmsNoSecrets: true as const,
    };
    const repos = new Repos(h.db, h.clock, h.github);
    expect(await repos.enrollOnServer([OWNER, OWNER + 1], input)).toMatchObject({ eligibility: 'eligible' });
    // Once more changes what is trusted. Another repository cannot take the name.
    const other = { ...input, trustedWorkflow: '.github/workflows/other.yml', retentionHours: 1 };
    expect(await repos.enrollOnServer([OWNER], other)).toMatchObject({
      trusted_workflow: '.github/workflows/other.yml',
      retention_hours: 1,
      policy_version: 2,
    });
    await expect(repos.enrollOnServer([OWNER], { ...input, githubRepoId: 5 })).rejects.toMatchObject({ code: 'already_enrolled' });
    expect(h.count('SELECT COUNT(*) AS n FROM repos')).toBe(1);
    expect(h.db.prepare(`SELECT actor, outcome FROM audit_events WHERE action = 'repo.enroll'`).all()).toEqual([
      { actor: 'server', outcome: 'allowed' },
    ]);
    expect((await h.get('/api/repos')).statusCode).toBe(401);
    await h.signIn();
    expect((await h.get('/api/repos')).json<{ repos: RepoView[] }>().repos.map((r) => r.fullName)).toEqual([REPO.name]);
  });

  test('settings changed in two tabs do not undo each other', async () => {
    h = await Harness.start();
    const repo = await h.enroll();
    const change = { captureMode: 'failure-only', retentionHours: 4, policyVersion: 1 };
    expect((await h.write('PATCH', `/api/repos/${repo.id}`, change)).json()).toMatchObject({
      captureMode: 'failure-only',
      policyVersion: 2,
    });
    expect(code(await h.write('PATCH', `/api/repos/${repo.id}`, change))).toBe('policy_changed');
  });
});

describe('patches', () => {
  const target = 'd'.repeat(40);
  const good = 'diff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n';

  test('that pass the check are applied in the fork before the step', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.github.diffText = good;
    const patch = (await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: target })).json<PatchView>();
    expect(patch).toMatchObject({ status: 'accepted', sourceSha: SHA, files: ['src/a.js'], reasons: [] });
    h.replayResults.push({ exit: 0 });
    const asked = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1, patchId: patch.id });
    await h.rounds();
    expect(h.commands().find((c) => c.startsWith('midstep-replay'))).toMatch(/--patch /);
    const batch = (await h.get(`/api/replays/${asked.json<BatchView>().id}`)).json<BatchView>();
    expect([batch.counts.passed, batch.patch?.files]).toEqual([1, ['src/a.js']]);
  });

  test('that fail it are kept as reasons only, and cannot be used', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.github.diffText = good.replaceAll('src/a.js', 'package.json') + `+ghp_${'a'.repeat(36)}\n`;
    const patch = (await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: target })).json<PatchView>();
    expect(patch.reasons.map((r) => r.code)).toEqual(['secret_content', 'dependencies']);
    expect(h.db.prepare('SELECT diff FROM patches').get()).toEqual({ diff: null });
    const refused = await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1, patchId: patch.id });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    h.github.position_ = () => 'behind';
    expect(code(await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: target }))).toBe('untrusted_commit');
  });

  test.each([
    ['identical', SHA, 'the commit of the job itself'],
    ['behind', target, 'older than the commit of the job'],
    ['diverged', target, 'no longer part of the branch'],
  ] as const)('to a commit that is not later (%s) are refused with the reason, not called empty', async (position, sha, words) => {
    h = await Harness.start();
    const { job } = await h.failedJob();
    h.github.position_ = (_, head) => (head === 'main' ? 'ahead' : position);
    const answer = await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: sha });
    expect(answer.statusCode).toBe(409);
    expect(answer.json<ErrorBody>().error).toMatchObject({ code: 'commit_not_later', message: expect.stringContaining(words) });
  });
});

describe('the public side', () => {
  test('shows a run only after its owner publishes it, without names, logs or ids', async () => {
    h = await Harness.start();
    const { job, failed } = await h.failedJob();
    h.replayResults.push({ exit: 1, output: 'private output' });
    await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 });
    await h.rounds();
    const runs = async () => publicResults.parse((await h.app.inject('/api/public/results')).json()).runs;
    expect(await runs()).toEqual([]);
    expect((await h.write('POST', `/api/jobs/${job.id}/publish`)).statusCode).toBe(200);
    const [run] = await runs();
    expect(run).toMatchObject({ outcome: 'failed', replays: [{ stepOrdinal: 2, counts: { completed: 1, commandFailed: 1 } }] });
    expect(JSON.stringify(run)).not.toMatch(/private output|mch_|pnt_|"name"/);
    // What is written down stays. Whether a copy could still be started is looked up each time.
    const kept = async () => publicResults.parse((await h.app.inject('/api/public/results')).json()).kept;
    const until = run!.steps.flatMap((step) => step.points.flatMap((point) => point.expiresAt ?? [])).sort()[0];
    const usable = h.db.prepare(`SELECT count(*) AS n FROM points WHERE state = 'ready' AND barrier_confirmed = 1`).get() as { n: number };
    expect(usable.n).toBeGreaterThan(0);
    expect(await kept()).toEqual([{ runId: job.id, points: usable.n, until }]);
    h.db.prepare('UPDATE points SET expires_at = ?').run(h.clock.now());
    expect(await kept()).toEqual([]);
    expect(await runs()).toEqual([run]);
    expect((await h.write('DELETE', `/api/jobs/${job.id}/publish`)).statusCode).toBe(204);
    expect(await runs()).toEqual([]);
  });

  test('says that nothing was measured, and does not show a report it cannot read', async () => {
    const results = mkdtempSync(join(tmpdir(), 'midstep-results-'));
    h = await Harness.start({ env: { MIDSTEP_RESULTS_DIR: results } });
    const report = async () => publicResults.parse((await h.app.inject('/api/public/results')).json()).report;
    expect(await report()).toMatchObject({ mode: 'none', stats: [], notMeasured: expect.stringContaining('No live run') });
    writeFileSync(join(results, 'summary.json'), '{"schema":"midstep.evidence.v1","stats":[{"metric":"made up"}]}');
    expect(await report()).toMatchObject({ mode: 'none', stats: [], notMeasured: expect.stringContaining('could not be read') });
    mkdirSync(join(results, 'github'));
    writeFileSync(join(results, 'github/walkthrough.json'), '{"schema":"midstep.walkthrough.v1","scenes":{"made.up":"x"}}');
    const all = publicResults.parse((await h.app.inject('/api/public/results')).json());
    expect(all).toMatchObject({ github: null, walkthrough: null, comparison: null, runs: [], kept: [] });
    rmSync(results, { recursive: true });
  });
});

describe('the terminal', () => {
  const ready = async (opened: Promise<void> = Promise.resolve()) => {
    const written: string[] = [];
    const closed: true[] = [];
    let end: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    let print: (text: string) => void = () => undefined;
    h = await Harness.start({
      wrapPort: (port) => ({
        ...port,
        openTerminal: async () => {
          await opened;
          return {
            output: (async function* () {
              yield new TextEncoder().encode('$ ');
              for (;;) {
                const next = await Promise.race([ended, new Promise<string>((resolve) => (print = resolve))]);
                if (next === undefined) return;
                yield new TextEncoder().encode(next);
              }
            })(),
            write: async (bytes: Uint8Array) => void written.push(Harness.text(bytes)),
            resize: async () => undefined,
            close: async () => {
              closed.push(true);
              end();
            },
          };
        },
      }),
    });
    const { job, failed } = await h.failedJob();
    const id = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).json<SessionView>().id;
    await h.runtime.tick();
    await h.runtime.idle();
    await h.app.listen({ port: 0, host: '127.0.0.1' });
    const ticket = async () => (await h.write('POST', `/api/sessions/${id}/terminal-ticket`)).json<{ ticket: string }>().ticket;
    const open = (protocols: string[], headers: Record<string, string> = {}) =>
      new WebSocket(`ws://127.0.0.1:${(h.app.server.address() as AddressInfo).port}/api/sessions/${id}/terminal`, protocols, {
        headers: { origin: h.config.publicOrigin, cookie: h.cookie, ...headers },
      });
    const outcome = (ws: WebSocket) =>
      new Promise<string>((resolve) => {
        ws.on('open', () => resolve('open'));
        ws.on('unexpected-response', (_request, response) => {
          resolve(String(response.statusCode));
          ws.terminate();
        });
        ws.on('error', () => undefined);
      });
    return { id, ticket, open, outcome, written, closed, print: (text: string) => print(text) };
  };

  test('opens once for a ticket, from our page, with the cookie', async () => {
    const t = await ready();
    const first = await t.ticket();
    expect(await t.outcome(t.open(['midstep.terminal', first], { origin: 'https://evil.example' }))).toBe('403');
    expect(await t.outcome(t.open(['midstep.terminal', first], { cookie: '' }))).toBe('401');
    expect(await t.outcome(t.open(['midstep.terminal']))).toBe('400');
    const ws = t.open(['midstep.terminal', first]);
    const chunk = new Promise<string>((resolve) => ws.on('message', (data: Buffer) => resolve(data.toString())));
    expect(await t.outcome(ws)).toBe('open');
    expect(await chunk).toBe('$ ');
    ws.send(Buffer.from('ls\n'));
    await expect.poll(() => t.written).toEqual(['ls\n']);
    expect(await t.outcome(t.open(['midstep.terminal', first]))).toBe('403');
    const closed = new Promise<number>((resolve) => ws.on('close', resolve));
    await h.write('POST', `/api/sessions/${t.id}/close`);
    expect(await closed).toBe(1000);
  });

  test('what is typed before the cluster has opened the terminal is not lost, and neither is leaving', async () => {
    let opens: () => void = () => undefined;
    const t = await ready(new Promise<void>((resolve) => (opens = resolve)));
    const ws = t.open(['midstep.terminal', await t.ticket()]);
    expect(await t.outcome(ws)).toBe('open');
    ws.send(Buffer.from('hostname\n'));
    ws.close(1000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(t.written).toEqual([]);
    opens();
    await expect.poll(() => t.written).toEqual(['hostname\n']);
    await expect.poll(() => t.closed.length).toBeGreaterThan(0);
  });

  test('stays open while something is printed, and closes two minutes after the last sign of life', async () => {
    const t = await ready();
    const ws = t.open(['midstep.terminal', await t.ticket()]);
    let seen = '';
    ws.on('message', (data: Buffer) => (seen += data.toString()));
    const closed = new Promise<string>((resolve) => ws.on('close', (_code, why) => resolve(why.toString())));
    await expect.poll(() => seen).toBe('$ ');
    for (const line of ['one', 'two', 'three']) {
      h.clock.advance(90_000);
      t.print(line);
      await expect.poll(() => seen).toContain(line);
    }
    // Longer than the pause between two looks at the clock.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(ws.readyState).toBe(ws.OPEN);
    h.clock.advance(121_000);
    expect(await closed).toBe('idle');
  });

  test('a ticket goes stale', async () => {
    const t = await ready();
    const ticket = await t.ticket();
    h.clock.advance(61_000);
    expect(await t.outcome(t.open(['midstep.terminal', ticket]))).toBe('403');
  });
});
