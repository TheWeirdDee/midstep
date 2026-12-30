import {
  clusterResponse,
  commitsResponse,
  jobsResponse,
  overviewResponse,
  pointsResponse,
  runsResponse,
  type ClusterResponse,
  type JobDetail,
  type JobsResponse,
  type OverviewResponse,
  type PatchView,
  type PointsResponse,
  type RunsResponse,
  type SessionView,
  type StatusResponse,
} from '@midstep/contract';
import { afterEach, expect, test } from 'vitest';
import { newId } from '../src/domain/core.ts';
import { GitHubError } from '../src/github/client.ts';
import { Harness, OWNER, SHA } from './harness.ts';

let h: Harness;
afterEach(() => h.stop());

/** Jobs of one workflow run as they would be after it, without going through the cluster for each. */
function past(run: number | null, states: readonly string[], more: { name?: string; ref?: string; sha?: string; attempt?: number } = {}) {
  const { id: repo } = h.db.prepare('SELECT id FROM repos').get() as { id: string };
  return states.map((state, index) => {
    const id = newId('job');
    h.db
      .prepare(
        `INSERT INTO jobs (id, repo_id, source, github_job_id, github_run_id, run_attempt, name, ref, head_sha, state,
                           requested_mode, effective_mode, queued_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rolling', 'rolling', ?, ?, ?)`,
      )
      .run(
        id,
        repo,
        run === null ? 'driver' : 'github',
        run === null ? null : run * 1000 + (more.attempt ?? 1) * 100 + index,
        run,
        more.attempt ?? 1,
        `${more.name ?? 'job'} ${index + 1}`,
        more.ref ?? 'refs/heads/main',
        more.sha ?? 'a'.repeat(40),
        state,
        h.clock.now() + index,
        state === 'queued' ? null : h.clock.now() + index,
        ['queued', 'running'].includes(state) ? null : h.clock.now() + 60_000 + index,
      );
    return id;
  });
}
const read = async <T>(url: string): Promise<T> => (await h.get(url)).json<T>();

test('the jobs of one workflow run are one line, with the job that failed standing for it', async () => {
  h = await Harness.start();
  await h.enroll();
  await h.signIn();
  past(
    1,
    Array.from({ length: 40 }, (_, i) => (i === 7 ? 'failed' : 'passed')),
    { name: 'round' },
  );
  h.clock.advance(1000);
  past(2, ['passed', 'expired']);
  h.clock.advance(1000);
  past(2, ['passed', 'passed'], { attempt: 2 });
  h.clock.advance(1000);
  past(3, ['passed', 'failed', 'queued']);
  h.clock.advance(1000);
  past(null, ['passed']);
  const { runs, counts, pages } = await read<RunsResponse>('/api/runs');
  expect(runs.map((run) => [run.key.replace(/^job_.*/, 'driver'), run.jobs, run.outcome])).toEqual([
    ['driver', 1, 'passed'],
    ['3-1', 3, 'active'],
    ['2-2', 2, 'passed'],
    ['2-1', 2, 'incomplete'],
    ['1-1', 40, 'failed'],
  ]);
  expect([counts, pages]).toEqual([{ all: 5, active: 1, failed: 1, incomplete: 1, passed: 2 }, 1]);
  const [, active, , , matrix] = runs;
  expect(matrix).toMatchObject({ states: { passed: 39, failed: 1 }, job: { name: 'round 8', state: 'failed' } });
  expect([matrix!.finishedAt === null, active!.finishedAt]).toEqual([false, null]);
  // The run began with its first job, not with the one that stands for it.
  expect(Date.parse(matrix!.job.queuedAt)).toBeGreaterThan(Date.parse(matrix!.queuedAt));
  const { jobs } = await read<JobsResponse>('/api/runs/1-1/jobs');
  expect([jobs.length, jobs[0]!.name, jobs[39]!.name]).toEqual([40, 'round 1', 'round 40']);
  expect(await read('/api/runs/no-such-run/jobs')).toEqual({ jobs: [] });
});

