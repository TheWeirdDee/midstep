import { stripVTControlCharacters } from 'node:util';
import type { EvidenceReport, Scene, Walkthrough } from '@midstep/contract';
import { AppError, newId, sha256 } from '../../controller/src/domain/core.ts';
import type { AttemptRow, JobRow, PointRow, RepoRow, SessionRow, StepRow } from '../../controller/src/domain/rows.ts';
import type { GitHubClient } from '../../controller/src/github/client.ts';
import type { WorkflowJob } from '../../controller/src/github/webhook.ts';
import { refOf } from '../../controller/src/queue/jobs.ts';
import { Patches } from '../../controller/src/replay/patches.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { providerCode } from '../../controller/src/virtax/port.ts';
import { CheckFailed, Checks, expect, GITHUB_CHECKS, ON_THE_SERVER, type Check, type CheckId } from './checks.ts';
import { DriverGuest, readRepoFile } from './guest.ts';
import { PacketWatch } from './packets.ts';
import { sleep, until } from './wait.ts';

export type GitHubRecords = Pick<GitHubClient, 'job' | 'jobLog' | 'checkRuns' | 'knowsRunner'>;
export interface ExamineOptions {
  readonly replays: number;
  readonly packets: boolean;
  readonly patienceMs?: number;
  readonly log: (line: string) => void;
}
export interface Examined {
  readonly checks: Check[];
  readonly job: EvidenceReport['job'];
  /** What there was to see. Empty for any job but the demo's, whose data are made up and which holds no secret. */
  readonly scenes: Walkthrough['scenes'];
}

/** What the demo's first step wrote into the job's log about the processes it left running. */
interface Printed {
  readonly memorySha256: string;
  readonly keeper: string;
  readonly postgresStarted: string;
}

/** Names the files that a runner is registered with, if there are any. The runner writes the first three itself. */
const LEFT_OF_REGISTRATION =
  'cd /opt/actions-runner && find . /run/midstep -maxdepth 1 \\( -name ".credentials*" -o -name .runner -o -name .jitconfig -o -name jit.b64 \\) -printf "%f\\n"';

/** Nothing that looks like a credential is written down for the public, even though the demo has none. */
const LIKE_A_KEY = /\bgh[a-z]_\w{16}|github_pat_|-----BEGIN |\beyJ[\w-]{16,}\.|\bAKIA[0-9A-Z]{12}|\bBearer \S{16}/;

/** What one step printed, from the log of the job on GitHub. */
function printedBy(log: string, command: string): string | undefined {
  const lines = log.split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''));
  const start = lines.indexOf(`##[group]Run ${command}`);
  const from = lines.indexOf('##[endgroup]', start);
  if (start < 0 || from < 0) return undefined;
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((line) => line.startsWith('##[group]') || line === 'Post job cleanup.');
  return rest
    .slice(0, end < 0 ? undefined : end)
    .join('\n')
    .replace(/^##\[error\]/gm, 'Error: ');
}

const steps = (n: number) => `${n} step${n === 1 ? '' : 's'}`;
/** Everything GitHub says about a job that something else could have changed. */
const recordOf = ({ status, job }: { status: string; job: WorkflowJob }) =>
  JSON.stringify([status, job.conclusion, job.run_attempt, job.runner_id, job.runner_name, job.steps]);

/**
 * Looks at a failed job of the demo workflow that GitHub gave to a runner of Midstep's: at what GitHub has on record, at
 * copies of its machine, and at replays of its last step. The copies are asked for the way the web app asks, and the
 * controller that runs next to this makes them. GitHub is only read.
 */
