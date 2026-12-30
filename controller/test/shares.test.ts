import { afterEach, describe, expect, test } from 'vitest';
import type { AttemptRow, JobRow, RepoRow } from '../src/domain/rows.ts';
import { Shares } from '../src/queue/shares.ts';
import { Harness } from './harness.ts';

let h: Harness;
afterEach(async () => h.stop());

const OWNER = 'owner/second';
const GUEST = 7;
const env = { MIDSTEP_GUEST_GITHUB_IDS: String(GUEST) };
const repo = (name: string) => h.db.prepare('SELECT * FROM repos WHERE full_name = ?').get(name) as RepoRow;

/** Another repository next to the one of the harness, connected by the same owner or by a guest. */
async function another(fullName: string, by: 'owner' | 'guest'): Promise<RepoRow> {
  await h.enroll();
  const first = repo('owner/fixture');
  h.db
    .prepare(
      `INSERT INTO repos (id, github_repo_id, installation_id, full_name, trusted_ref, trusted_workflow, eligibility, capture_mode, retention_hours, created_at, updated_at)
       VALUES ('repo_other', 2002, 88, ?, ?, ?, 'eligible', 'full-history', 24, 1, 1)`,
    )
    .run(fullName, first.trusted_ref, first.trusted_workflow);
  if (by === 'guest')
    h.db.prepare(`INSERT INTO users (id, kind, github_user_id, login, created_at) VALUES ('usr_g', 'github', ?, 'g', 1)`).run(GUEST);
  h.db
    .prepare(
      `INSERT INTO repo_members (repo_id, user_id) SELECT 'repo_other', id FROM users WHERE github_user_id ${by === 'guest' ? '=' : '!='} ?`,
    )
    .run(GUEST);
  return repo(fullName);
}
const wants = (of: RepoRow, id: number, name: string): JobRow => {
  h.clock.advance(1000);
  return h.runtime.jobs.demand(of, h.workflowJob({ id, run_id: id, name }));
};
/** A job with a step that failed, in the machine that was made for it. Gives back its id. */
async function fails(of: RepoRow, id: number): Promise<string> {
  const { id: job } = wants(of, id, `job ${id}`);
  await h.rounds(2);
  const { runner_name } = h.runtime.jobs.get(job);
  h.runtime.jobs.assigned(of, h.workflowJob({ id, run_id: id, runner_name, runner_id: id }));
  const machine = h.runtime.jobs.get(job).machine_id!;
  await h.step(machine, 1, 1);
  h.runtime.jobs.completed(of, h.workflowJob({ id, run_id: id, runner_name, runner_id: id, conclusion: 'failure' }));
  await h.rounds();
  return job;
}
const points = (job: string) => h.db.prepare('SELECT role, state, reason FROM points WHERE job_id = ? ORDER BY rowid').all(job);

describe('repositories on one cluster', () => {
  test('take turns with their jobs, however many one of them sends', async () => {
    h = await Harness.start();
    const other = await another(OWNER, 'owner');
    const first = repo('owner/fixture');
    const jobs = [wants(first, 1, 'a1'), wants(first, 2, 'a2'), wants(first, 3, 'a3'), wants(other, 4, 'b1'), wants(other, 5, 'b2')];
    const order: string[] = [];
    for (let round = 0; round < jobs.length; round += 1) {
      h.clock.advance(1000);
      await h.rounds();
      const now = h.db.prepare(`SELECT * FROM jobs WHERE state = 'provisioning'`).all() as JobRow[];
      // One job at a time is the limit here, as on a small server.
      expect(now.length).toBe(1);
      order.push(now[0]!.name);
      h.runtime.jobs.finish(now[0]!.id, 'canceled', null, h.clock.now());
    }
    expect(order).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
  });

  test('take turns with their replays, and one queue being full does not close the other', async () => {
    h = await Harness.start({ env: { ...env, MIDSTEP_MAX_MACHINES: '1', MIDSTEP_MAX_POINTS: '8' } });
    const other = await another('guest/project', 'guest');
    const [mine, theirs] = [await fails(repo('owner/fixture'), 1), await fails(other, 2)];
    const step = (job: string) => (h.db.prepare('SELECT id FROM steps WHERE job_id = ?').get(job) as { id: string }).id;
    const ask = (job: string, count: number, key: string) =>
      h.runtime.replays.request({
        jobId: job,
        stepId: step(job),
        count,
        patchId: null,
        actor: job === mine ? user('owner') : 'usr_g',
        key,
      });
    ask(theirs, 20, 'k1');
    ask(theirs, 20, 'k2');
    expect(() => ask(theirs, 1, 'k3')).toThrow('Too many replays');
    h.clock.advance(1000);
    ask(mine, 2, 'k4');
    for (let round = 0; round < 8; round += 1) {
      h.clock.advance(1000);
      await h.rounds(1);
    }
    const done = h.db
      .prepare(`SELECT a.*, b.job_id FROM replay_attempts a JOIN replay_batches b ON b.id = a.batch_id WHERE a.state != 'queued'`)
      .all() as (AttemptRow & { job_id: string })[];
    // Forty were there before it, and it still is done among the first.
    expect(done.filter((attempt) => attempt.job_id === mine).length).toBe(2);
    expect(done.length).toBeLessThan(10);
  });

  test('with one repository the order is the one in which things came', async () => {
    h = await Harness.start();
    await h.enroll();
    const rows = [3, 1, 2].map((n) => ({ n, repo_id: 'one' }));
    expect(new Shares(h.db, h.config).inTurn(rows)).toEqual(rows);
  });
});