test('runs can be searched and paged, and one outcome chosen', async () => {
  h = await Harness.start();
  await h.enroll();
  await h.signIn();
  for (let run = 100; run < 145; run += 1) {
    past(run, [run % 9 === 0 ? 'failed' : 'passed'], {
      name: run === 120 ? '100% of a_b' : 'orders',
      sha: run.toString(16).padStart(40, '0'),
    });
    h.clock.advance(1000);
  }
  const found = (query: string) => read<RunsResponse>(`/api/runs?${query}`);
  const first = await found('');
  const last = await found('page=3');
  expect([first.runs.length, first.pages, first.runs[0]!.key, last.runs.length, last.runs.at(-1)!.key]).toEqual([
    20,
    3,
    '144-1',
    5,
    '100-1',
  ]);
  // Past the end is the end, as when runs were filtered away meanwhile.
  expect(await found('page=99')).toEqual(last);
  const failed = await found('outcome=failed');
  expect([failed.runs.map((run) => run.job.state), failed.counts.all]).toEqual([Array.from({ length: 5 }, () => 'failed'), 45]);
  // What was typed is text, not a pattern.
  expect((await found(`q=${encodeURIComponent('0% of a_')}`)).runs.map((run) => run.key)).toEqual(['120-1']);
  expect((await found(`q=${encodeURIComponent('%')}`)).counts.all).toBe(1);
  expect((await found('q=x_b')).counts.all).toBe(0);
  expect((await found('q=131')).runs.map((run) => run.key)).toEqual(['131-1']);
  expect((await found(`q=${(131).toString(16).padStart(40, '0')}`)).runs.map((run) => run.key)).toEqual(['131-1']);
  expect((await found('q=fixture')).counts.all).toBe(45);
  for (const bad of ['page=0', 'page=x', 'outcome=lost', `q=${'x'.repeat(101)}`, 'who=me']) {
    expect((await h.get(`/api/runs?${bad}`)).statusCode).toBe(400);
  }
});

test('the overview leads with a failure that can still be opened, and names the last one when none can', async () => {
  h = await Harness.start();
  const { job, failed } = await h.failedJob();
  h.clock.advance(60_000);
  const [newer] = past(9002, ['failed']);
  const open = await read<OverviewResponse>('/api/overview');
  expect(open.failures.map((f) => [f.job.id, f.step?.id, f.step?.points.every((p) => p.usable)])).toEqual([[job.id, failed.id, true]]);
  expect(open.recent.map((run) => run.job.id)).toEqual([newer, job.id]);
  expect(open.limits.points.used).toBeGreaterThan(0);

  h.clock.advance(25 * 3_600_000);
  await h.rounds();
  await h.signIn();
  const later = await read<OverviewResponse>('/api/overview');
  // The newest failure went wrong before any step that Midstep saw.
  expect(later.failures).toMatchObject([{ job: { id: newer, coveredSteps: 0 }, step: null }]);
});

test('the overview names the step that can be opened, also when the machine was lost after it', async () => {
  h = await Harness.start();
  const { job, failed } = await h.failedJob();
  // A later step failed as well, and nothing was kept of it.
  h.db
    .prepare(
      `INSERT INTO steps (id, job_id, ordinal, kind, state, coverage, exit_code) SELECT 'step_later', job_id, 9, kind, 'failed', coverage, 1 FROM steps WHERE id = ?`,
    )
    .run(failed.id);
  for (const state of ['failed', 'infra_error']) {
    h.db.prepare('UPDATE jobs SET state = ? WHERE id = ?').run(state, job.id);
    const { failures } = await read<OverviewResponse>('/api/overview');
    expect(failures.map((f) => [f.job.state, f.step?.id])).toEqual([[state, failed.id]]);
  }
});

