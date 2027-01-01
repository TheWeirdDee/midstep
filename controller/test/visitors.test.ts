import { liveCopy, liveReplay, liveView, type LiveCopy, type LiveReplay, type LiveView } from '@midstep/contract';
import { afterEach, describe, expect, test } from 'vitest';
import { VISITOR } from '../src/domain/core.ts';
import { Harness } from './harness.ts';

let h: Harness;
afterEach(async () => h.stop());

const code = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;
/** Somebody without a cookie, on our own page. */
const visit = (url: string, body?: unknown, headers: Record<string, string> = {}) =>
  h.write('POST', url, body, { cookie: '', 'x-midstep-csrf': '', ...headers });
const see = async <T>(url: string) => (await h.app.inject(url)).json<T>();

async function opened(name = 'owner/fixture') {
  h = await Harness.start();
  const made = await h.failedJob();
  h.db.prepare('UPDATE repos SET full_name = ?').run(name);
  h.config = { ...h.config, liveJob: made.job.id };
  await h.crash();
  return made;
}

describe('a visitor', () => {
  test('gets nothing where no job has been opened', async () => {
    h = await Harness.start();
    await h.failedJob();
    expect(await see('/api/live')).toEqual({ open: false, job: null });
    expect((await see<{ live: boolean }>('/api/status')).live).toBe(false);
    expect(code(await visit('/api/live/copies'))).toBe('not_offered');
    expect(code(await visit('/api/live/replays', { changed: false }))).toBe('not_offered');
  });

  test('opens a copy, asks fixed questions as the job’s own user, and deletes it', async () => {
    await opened('TheWeirdDee/shop-example');
    const view = await see<LiveView>('/api/live');
    expect(liveView.safeParse(view).error).toBeUndefined();
    expect(view.job?.questions.map((q) => q.key)).toEqual(['processes', 'step', 'started', 'cart']);
    const made = await visit('/api/live/copies');
    expect(made.statusCode).toBe(202);
    const { id } = made.json<LiveCopy>();
    await h.rounds(1);
    const copy = await see<LiveCopy>(`/api/live/copies/${id}`);
    expect(liveCopy.safeParse(copy).error).toBeUndefined();
    expect(copy.state).toBe('ready');
    // Five minutes, and not the ten of somebody who is signed in.
    expect(Date.parse(copy.expiresAt) - h.clock.now()).toBeLessThanOrEqual(5 * 60_000);
    expect((await visit(`/api/live/copies/${id}/ask`, { probe: 'started' })).statusCode).toBe(200);
    expect(h.execs.at(-1)).toMatchObject({ command: ['curl', '-sS', '--max-time', '5', 'http://127.0.0.1:4100/health'] });
    for (const probe of ['orders', 'sockets', 'id; ls', '__proto__', 'constructor']) {
      expect(code(await visit(`/api/live/copies/${id}/ask`, { probe }))).toBe('unknown_probe');
    }
    await visit(`/api/live/copies/${id}/close`);
    await h.rounds();
    expect((await see<LiveCopy>(`/api/live/copies/${id}`)).state).toBe('closed');
  });

  test('cannot ask the service of one repository in the machine of another', async () => {
    await opened();
    expect((await see<LiveView>('/api/live')).job?.questions.map((q) => q.key)).toEqual(['processes', 'step']);
    const { id } = (await visit('/api/live/copies')).json<LiveCopy>();
    await h.rounds(1);
    expect(code(await visit(`/api/live/copies/${id}/ask`, { probe: 'cart' }))).toBe('unknown_probe');
  });

  test('runs the failed step again, and brings no change of their own', async () => {
    const { job } = await opened();
    expect(code(await visit('/api/live/replays', { changed: true }))).toBe('no_change');
    expect(code(await visit('/api/live/replays', { changed: true, patchId: 'x' }))).toBe('invalid_request');
    const { id } = (await visit('/api/live/replays', { changed: false })).json<LiveReplay>();
    await h.rounds(6);
    const replay = await see<LiveReplay>(`/api/live/replays/${id}`);
    expect(liveReplay.safeParse(replay).error).toBeUndefined();
    expect(replay).toMatchObject({ done: true, changed: false });
    expect(replay.attempts.map((a) => a.exitCode)).toEqual([1, 1, 1]);
    // What visitors did is not mixed into what the owner did.
    expect((await h.get(`/api/jobs/${job.id}`)).json()).toMatchObject({ batches: [], sessions: [] });
  });

  test('with the change that an owner had checked, gets that one', async () => {
    const { job } = await opened();
    h.github.diffText = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n';
    const made = await h.write('POST', `/api/jobs/${job.id}/patches`, { targetSha: 'b'.repeat(40) });
    expect(made.json()).toMatchObject({ status: 'accepted' });
    expect((await see<LiveView>('/api/live')).job?.change).toMatchObject({ targetSha: 'b'.repeat(40) });
    h.replayResults.push({ exit: 0 });
    const { id } = (await visit('/api/live/replays', { changed: true })).json<LiveReplay>();
    await h.rounds(6);
    expect((await see<LiveReplay>(`/api/live/replays/${id}`)).attempts.map((a) => a.exitCode)).toEqual([0]);
  });

  test('reaches no copy or replay of an owner, and no private route', async () => {
    const { job, failed } = await opened();
    const mine = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/inspect`)).json<{ id: string }>().id;
    const batch = (await h.write('POST', `/api/jobs/${job.id}/steps/${failed.id}/replays`, { count: 1 })).json<{ id: string }>().id;
    await h.rounds(1);
    expect((await h.app.inject(`/api/live/copies/${mine}`)).statusCode).toBe(404);
    expect((await visit(`/api/live/copies/${mine}/ask`, { probe: 'processes' })).statusCode).toBe(404);
    expect((await visit(`/api/live/copies/${mine}/close`)).statusCode).toBe(404);
    expect((await h.app.inject(`/api/live/replays/${batch}`)).statusCode).toBe(404);
    const { id } = (await visit('/api/live/copies')).json<LiveCopy>();
    expect((await visit(`/api/sessions/${id}/terminal-ticket`)).statusCode).toBe(401);
    expect((await h.app.inject(`/api/jobs/${job.id}`)).statusCode).toBe(401);
  });

  test('can start something only from our own page, and a repeated press counts once', async () => {
    await opened();
    expect(code(await visit('/api/live/copies', undefined, { origin: 'https://elsewhere.example' }))).toBe('csrf');
    expect(code(await visit('/api/live/replays', { changed: false }, { origin: 'https://elsewhere.example' }))).toBe('csrf');
    const key = { 'idempotency-key': 'the-same-press' };
    const ids = [await visit('/api/live/copies', undefined, key), await visit('/api/live/copies', undefined, key)].map(
      (r) => r.json<LiveCopy>().id,
    );
    expect(new Set(ids).size).toBe(1);
  });

  test('shares two copies, a short queue and an hourly limit with all others', async () => {
    const { job } = await opened();
    await visit('/api/live/copies');
    await visit('/api/live/copies');
    const third = await visit('/api/live/copies');
    expect([third.statusCode, code(third)]).toEqual([429, 'visitors_busy']);
    await visit('/api/live/replays', { changed: false });
    await visit('/api/live/replays', { changed: false });
    expect(code(await visit('/api/live/replays', { changed: false }))).toBe('visitors_busy');
    await h.rounds(8);
    const { point_id: point, step_id: step } = h.db.prepare('SELECT point_id, step_id FROM replay_batches LIMIT 1').get() as {
      point_id: string;
      step_id: string;
    };
    const old = h.db.prepare(
      `INSERT INTO replay_batches (id, job_id, step_id, point_id, actor_id, idempotency_key, requested, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'completed', ?)`,
    );
    for (let n = 0; n < 90; n += 1) old.run(`bat_${n}`, job.id, step, point, VISITOR, `k${n}`, h.clock.now());
    expect(code(await visit('/api/live/replays', { changed: false }))).toBe('visitors_busy');
  });

  test('finds the machine for as long as the setting names it, and it ends like any other after that', async () => {
    await opened();
    const open = async () => (await see<LiveView>('/api/live')).open;
    for (let day = 0; day < 6; day += 1) {
      h.clock.advance(24 * 3_600_000);
      await h.rounds(1);
    }
    expect(await open()).toBe(true);
    h.config = { ...h.config, liveJob: null };
    await h.crash();
    h.clock.advance(73 * 3_600_000);
    await h.rounds(3);
    expect(h.count(`SELECT COUNT(*) AS n FROM points WHERE state = 'ready'`)).toBe(0);
  });
});
