import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttemptState } from '@midstep/contract';
import { summarize, together, verdict } from '@midstep/contract/outcome';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/open.ts';
import { transition } from '../src/domain/core.ts';
import { describe as summary, nearestRank } from '../src/evidence/stats.ts';
import { countAttempts } from '../src/replay/outcome.ts';
import { checkPatch } from '../src/replay/patch.ts';
import { roomMaker, type PolicyPoint } from '../src/retention/policy.ts';

describe('configuration', () => {
  const approved = { LIVE_INFRA_APPROVED: 'true', LIVE_INFRA_TARGET: 'api.example', VIRTAX_API: 'api.example', VIRTAX_API_KEY: 'k' };

  test('nothing is approved unless every part of the approval is there', () => {
    const state = (env: Record<string, string>) => {
      const { infra } = loadConfig(env);
      return infra.state === 'locked' ? infra.code : infra.endpoint;
    };
    expect(state({})).toBe('infra_not_approved');
    // Having credentials is not permission to use them.
    expect(state({ VIRTAX_API: 'api.example', VIRTAX_API_KEY: 'k' })).toBe('infra_not_approved');
    expect(state({ LIVE_INFRA_APPROVED: 'true' })).toBe('infra_not_configured');
    expect(state({ ...approved, LIVE_INFRA_TARGET: 'other.example' })).toBe('infra_target_mismatch');
    expect(state(approved)).toBe('api.example');
  });

  test('refuses settings that would be unsafe, and never quotes a value', () => {
    const refused = (env: Record<string, string>) => {
      try {
        loadConfig(env);
        return 'accepted';
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(refused({ MIDSTEP_PUBLIC_ORIGIN: 'http://midstep.example' })).toMatch(/https/);
    expect(refused({ MIDSTEP_LOCAL_LOGIN: 'true', MIDSTEP_HOST: '0.0.0.0' })).toMatch(/loopback/);
    expect(refused({ MIDSTEP_LOCAL_LOGIN: 'true', MIDSTEP_TRUST_PROXY: 'true' })).toMatch(/loopback/);
    for (const api of ['10.0.0.5:7400', 'http://10.0.0.5', 'https://api.example/v1'])
      expect(refused({ VIRTAX_API: api })).toMatch(/^VIRTAX_API is an address/);
    expect(refused({ VIRTAX_API: 'https://api.example' })).toBe('accepted');
    expect(refused({ GITHUB_WEBHOOK_SECRET: 'short-secret' })).toMatch(/^GITHUB_WEBHOOK_SECRET must be at least 32/);
    expect(refused({ GITHUB_OAUTH_CLIENT_ID: 'a', GITHUB_OAUTH_CLIENT_SECRET: 'b' })).toMatch(/names nobody/);
    expect(refused({ MIDSTEP_PORT: 'hunter2' })).not.toContain('hunter2');
  });
});

describe('the database', () => {
  test('opens again with what was in it, and refuses migrations that changed or that it does not know', () => {
    const dir = mkdtempSync(join(tmpdir(), 'midstep-db-'));
    const path = join(dir, 'a.db');
    const migration = join(dir, '0001_a.sql');
    writeFileSync(migration, 'CREATE TABLE t (x INTEGER) STRICT;');
    const first = openDatabase(path, dir);
    first.prepare('INSERT INTO t VALUES (7)').run();
    first.close();
    const again = openDatabase(path, dir);
    expect(again.prepare('SELECT x FROM t').all()).toEqual([{ x: 7 }]);
    again.close();
    writeFileSync(migration, 'CREATE TABLE t (x TEXT) STRICT;');
    expect(() => openDatabase(path, dir)).toThrow(/changed after it was applied/);
    rmSync(migration);
    expect(() => openDatabase(path, dir)).toThrow(/does not know/);
    rmSync(dir, { recursive: true });
  });

  test('states move only along the allowed lines', () => {
    const db = openDatabase(':memory:');
    db.exec(`INSERT INTO repos (id, github_repo_id, full_name, trusted_ref, trusted_workflow, eligibility, capture_mode, retention_hours, created_at, updated_at)
             VALUES ('repo_a', 1, 'a/b', 'refs/heads/main', '.github/workflows/a.yml', 'eligible', 'rolling', 1, 0, 0);
             INSERT INTO jobs (id, repo_id, source, github_job_id, run_attempt, name, state, requested_mode, effective_mode, queued_at)
             VALUES ('job_a', 'repo_a', 'github', 1, 1, 'x', 'queued', 'rolling', 'rolling', 0)`);
    transition(db, 'job', 'job_a', 'canceled', { finished_at: 1 });
    expect(() => transition(db, 'job', 'job_a', 'running')).toThrow();
    expect(db.prepare('SELECT state FROM jobs').get()).toEqual({ state: 'canceled' });
    db.close();
  });
});

describe('a patch', () => {
  const diff = (path: string, { header = '', body = '@@ -1 +1 @@\n-a\n+b\n', from = path } = {}) =>
    `diff --git a/${from} b/${path}\n${header}index 1..2 100644\n--- a/${from}\n+++ b/${path}\n${body}`;
  const codes = (text: string) => [...new Set(checkPatch(text).reasons.map((r) => r.code))];

  test('of ordinary source is accepted, new and deleted files too', () => {
    expect(checkPatch(diff('src/a.js') + diff('src/b/c.test.ts'))).toEqual({ files: ['src/a.js', 'src/b/c.test.ts'], reasons: [] });
    expect(codes(diff('src/environment.js') + diff('src/keys.pem.js'))).toEqual([]);
    expect(codes('diff --git a/x.js b/x.js\nnew file mode 100644\nindex 0..1\n--- /dev/null\n+++ b/x.js\n@@ -0,0 +1 @@\n+a\n')).toEqual([]);
  });

  test.each([
    ['.github/workflows/ci.yml', 'workflow'],
    ['package.json', 'dependencies'],
    ['sub/dir/pnpm-lock.yaml', 'dependencies'],
    ['requirements-dev.txt', 'dependencies'],
    ['Dockerfile', 'environment'],
    ['db/migrations/001.sql', 'migration'],
    ['web/dist/app.js', 'generated'],
    ['.env.local', 'secret_file'],
    ['certs/server.pem', 'secret_file'],
    ['.env.d/values.js', 'secret_file'],
    ['.ssh/id_ed25519', 'secret_file'],
    ['web/.npmrc', 'secret_file'],
    ['../outside.js', 'path'],
    ['a//b.js', 'path'],
  ])('that touches %s is refused: %s', (path, code) => {
    expect(codes(diff(path))).toContain(code);
  });

  test('that does more than change text is refused', () => {
    expect(codes('')).toEqual(['empty']);
    expect(codes('hello')).toContain('malformed');
    expect(codes(diff('b.js', { from: 'a.js' }))).toContain('rename');
    expect(codes(diff('a.sh', { header: 'old mode 100644\nnew mode 100755\n' }))).toContain('mode');
    expect(codes('diff --git a/l b/l\nnew file mode 120000\nindex 0..1\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc/passwd\n')).toContain(
      'link',
    );
    expect(codes('diff --git a/a.png b/a.png\nindex 1..2 100644\nGIT binary patch\nliteral 1\n')).toContain('binary');
    expect(codes('diff --git "a/a b" "b/a b"\n')).toContain('unsupported_path');
    expect(codes(diff('a.js', { body: `@@ -1 +1 @@\n+-----BEGIN RSA PRIVATE KEY-----\n` }))).toContain('secret_content');
    expect(codes(diff('a.js', { body: `@@ -1 +1 @@\n+${'x'.repeat(300_000)}\n` }))).toEqual(['too_large']);
    expect(codes(Array.from({ length: 51 }, (_, i) => diff(`f${i}.js`)).join(''))).toEqual(['too_many_files']);
  });

  test('with a path made to be slow is read at once', () => {
    // Each slash used to start another search to the end of the path.
    const path = `${'a/'.repeat(60_000)}x`;
    const began = performance.now();
    expect(checkPatch(`diff --git a/${path} b/${path}\nnew file mode 100644\n`).reasons).toEqual([]);
    expect(performance.now() - began).toBeLessThan(500);
  });

  test('cannot hide a second file behind a header that names another', () => {
    const lying =
      'diff --git a/ok.js b/ok.js\nindex 1..2 100644\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-a\n+b\n';
    expect(codes(lying)).toContain('rename');
  });
});

test('the outcome of a batch is said in words that fit its size', () => {
  const said = (...states: ('passed' | 'command_failed' | 'timed_out')[]) =>
    summarize(countAttempts(states.map((state) => ({ state, launched: true }))));
  expect(said('command_failed')).toBe('The failure was reproduced in the only completed replay.');
  expect(said('passed')).toBe('The step passed in the only completed replay.');
  expect(said('command_failed', 'command_failed')).toBe('The failure was reproduced in both completed replays.');
  expect(said('passed', 'passed', 'passed')).toBe('The step passed in all 3 completed replays.');
  expect(said('command_failed', 'timed_out')).toBe('The failure was reproduced in the only completed replay. 2 requested: 1 timed out.');
  expect(said('timed_out')).toBe('No replay has completed. 1 requested: 1 timed out.');
  // Several batches read as one, with nothing lost.
  const of = (state: 'passed' | 'command_failed' | 'timed_out') => countAttempts([{ state, launched: true }]);
  expect(summarize(together([of('command_failed'), of('timed_out'), of('command_failed')]))).toBe(
    'The failure was reproduced in both completed replays. 3 requested: 1 timed out.',
  );
});

test('what attempts say about the code is told apart from what Midstep could not do', () => {
  const says = (states: AttemptState[], about: { failed: boolean; changed: boolean }) =>
    verdict(countAttempts(states.map((state) => ({ state, launched: true }))), about);
  const asItWas = { failed: true, changed: false };
  const changed = { failed: true, changed: true };
  expect(says(['command_failed', 'command_failed'], asItWas)).toBe('reproduced');
  expect(says(['command_failed', 'infra_failed', 'canceled'], asItWas)).toBe('reproduced');
  expect(says(['passed'], asItWas)).toBe('not_reproduced');
  expect(says(['passed', 'infra_failed'], changed)).toBe('fixed');
  expect(says(['timed_out'], changed)).toBe('still_fails');
  expect(says(['passed', 'command_failed'], changed)).toBe('mixed');
  expect(says(['passed'], { failed: false, changed: false })).toBe('passes');
  expect(says(['command_failed'], { failed: false, changed: true })).toBe('breaks');
  // Nothing of these ran, so nothing is said about the code, least of all that it is fixed.
  for (const about of [asItWas, changed]) {
    expect(says(['infra_failed', 'canceled'], about)).toBe('nothing');
    expect(says(['queued', 'infra_failed'], about)).toBe('open');
  }
});

test('the oldest before-point of a step that is over makes room, never one of a step that failed or still runs', () => {
  const point = (id: string, rest: Partial<PolicyPoint> = {}): PolicyPoint => ({
    id,
    role: 'pre',
    state: 'ready',
    barrier_confirmed: 1,
    expires_at: null,
    requested_at: Number(id),
    ordinal: 1,
    stepState: 'passed',
    barrierSettled: true,
    leased: false,
    ...rest,
  });
  const kept = [
    point('1', { stepState: 'failed' }),
    point('2', { stepState: 'failed', role: 'failure' }),
    point('3', { stepState: 'running' }),
    point('4', { stepState: 'blocked' }),
    point('5', { leased: true }),
    point('6', { state: 'deleting' }),
  ];
  expect(roomMaker(kept)).toBeNull();
  expect(roomMaker([point('8'), ...kept, point('7')])).toBe('7');
});

describe('statistics', () => {
  test('are values that were measured', () => {
    expect(nearestRank([1, 2, 3, 4], 50)).toBe(2);
    expect(nearestRank([], 50)).toBeNull();
    const few = summary({ metric: 'm', title: 'M', unit: 'ms', method: 'x', values: [3, 1, 2], failures: 2 });
    expect(few).toMatchObject({ n: 3, failures: 2, median: 2, p95: null, min: 1, max: 3, notMeasured: null });
    const many = summary({ metric: 'm', title: 'M', unit: 'ms', method: 'x', values: Array.from({ length: 20 }, (_, i) => i + 1) });
    expect(many.p95).toBe(19);
    expect(summary({ metric: 'm', title: 'M', unit: 'ms', method: 'x', values: [] })).toMatchObject({
      median: null,
      notMeasured: expect.any(String),
    });
  });
});