test('kept points are listed with the step they belong to until they are gone', async () => {
  h = await Harness.start();
  const { job } = await h.failedJob({ captureMode: 'full-history' });
  const { points } = await read<PointsResponse>('/api/points');
  expect(points.map((p) => [p.job.id, p.step.ordinal, p.step.state, p.point.role, p.point.usable])).toEqual([
    [job.id, 1, 'passed', 'pre', true],
    [job.id, 2, 'failed', 'pre', true],
    [job.id, 2, 'failed', 'failure', true],
  ]);
  const listed = async () => (await read<RunsResponse>('/api/runs')).runs[0]!.job;
  expect(await listed()).toMatchObject({ demo: false, kept: { points: 3, until: points[0]!.point.expiresAt } });
  h.clock.advance(25 * 3_600_000);
  await h.signIn();
  // Before anything has been deleted, a list may not promise what the clock has already ended.
  expect((await listed()).kept).toEqual({ points: 0, until: null });
  await h.rounds();
  await h.signIn();
  expect(await read('/api/points')).toEqual({ points: [] });
});

test('the cluster page names what holds a place and what will not go away, without the ids of the cluster', async () => {
  h = await Harness.start();
  const { job, failed } = await h.failedJob();
  const session = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).json<SessionView>();
  await h.rounds();
  const busy = await read<ClusterResponse>('/api/cluster');
  expect(busy.machines).toMatchObject([{ purpose: 'inspection', job: { id: job.id, name: 'test' } }]);
  expect(busy.limits.machines.used).toBe(1);
  expect(busy.cleanup).toEqual([]);

  const add = h.db.prepare(
    `INSERT INTO resources (provider_id, kind, role, operation_id, holder, state, attempts, next_attempt_at, error_code, created_at)
     VALUES (?, 'disk', 'fork', ?, 'gone', ?, ?, ?, ?, ?)`,
  );
  const { id: operation } = h.db.prepare('SELECT id FROM operations LIMIT 1').get() as { id: string };
  const soon = h.clock.now() + 3_000_000;
  add.run('dsk_going', operation, 'deleting', 2, soon, 'provider_unavailable', 1);
  add.run('dsk_stuck', operation, 'quarantined', 9, soon, 'provider_unavailable', 2);
  add.run('dsk_foreign', null, 'quarantined', 0, 0, 'unknown_ownership', 3);
  const { cleanup } = await read<ClusterResponse>('/api/cluster');
  expect(cleanup.map((c) => [c.state, c.kind, c.attempts, c.nextAttemptAt === null, c.reason])).toEqual([
    ['going', 'disk', 2, false, 'provider_unavailable'],
    ['stuck', 'disk', 9, false, 'provider_unavailable'],
    ['foreign', 'disk', 0, true, 'unknown_ownership'],
  ]);
  expect((await read<OverviewResponse>('/api/overview')).cleanup).toEqual({ going: 1, stuck: 1, foreign: 1 });

  const all = await Promise.all(
    ['/api/cluster', '/api/overview', '/api/points', '/api/runs', '/api/runs/8001-1/jobs'].map((url) => h.get(url)),
  );
  const seen = all.map((answer) => answer.body).join('');
  for (const { id } of h.db.prepare('SELECT provider_id AS id FROM resources').all() as { id: string }[]) expect(seen).not.toContain(id);
  const [cluster, overview, points, runs, jobs] = all.map((answer) => answer.json<unknown>());
  for (const [shape, answer] of [
    [clusterResponse, cluster],
    [overviewResponse, overview],
    [pointsResponse, points],
    [runsResponse, runs],
    [jobsResponse, jobs],
  ] as const) {
    expect(shape.safeParse(answer).error).toBeUndefined();
  }
  expect(session.probes.map((probe) => probe.key)).toEqual(['processes', 'step', 'workspace', 'sockets']);
});