export async function examine(runtime: Runtime, github: GitHubRecords, job: JobRow, options: ExamineOptions): Promise<Examined> {
  const { db, port, inspections, replays, clock } = runtime;
  const patience = options.patienceMs ?? 60_000;
  const planned = (Object.keys(GITHUB_CHECKS) as CheckId[]).filter((id) => options.packets || !ON_THE_SERVER.has(id));
  const checks = new Checks(planned, options.log);
  const repo = db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id) as RepoRow;
  const actor = (db.prepare('SELECT user_id AS id FROM repo_members WHERE repo_id = ? LIMIT 1').get(job.repo_id) as { id: string }).id;
  const ref = refOf(repo);
  const holders: string[] = [];
  const opened = new Set<string>();
  const scenes: Walkthrough['scenes'] = {};
  let demo = false as boolean;
  const show = (scene: Scene, text: string | null | undefined) => {
    if (typeof text !== 'string' || text.trim() === '' || LIKE_A_KEY.test(text)) return;
    scenes[scene] = stripVTControlCharacters(text).trimEnd().slice(0, 6000);
  };

  const before = await github.job(ref, job.github_job_id!);
  const sha = before.job.head_sha;
  const checksBefore = await github.checkRuns(ref, sha);
  const log = await github.jobLog(ref, job.github_job_id!);
  const failed = db
    .prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' AND state = 'failed' ORDER BY ordinal DESC LIMIT 1`)
    .get(job.id) as StepRow | undefined;

  await checks.run('github.conclusion', async () => {
    const at = before.job.steps.findIndex((step) => step.conclusion === 'failure');
    expect(before.status === 'completed' && before.job.conclusion === 'failure', `GitHub says ${before.job.conclusion}`);
    expect(before.job.steps.filter((step) => step.conclusion === 'failure').length === 1, 'not exactly one step failed');
    expect(
      before.job.steps.slice(0, at).every((step) => step.conclusion === 'success'),
      'a step before it did not succeed',
    );
    return `failure at step ${before.job.steps[at]!.number}, after ${steps(at)} that succeeded`;
  });
  await checks.run('github.runner', async () => {
    const machine = db
      .prepare(`SELECT role, state FROM resources WHERE provider_id = ? AND holder = ? AND kind = 'machine'`)
      .get(job.machine_id, job.slot) as { role: string; state: string } | undefined;
    expect(machine?.role === 'original', 'there is no machine on record for this job');
    expect(before.job.runner_id !== null && before.job.runner_id === job.runner_id, 'GitHub names another runner');
    expect(before.job.runner_name === job.runner_name, 'the runner has another name at GitHub');
    return 'the same runner name and number on both sides; it was registered for this one job';
  });
  const pointsOf = (step: StepRow) => {
    const rows = db.prepare('SELECT * FROM points WHERE step_id = ?').all(step.id) as PointRow[];
    const usable = (role: string) => rows.find((p) => p.role === role && p.state === 'ready' && p.barrier_confirmed === 1);
    return { pre: usable('pre'), failure: usable('failure'), said: rows.map((p) => `${p.role} ${p.state}`).join(', ') || 'none' };
  };
  const ready = await checks.run('github.points', async () => {
    expect(failed !== undefined, 'no failed step was seen by the step shell');
    const { pre, failure, said } = pointsOf(failed!);
    expect(pre !== undefined && failure !== undefined, `points: ${said}`);
    return `ready after ${pre!.ready_ms} ms and ${failure!.ready_ms} ms`;
  });

  const open = async (): Promise<{ id: string; guest: DriverGuest; close: () => Promise<void> }> => {
    const id = inspections.request({ jobId: job.id, stepId: failed!.id, actor, key: newId('op') });
    holders.push(id);
    opened.add(id);
    const session = await until('the copy', patience + 60_000, () => {
      const row = db.prepare('SELECT * FROM inspection_sessions WHERE id = ?').get(id) as SessionRow;
      expect(!['failed', 'closing', 'closed', 'expired'].includes(row.state), `the copy did not open: ${row.error_code}`);
      return row.state === 'ready' && row;
    });
    const close = async () => {
      inspections.close(id, actor);
      opened.delete(id);
      await until('the end of a copy', patience, async () => !(await port.inventory()).some((t) => t.holder === id));
    };
    return { id, guest: new DriverGuest(port, session.machine_id!), close };
  };

  if (ready) {
    try {
      // A check that failed can leave a copy open, and the replays need its place.
      await copies().finally(() => {
        for (const id of opened) inspections.close(id, actor);
      });
      await again();
    } catch (error) {
      const why = error instanceof CheckFailed || error instanceof AppError ? error.message : providerCode(error);
      options.log(`      the rest was left out: ${why}`);
    }
    await checks.run('job.cleanup', async () => {
      const left = async () => (await port.inventory()).filter((t) => holders.includes(t.holder ?? '')).length;
      await until('the end of all copies', patience, async () => (await left()) === 0);
      return `${holders.length} copies were made, and no machine, network or disk of them is there`;
    });
  }
  await checks.run('github.unchanged', async () => {
    const after = await github.job(ref, job.github_job_id!);
    expect(recordOf(after) === recordOf(before), 'GitHub’s record of the job is not the same any more');
    // Other workflows can still be running for this commit. What had ended may not change, and the job may not come twice.
    const now = await github.checkRuns(ref, sha);
    const ended = checksBefore.filter((c) => c.conclusion !== null && c.name !== 'Midstep evidence');
    expect(
      ended.every((c) => now.some((n) => n.id === c.id && n.conclusion === c.conclusion)),
      'a check that had ended is not the same any more',
    );
    const ofJob = (list: typeof checksBefore) => list.filter((c) => c.name === before.job.name).length;
    expect(ofJob(now) === ofJob(checksBefore), 'there is another check with the name of the job');
    const own = now.filter((c) => c.name === 'Midstep evidence');
    expect(
      own.every((c) => c.conclusion === 'neutral'),
      'the check that Midstep adds is not neutral',
    );
    return `conclusion, attempt, runner and all ${steps(after.job.steps.length)} are the same, as are the ${ended.length} checks on the commit that had ended; the one that Midstep adds is neutral`;
  });

  async function copies(): Promise<void> {
    const a = await open();
    const facts = await a.guest.facts().catch(() => null);
    const printed = readPrinted(log);
    demo = facts !== null && printed !== null;
    show('log.start', printedBy(log, './fixtures/demo/setup.sh'));
    show('log.failed', printedBy(log, './fixtures/demo/assert-order.sh'));
    show('copy.step', (await inspections.probe(a.id, 'step', actor)).output);
    show('copy.postgres', (await inspections.probe(a.id, 'orders', actor)).output);
    const need = () => {
      if (facts === null) throw new CheckFailed('the demo is not running in the copy; this needs a job of the demo workflow');
      if (printed === null) throw new CheckFailed('the job’s log does not say what was in memory; run the demo workflow of this version');
      return { facts, printed };
    };
    await checks.run('inspect.memory', async () => {
      const { facts: copy, printed: original } = need();
      expect(!(await port.inventory()).some((t) => t.id === job.machine_id), 'the original machine is still there');
      expect(sha256(copy.nonce) === original.memorySha256, 'the value in memory is not the one in the job’s log');
      expect(copy.keeper === original.keeper, 'the process was started again');
      const later = await a.guest.facts();
      expect(later.count > copy.count, 'the process is not running');
      show(
        'copy.memory',
        `memory_sha256=${sha256(copy.nonce)}\nkeeper=${copy.keeper}\ncount=${copy.count}\n\nA moment later:\ncount=${later.count}`,
      );
      return 'the original is gone; same process number and start time as in the job’s log, the value has the hash printed there, and it counts on';
    });
    await checks.run('inspect.postgres', async () => {
      const { facts: copy, printed: original } = need();
      expect(copy.postgresStarted === original.postgresStarted, 'Postgres was started again');
      expect(copy.orders.includes('4|refund|-1250'), 'the bad row is not there');
      return 'server start time as in the job’s log, bad row present';
    });
    await checks.run('github.once', async () => {
      const { facts: copy } = need();
      expect(copy.checkRuns === 1, `the database says that the step ran ${copy.checkRuns} times`);
      const said = [...log.matchAll(/Process completed with exit code (\d+)\./g)].map((m) => Number(m[1]));
      expect(said.length === 1 && said[0] === failed!.exit_code, `GitHub's log has the exit codes ${said.join(', ') || 'none'}`);
      return `the database counted one run; exit code ${failed!.exit_code} in GitHub’s log and in Midstep’s record`;
    });
    await checks.run('inspect.workspace', async () => {
      const { output } = await inspections.probe(a.id, 'workspace', actor);
      show('copy.workspace', output);
      expect(output.includes(`commit ${sha}`), 'the workspace is at another commit');
      return `at ${sha.slice(0, 12)}`;
    });
    await checks.run('inspect.terminal', async () => terminal(a.id));
    await checks.run('copy.runner', async () => {
      const { output } = await inspections.probe(a.id, 'processes', actor);
      show('copy.processes', output);
      const names = output
        .split('\n')
        .slice(1)
        .flatMap((line) => line.trim().split(/\s+/).slice(3).join(' ') || []);
      expect(names.includes('postgres') && names.includes('keeper.sh'), 'the list of processes is not whole');
      const alive = names.filter((name) => /^(Runner\.|midstep-shell)/.test(name));
      expect(alive.length === 0, `${alive.length} of its programs are still alive`);
      return `none among ${names.length} processes; what the job started is there: Postgres and the keeper`;
    });
    await checks.run('copy.registration', async () => {
      expect(!(await github.knowsRunner(ref, job.runner_id!)), 'GitHub still has the registration');
      const kept = await a.guest.must(['/bin/bash', '-c', LEFT_OF_REGISTRATION]);
      expect(kept.trim() === '', `in the copy: ${kept.trim().split('\n').join(', ')}`);
      return 'GitHub answers that there is no such runner; none of the files that it kept its key in is in the copy';
    });

    const b = await open();
    await b.guest.bringReach();
    await a.guest.bringReach();
    const facts2 = await Promise.all([a, b].map(async ({ guest }) => port.machine(guest.machine)));
    const watch = options.packets ? await PacketWatch.start(facts2.flatMap((m) => m.nets.map((net) => net.ip))) : null;
    await checks.run('copy.isolation', async () => {
      const checkout = before.job.steps.find((step) => /checkout/i.test(step.name));
      expect(checkout?.conclusion === 'success', 'the job did not fetch anything, so nothing says that the original had a network');
      let tried = 0;
      for (const { guest } of [a, b]) {
        const test = await guest.reach();
        expect(test.reached.length === 0, `a copy reached ${test.reached.join(', ')}`);
        tried += test.tried;
        show('copy.network', test.said);
      }
      return `the original fetched the commit from GitHub; two copies tried ${tried} ways out and reached nothing`;
    });
    if (options.packets) {
      await checks.run('copy.packets', async () => {
        expect(watch !== null, 'packets cannot be captured here; this needs the server that runs virtax, tcpdump and the right to use it');
        const traffic = await watch!.since();
        expect(traffic.tried > 0, 'the copies sent nothing, so this shows nothing');
        expect(traffic.left === 0, `${traffic.left} packets of the copies left the server`);
        return `of ${traffic.tried} packets that the copies sent, none got past the server`;
      });
      watch?.stop();
    }
    await checks.run('copy.apart', async () => {
      const { facts: first } = need();
      const [one, two] = facts2;
      const things = (m: typeof one) => [m!.id, ...m!.nets.map((n) => n.network), ...m!.blocks.map((block) => block.disk)];
      const both = [...things(one), ...things(two)];
      expect(new Set(both).size === both.length, 'they share a machine, network or disk');
      // The step itself, once more in one copy only. It writes down that it ran.
      const directory = /^directory: (.+)$/m.exec((await inspections.probe(a.id, 'step', actor)).output)?.[1] ?? '';
      await a.guest.exec(['/bin/bash', '-c', 'cd "$1" && ./fixtures/demo/assert-order.sh', 'bash', directory], { user: 'runner' });
      const runs = [(await a.guest.facts()).checkRuns, (await b.guest.facts()).checkRuns];
      await Promise.all([a.close(), b.close()]);
      const c = await open();
      runs.push((await c.guest.facts()).checkRuns);
      await c.close();
      expect(runs.join() === [first.checkRuns + 1, first.checkRuns, first.checkRuns].join(), `runs of the step: ${runs.join(', ')}`);
      return `after a write in one: ${runs[0]} runs there, ${runs[1]} in the other, and ${runs[2]} in a third made afterwards from the same point`;
    });
  }

  async function terminal(session: string): Promise<string> {
    const { ticket } = inspections.issueTicket(session, actor);
    const { machine_id: machine } = inspections.redeemTicket(ticket, session, actor);
    let twice = '';
    try {
      inspections.redeemTicket(ticket, session, actor);
    } catch (error) {
      twice = error instanceof AppError ? error.code : 'error';
    }
    expect(twice === 'ticket_refused', 'the ticket worked twice');
    const stream = await port.openTerminal(machine, { columns: 120, rows: 24 });
    try {
      const query = `SELECT 'answer', 6 * 7, kind, amount_cents FROM orders WHERE id = 4`;
      await stream.write(
        `"$(ls -d /usr/lib/postgresql/*/bin | tail -1)/psql" -X -A -t -h /tmp/midstep-fixture -U midstep -d postgres -c "${query}"\n`,
      );
      let text = '';
      const reading = (async () => {
        for await (const chunk of stream.output) {
          text += new TextDecoder().decode(chunk);
          if (text.includes('answer|42|refund|-1250')) return true;
        }
        return false;
      })().catch(() => false);
      expect(await Promise.race([reading, sleep(15_000).then(() => false)]), 'the terminal did not answer');
      return 'the bad order came back; the second use of the ticket was refused';
    } finally {
      await stream.close().catch(() => undefined);
    }
  }

  async function again(): Promise<void> {
    const batch = async (count: number, patchId: string | null): Promise<AttemptRow[]> => {
      const id = replays.request({ jobId: job.id, stepId: failed!.id, count, patchId, actor, key: newId('op') });
      const rows = () => db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal').all(id) as AttemptRow[];
      holders.push(...rows().map((a) => a.id));
      await until('the end of the replays', (3 + count) * patience, () =>
        rows().every((a) => !['queued', 'launching', 'running'].includes(a.state)),
      );
      return rows();
    };
    await checks.run('job.replay', async () => {
      const rows = await batch(options.replays, null);
      show('replay.unchanged', rows[0]?.log);
      const same = rows.filter((a) => a.state === 'command_failed' && a.exit_code === failed!.exit_code);
      expect(same.length === rows.length, rows.map((a) => `${a.state} ${a.exit_code ?? a.error_code ?? ''}`.trim()).join(', '));
      expect(
        rows.every((a) => a.log?.includes('4|refund|-1250') === true),
        'a replay failed for another reason',
      );
      return `${same.length} of ${rows.length} ended with exit code ${failed!.exit_code} and named the same order`;
    });
    await checks.run('job.patch', async () => {
      const diff = readRepoFile('fixtures/demo/fix.patch');
      const patch = new Patches(db, clock, null).record({ id: actor }, job, { source: sha, target: 'fixtures/demo/fix.patch', diff });
      const [attempt] = await batch(1, patch);
      show('replay.change', diff);
      show('replay.changed', attempt?.log);
      expect(attempt?.state === 'passed', `the replay ended as ${attempt?.state} ${attempt?.error_code ?? ''}`);
      return 'exit code 0 with the change, from the same before-point; the job on GitHub stays failed';
    });
  }

  const time = (at: string | null | undefined) => (at === null || at === undefined ? Number.NaN : Date.parse(at));
  const first = Math.min(...before.job.steps.map((step) => time(step.started_at)).filter(Number.isFinite));
  const last = Math.max(...before.job.steps.map((step) => time(step.completed_at)).filter(Number.isFinite));
  return {
    checks: checks.list(),
    scenes: demo ? scenes : {},
    job: { url: before.job.html_url ?? '', sha, attempt: before.job.run_attempt, seconds: Math.round((last - first) / 1000) },
  };
}

function readPrinted(log: string): Printed | null {
  const value = (key: string) => new RegExp(`(?:^|\\s)${key}=(.+?)\\r?$`, 'm').exec(log)?.[1];
  const [memorySha256, keeper, postgresStarted] = [value('memory_sha256'), value('keeper'), value('postgres_started')];
  return memorySha256 === undefined || keeper === undefined || postgresStarted === undefined
    ? null
    : { memorySha256, keeper, postgresStarted };
}
