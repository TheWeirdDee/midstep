// Looks at the failed job of an independent repository, next to the controller that ran it. It asks for copies and
// replays the way `make judge-full` does: through the same classes as the web app, and the running controller makes them.
// node examine.ts JOB FIX_COMMIT, with the controller's settings. GitHub is only read.
import { stripVTControlCharacters } from 'node:util';
const root = '/opt/midstep';
const { loadConfig } = await import(`${root}/controller/src/config.ts`);
const { openDatabase } = await import(`${root}/controller/src/db/open.ts`);
const { newId, systemClock } = await import(`${root}/controller/src/domain/core.ts`);
const { GitHubClient } = await import(`${root}/controller/src/github/client.ts`);
const { refOf } = await import(`${root}/controller/src/queue/jobs.ts`);
const { Patches } = await import(`${root}/controller/src/replay/patches.ts`);
const { Runtime } = await import(`${root}/controller/src/runtime.ts`);
const { connectSdk } = await import(`${root}/controller/src/virtax/sdk.ts`);
const { DriverGuest } = await import(`${root}/bench/src/guest.ts`);
const { until } = await import(`${root}/bench/src/wait.ts`);

const [jobId, fix] = process.argv.slice(2);
const config = loadConfig(process.env);
const port = await connectSdk(config.infra);
const db = openDatabase(config.database);
const { app } = config.github;
const github = GitHubClient.fromFile({ appId: app.id, privateKeyFile: app.privateKeyFile, clock: systemClock });
const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
await runtime.capabilities.refresh();
const { inspections, replays } = runtime;
const patches = new Patches(db, systemClock, github);

const lead = db.prepare('SELECT expires_at FROM leader').get();
if (lead === undefined || lead.expires_at < Date.now()) throw new Error('no controller is running');
const job = db.prepare(`SELECT * FROM jobs WHERE id = ? AND source = 'github' AND state = 'failed'`).get(jobId);
if (job === undefined) throw new Error('no such failed job');
const repo = db.prepare('SELECT * FROM repos WHERE id = ?').get(job.repo_id);
const actor = db.prepare('SELECT user_id AS id FROM repo_members WHERE repo_id = ? LIMIT 1').get(job.repo_id).id;
const ref = refOf(repo);
const step = db.prepare(`SELECT * FROM steps WHERE job_id = ? AND coverage = 'observed' AND state = 'failed'`).get(job.id);

let bad = 0;
const check = (name: string, ok: boolean, saw: string) => {
  if (!ok) bad += 1;
  console.log(`| ${name} | ${ok ? 'pass' : 'FAIL'} | ${saw} |`);
};
const show = (title: string, text: string) => console.log(`\n### ${title}\n\n\`\`\`\n${stripVTControlCharacters(text).trimEnd()}\n\`\`\`\n`);
const recordOf = ({ status, job: j }: any) => JSON.stringify([status, j.conclusion, j.run_attempt, j.runner_id, j.runner_name, j.steps]);

console.log(`started ${new Date().toISOString()}\nrepository ${repo.full_name}\nrun ${job.run_url}\ncommit ${job.head_sha}\nfix ${fix}\n`);
const before = await github.job(ref, job.github_job_id);
const log: string = await github.jobLog(ref, job.github_job_id);
const failing = before.job.steps.filter((s: any) => s.conclusion === 'failure').map((s: any) => `${s.number} ${s.name}`);
check('GitHub says that the job failed at the test', before.job.conclusion === 'failure' && failing.join() === '6 Test', failing.join());
check('GitHub gave the job to the runner that Midstep registered for it', before.job.runner_id === job.runner_id && before.job.runner_name === job.runner_name, before.job.runner_name);
const points = db.prepare('SELECT role, state, ready_ms, barrier_confirmed FROM points WHERE step_id = ?').all(step.id);
check('There is a point from before the test and one from after it', ['pre', 'failure'].every((r) => points.some((p: any) => p.role === r && p.state === 'ready' && p.barrier_confirmed === 1)), points.map((p: any) => `${p.role} ${p.state} after ${p.ready_ms} ms`).join(', '));

