import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../../controller/src/config.ts';
import { AppError, systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, type ClusterInfo } from '../../controller/src/virtax/port.ts';
import { commitHere } from '../../scripts/commit.ts';
import { CheckFailed, expect } from './checks.ts';
import { cluster, database, forPortable, host, Missing, Usage } from './cluster.ts';
import { DRIVER_IMAGE } from './guest.ts';
import { judge, side, table } from './portable-words.ts';
import { findPortable } from './portable.ts';

const USAGE = `usage: npm run judge-portable -- [options]

Shows whether a machine that failed on one worker can be opened, and its step run again, on another one. A step fails on
worker A. Copies of the machine are then started on worker B, and as many on A to compare with. In each copy on either
worker the process in memory, the kernel, Postgres and its rows are compared with the original, and the step has to end with
the same exit code and the same output. Then the same from B to A. A copy that is not on the worker it was asked for ends the
test at once. It needs a cluster with two workers, and no GitHub. Everything that it makes is removed.

  --from NAME         the worker where the step fails first (the first one of the cluster)
  --to NAME           the worker where the copies go (the next one)
  --one-way           not back again from the second worker to the first
  --copies N          copies on each worker for each way, 1 to 50 (5)
  --image REF         the image of the machine (the same Postgres image as npm run judge)
  --json FILE         writes down everything that was seen
  --lose-with CMD     at the end the step fails once more, and this shell command takes the worker that it was on away
  --back-with CMD     and the one that brings it back. Only on a cluster that is yours alone.

Exit codes: 0 everything held, 1 something did not hold or something was left behind, 2 wrong usage,
3 something is missing, such as a second worker, or is not approved.`;

const say = (line = '') => console.log(line);

const given = () => {
  try {
    return parseArgs({
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        'one-way': { type: 'boolean', default: false },
        copies: { type: 'string' },
        image: { type: 'string' },
        json: { type: 'string' },
        'lose-with': { type: 'string' },
        'back-with': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'wrong usage');
    process.exit(2);
  }
};
const values = given();

/** Two workers that take machines and run the same kind of them. Without that there is nothing to test. */
function pair(nodes: ClusterInfo['nodes']): { from: string; to: string } {
  const open = nodes.filter((node) => node.open);
  for (const name of [values.from, values.to])
    if (name !== undefined && !open.some((node) => node.name === name)) throw new Usage(`no worker ${name} takes machines on this cluster`);
  const from = open.find((node) => (values.from === undefined ? node.name !== values.to : node.name === values.from));
  const to = open.find(
    (node) => node.name !== from?.name && node.architecture === from?.architecture && (values.to === undefined || node.name === values.to),
  );
  if (from === undefined || to === undefined) {
    throw new Missing(
      `This needs two workers of the same architecture that take machines, and this cluster has ${open.length} worker(s) that do. Nothing was made.`,
    );
  }
  return { from: from.name, to: to.name };
}

const shell = (command: string) => async (): Promise<void> => {
  const ended = await new Promise<number | null>((resolve, reject) => {
    spawn(command, { shell: true, stdio: ['ignore', 'inherit', 'inherit'] })
      .once('error', reject)
      .once('exit', resolve);
  });
  expect(ended === 0, `the command that was given for a worker ended with ${ended}`);
};

async function run(): Promise<number> {
  const copies = values.copies === undefined ? 5 : Number(values.copies);
  if (!Number.isInteger(copies) || copies < 1 || copies > 50) throw new Usage('--copies must be a whole number from 1 to 50');
  const [away, back] = [values['lose-with'], values['back-with']];
  if ((away === undefined) !== (back === undefined)) throw new Usage('--lose-with and --back-with go together');
  const image = values.image ?? process.env['MIDSTEP_DRIVER_IMAGE'] ?? DRIVER_IMAGE;
  const config = forPortable(loadConfig(process.env));
  const port = await cluster(config);
  try {
    if (config.limits.machines < 2) throw new Missing('This needs room for two machines at a time. MIDSTEP_MAX_MACHINES sets that.');
    const { from, to } = pair((await port.cluster()).nodes);
    const found = await host(port);
    if ((await port.inventory()).length > 0)
      throw new Missing('Things of an earlier run are still there. Look with cleanup-plan, remove with cleanup-owned.');
    for (const suffix of ['', '-wal', '-shm']) rmSync(config.database + suffix, { force: true });
    const db = database(config.database);
    const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
    const routes = values['one-way']
      ? [{ from, to }]
      : [
          { from, to },
          { from: to, to: from },
        ];

    say(`PORTABLE: does a failed machine open on another worker?
  cluster      virtax ${found.virtaxBuild}, ${found.workers} workers, ${found.architecture}, answers in ${found.apiMs} ms
  image        ${image}
  ways         ${routes.map((route) => `${route.from} to ${route.to}`).join(', then ')}; ${copies} copies on each worker for each
  namespace    ${config.infra.namespace} (everything made carries it, and all of it is removed at the end)
`);
    const stop = new AbortController();
    const interrupt = () => {
      say('Stopping, and removing everything …');
      stop.abort();
    };
    process.once('SIGINT', interrupt).once('SIGTERM', interrupt);
    const startedAt = new Date();
    const log = (line: string) => say(`${String(Math.round((Date.now() - startedAt.getTime()) / 1000)).padStart(4)} s  ${line}`);
    try {
      const { routes: seen, clean } = await findPortable(runtime, {
        image,
        routes,
        copies,
        signal: stop.signal,
        log,
        ...(away === undefined || back === undefined ? {} : { lose: { away: shell(away), back: shell(back) } }),
      });
      const answer = judge(seen);
      say(`\n${table(seen, answer).join('\n')}`);
      if (values.json !== undefined) {
        mkdirSync(dirname(values.json), { recursive: true });
        const record = {
          schema: 'midstep.portable/1',
          startedAt: startedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          gitSha: commitHere(),
          host: found,
          image,
          answer,
          routes: seen.map((route) => ({ ...route, summary: [side(route, route.to), side(route, route.from)] })),
          nothingLeft: clean,
        };
        writeFileSync(values.json, `${JSON.stringify(record, null, 2)}\n`);
        say(`\nWritten: ${join(values.json)}`);
      }
      if (clean) say('\nNothing that was made is left.');
      return answer.holds && clean ? 0 : 1;
    } finally {
      db.close();
    }
  } finally {
    await port.close();
  }
}

if (values.help) {
  say(USAGE);
  process.exit(0);
}
try {
  process.exitCode = await run();
} catch (error) {
  const explained = error instanceof Missing || error instanceof Usage || error instanceof ConfigError;
  const known = explained || error instanceof CheckFailed || error instanceof AppError;
  const what = error instanceof ProviderError ? `the cluster said ${error.code}` : error instanceof Error ? error.name : 'unknown error';
  console.error(known ? error.message : `failed: ${what}`);
  process.exitCode = error instanceof Usage ? 2 : explained ? 3 : 1;
}