test('another owner sees that places are taken, and nothing about by whom', async () => {
  h = await Harness.start({ env: { MIDSTEP_OWNER_GITHUB_IDS: `${OWNER},7` } });
  const { job, failed } = await h.failedJob();
  await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`);
  await h.rounds();
  h.identity.who = { githubUserId: 7, login: 'second', repositories: null };
  await h.signIn();
  expect((await read<ClusterResponse>('/api/cluster')).machines).toMatchObject([{ purpose: 'inspection', job: null }]);
  expect(await read<OverviewResponse>('/api/overview')).toMatchObject({ failures: [], recent: [] });
  expect(await read('/api/points')).toEqual({ points: [] });
  expect(await read('/api/runs')).toMatchObject({ runs: [], counts: { all: 0 } });
  expect(await read('/api/runs/8001-1/jobs')).toEqual({ jobs: [] });
});

test('only a machine of the demo workflow is asked for what the demo workflow leaves in it', async () => {
  h = await Harness.start();
  const trustedWorkflow = '.github/workflows/midstep-demo.yml';
  h.github.run_ = { ...h.github.run_, path: trustedWorkflow };
  const { job, failed } = await h.failedJob({ trustedWorkflow });
  const { probes } = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).json<SessionView>();
  const all = ['processes', 'step', 'workspace', 'sockets', 'orders', 'nonce'];
  expect(probes.map((probe) => probe.key)).toEqual(all);
  // `make demo` has no workflow, and leaves the same things in its machine.
  h.db.prepare(`UPDATE repos SET trusted_workflow = 'none'`).run();
  h.db.prepare(`UPDATE jobs SET source = 'driver'`).run();
  const { sessions } = await read<JobDetail>(`/api/jobs/${job.id}`);
  expect(sessions[0]!.probes.map((probe) => probe.key)).toEqual(all);
});

test('a change can be read again, by whoever may see the job it belongs to', async () => {
  h = await Harness.start({ env: { MIDSTEP_OWNER_GITHUB_IDS: `${OWNER},7` } });
  const { job } = await h.failedJob();
  h.github.diffText = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n';
  const made = (await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: 'c'.repeat(40) })).json<PatchView>();
  expect(made.diff).toContain('+b');
  const url = `/api/jobs/${job.id}/patches/${made.id}`;
  expect(await read(url)).toEqual(made);
  expect((await h.get(`/api/jobs/${job.id}/patches/pat_x`)).statusCode).toBe(404);
  h.identity.who = { githubUserId: 7, login: 'second', repositories: null };
  await h.signIn();
  expect((await h.get(url)).statusCode).toBe(404);
});

test('the commits after the job’s own are offered as changes, newest first', async () => {
  h = await Harness.start();
  const { job } = await h.failedJob();
  const commit = (letter: string) => ({ sha: letter.repeat(40), message: `commit ${letter}`, author: 'dev', at: '2026-12-30T00:00:00Z' });
  const listed = async () => commitsResponse.parse(await read(`/api/jobs/${job.id}/commits`));
  h.github.commits_ = [commit('d'), commit('c'), { ...commit('a'), sha: SHA }, commit('b')];
  expect(await listed()).toEqual({ commits: [commit('d'), commit('c')], branch: 'main', more: false });
  // The job's commit is too far back to be in the list, or is not on the branch any more.
  h.github.commits_ = [commit('d'), commit('c')];
  expect(await listed()).toMatchObject({ commits: [{}, {}], more: true });
  h.github.commits_ = [{ ...commit('a'), sha: SHA }];
  expect(await listed()).toMatchObject({ commits: [], more: false });
  h.github.failure = new GitHubError(503, null);
  expect((await h.get(`/api/jobs/${job.id}/commits`)).statusCode).toBe(503);
});

test('the status names the running commit when it is known', async () => {
  h = await Harness.start();
  expect((await h.app.inject('/api/status')).json<StatusResponse>().commit).toBeNull();
});