// The failed machine, opened.
const holders: string[] = [];
const session = inspections.request({ jobId: job.id, stepId: step.id, actor, key: newId('op') });
holders.push(session);
try {
  const copy = await until('the copy', 120_000, () => {
    const row = db.prepare('SELECT * FROM inspection_sessions WHERE id = ?').get(session);
    if (['failed', 'closing', 'closed', 'expired'].includes(row.state)) throw new Error(`the copy did not open: ${row.error_code}`);
    return row.state === 'ready' && row;
  });
  const guest = new DriverGuest(port, copy.machine_id);
  check('The original machine is gone', !(await port.inventory()).some((t: any) => t.id === job.machine_id), 'virtax does not list it');
  const processes: string = (await inspections.probe(session, 'processes', actor)).output;
  const workspace: string = (await inspections.probe(session, 'workspace', actor)).output;
  check('No program of GitHub’s runner is alive in the copy', !/Runner\.|midstep-shell/.test(processes), `${processes.trim().split('\n').length - 1} processes`);
  check('The workspace is at the commit that GitHub ran', workspace.includes(`commit ${job.head_sha}`), job.head_sha.slice(0, 12));

  const { ticket } = inspections.issueTicket(session, actor);
  const { machine_id } = inspections.redeemTicket(ticket, session, actor);
  const stream = await port.openTerminal(machine_id, { columns: 140, rows: 40 });
  let said = '';
  const reading = (async () => {
    for await (const chunk of stream.output) said += new TextDecoder().decode(chunk);
  })().catch(() => undefined);
  await stream.write('curl -s 127.0.0.1:4100/health; echo\n');
  await until('the first answer', 15_000, () => /"started":"[^"]+"/.test(said));
  await stream.write('curl -s 127.0.0.1:4100/carts/c-1002; echo\n');
  await until('the second answer', 15_000, () => /"voucher":/.test(said));
  await stream.close().catch(() => undefined);
  await reading;
  const inLog = /started: '([^']+)'/.exec(log)?.[1];
  const inCopy = /"started":"([^"]+)"/.exec(said)?.[1];
  check('The service in the copy was not started again', inLog !== undefined && inLog === inCopy, `in the job’s log ${inLog}, in the copy ${inCopy}`);
  check('The cart that broke the test is still in its memory', /"voucher":\s*\d/.test(said), 'asked in a terminal, see below');

  await guest.bringReach();
  const reach = await guest.reach();
  check('The copy reaches nothing outside', reach.reached.length === 0, `${reach.tried} ways out tried, ${reach.reached.length} worked`);
  show('Processes in the copy', processes);
  show('Typed into a terminal in the copy', said);
} finally {
  inspections.close(session, actor);
}
await until('the end of the copy', 60_000, async () => !(await port.inventory()).some((t: any) => t.holder === session));

// The failed step again.
const batch = async (count: number, patchId: string | null) => {
  const id = replays.request({ jobId: job.id, stepId: step.id, count, patchId, actor, key: newId('op') });
  const rows = () => db.prepare('SELECT * FROM replay_attempts WHERE batch_id = ? ORDER BY ordinal').all(id);
  holders.push(...rows().map((a: any) => a.id));
  await until('the end of the replays', (3 + count) * 60_000, () => rows().every((a: any) => !['queued', 'launching', 'running'].includes(a.state)));
  return rows();
};
const same = await batch(5, null);
const again = same.filter((a: any) => a.state === 'command_failed' && a.exit_code === step.exit_code && a.log.includes('c-1002 costs 942.3000000000001'));
check('Replays of the unchanged step fail as on GitHub', again.length === same.length, `${again.length} of ${same.length} with exit code ${step.exit_code} and "c-1002 costs 942.3000000000001"`);
const { commits } = await patches.later(job);
check('Midstep lists the later commit on GitHub', commits.some((c: any) => c.sha === fix), `${commits.length} later commit`);
const patchId = await patches.create({ id: actor }, job, fix);
const patch = db.prepare('SELECT status, files_json, reasons_json FROM patches WHERE id = ?').get(patchId);
check('Its change may be replayed', patch.status === 'accepted', `${patch.status}: ${patch.files_json} ${patch.reasons_json}`);
const [fixed] = await batch(1, patchId);
check('With that commit the step passes', fixed.state === 'passed' || fixed.exit_code === 0, `${fixed.state}, exit code ${fixed.exit_code}`);
show('The unchanged step, first replay', same[0].log);
show('The step with the later commit', fixed.log);

await until('the end of all copies', 120_000, async () => !(await port.inventory()).some((t: any) => holders.includes(t.holder ?? '')));
check('Nothing of the copies is left on the cluster', true, `${holders.length} copies were made`);
const after = await github.job(ref, job.github_job_id);
check('GitHub’s record of the job is the same as before', recordOf(after) === recordOf(before), `${after.job.conclusion}, attempt ${after.job.run_attempt}`);
console.log(`\nfinished ${new Date().toISOString()}, ${bad} failed`);
db.close();
await port.close();
process.exitCode = bad === 0 ? 0 : 1;