const user = (login: string) => (h.db.prepare('SELECT id FROM users WHERE login = ?').get(login) as { id: string }).id;

describe('a guest’s share', () => {
  test('ends at half of the places for points, and room is made only from what is theirs', async () => {
    h = await Harness.start({ env: { ...env, MIDSTEP_MAX_POINTS: '8' } });
    const other = await another('guest/project', 'guest');
    // The owner's job keeps the points of steps that passed, which are the first to go when somebody needs room.
    h.db.prepare(`UPDATE repos SET capture_mode = 'full-history'`).run();
    const { job } = await h.begin();
    for (const ordinal of [1, 2, 3]) await h.step(job.machine_id!, ordinal, 0);
    await h.step(job.machine_id!, 4, 1);
    await h.completed('failure');
    await h.rounds();
    const before = points(job.id);
    expect(before.length).toBe(5);

    const [one, two, last] = [await fails(other, 101), await fails(other, 102), await fails(other, 103)];
    expect(h.runtime.ledger.livePoints(other.id)).toBeLessThanOrEqual(4);
    expect(points(one)).toEqual([
      { role: 'pre', state: 'ready', reason: null },
      { role: 'failure', state: 'ready', reason: null },
    ]);
    // One place was left, and after that none. Nothing of anybody was taken for them.
    expect(points(two)).toEqual([{ role: 'failure', state: 'ready', reason: null }]);
    expect(points(last)).toEqual([]);
    expect(points(job.id)).toEqual(before);
    expect(h.db.prepare(`SELECT reason FROM barriers WHERE job_id = ?`).all(last)).toEqual(Array(2).fill({ reason: 'point_cap' }));

    // The other way round: an owner's job gets its room, and takes it where there is something to give.
    const three = await fails(repo('owner/fixture'), 104);
    expect(points(three)).toHaveLength(2);
    expect(points(one)).toEqual(expect.arrayContaining([{ role: 'failure', state: 'ready', reason: null }]));
  });

  test('is one open copy, and an owner has no such limit', async () => {
    h = await Harness.start({ env });
    const other = await another('guest/project', 'guest');
    const theirs = await fails(other, 2);
    const mine = await fails(repo('owner/fixture'), 1);
    const step = (job: string) => (h.db.prepare('SELECT id FROM steps WHERE job_id = ?').get(job) as { id: string }).id;
    const open = (job: string, actor: string, key: string) => h.runtime.inspections.request({ jobId: job, stepId: step(job), actor, key });
    const first = open(theirs, 'usr_g', 'k1');
    // The same request once more is the same copy.
    expect(open(theirs, 'usr_g', 'k1')).toBe(first);
    expect(() => open(theirs, 'usr_g', 'k2')).toThrow('one copy open at a time');
    h.runtime.inspections.close(first, 'usr_g');
    await h.rounds();
    expect(open(theirs, 'usr_g', 'k3')).not.toBe(first);
    expect(open(mine, user('owner'), 'k4')).not.toBe(open(mine, user('owner'), 'k5'));
  });
});
