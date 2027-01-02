import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { ConfigError, loadConfig } from '../../controller/src/config.ts';
import { adoptEvidence } from '../../controller/src/domain/capabilities.ts';
import { AppError, systemClock } from '../../controller/src/domain/core.ts';
import { CAPTURES_MAX, INTERVAL_MIN_MS } from '../../controller/src/onset/search.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError } from '../../controller/src/virtax/port.ts';
import { commitHere } from '../../scripts/commit.ts';
import { CheckFailed } from './checks.ts';
import { cluster, database, DRIVER_DB, forOnset, host, Missing, Usage } from './cluster.ts';
import { DRIVER_IMAGE, readRepoFile } from './guest.ts';
import { findOnset, timeline, TruthReader } from './onset.ts';

const FIXTURES = fileURLToPath(new URL('../../fixtures/onset/', import.meta.url));
const names = readdirSync(FIXTURES).sort();

const USAGE = `usage: npm run onset -- --script FILE | --fixture NAME [options]

Runs a step on an approved cluster until it fails, captures that run again and again while it goes on, and looks for the
moment from which no copy of it passes any more. It needs no GitHub job, and removes everything that it made.

  --script FILE       a program with a #! line, such as a shell script, in this directory or below it. It is the step, and
                      runs in /work
  --fixture NAME      one of ours, which notes its true moment for comparison: ${names.join(', ')}
  --image REF         the image of the machine (the same Postgres image as npm run judge)
  --interval MS       how often the run is captured, from ${INTERVAL_MIN_MS} (worked out from the time that the step takes)
  --copies K          how many copies each moment gets that matters, 1 to 40 (12)
  --copies-max K      how many the two ends of the answer get at most, until they differ clearly, 1 to 40 (30)
  --recordings N      how many runs are recorded at most until one fails, 1 to 12 (12)
  --settle WHICH      guest: make the memory of a copy ready from inside it. none: leave it as it is (guest)
  --stop WHEN         with guest, when the step is stopped for that: never, write or all (write)
  --json FILE         writes down everything that was seen

Exit codes: 0 there is an answer, 1 there is none or something was left behind, 2 wrong usage, 3 something is missing or not
approved.`;

const say = (line = '') => console.log(line);

const given = () => {
  try {
    return parseArgs({
      options: {
        script: { type: 'string' },
        fixture: { type: 'string' },
        image: { type: 'string' },
        interval: { type: 'string' },
        copies: { type: 'string' },
        'copies-max': { type: 'string' },
        recordings: { type: 'string' },
        settle: { type: 'string', default: 'guest' },
        stop: { type: 'string', default: 'write' },
        json: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'wrong usage');
    process.exit(2);
  }
};
const values = given();

const whole = (name: 'interval' | 'copies' | 'copies-max' | 'recordings', min: number, max: number): number | null => {
  const text = values[name];
  if (text === undefined) return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) throw new Usage(`--${name} must be a whole number from ${min} to ${max}`);
  return value;
};
function oneOf<T extends string>(name: 'settle' | 'stop', allowed: readonly T[]): T {
  const found = allowed.find((value) => value === values[name]);
  if (found === undefined) throw new Usage(`--${name} must be ${allowed.join(', ')}`);
  return found;
}

/** The step, read before anything is contacted. */
function step(): { name: string; script: string } {
  const { script, fixture } = values;
  if ((script === undefined) === (fixture === undefined)) throw new Usage('Give one of --script and --fixture. See --help.');
  if (fixture !== undefined) {
    const name = names.find((ours) => ours === fixture);
    if (name === undefined) throw new Usage(`--fixture must be one of ${names.join(', ')}`);
    return { name, script: readRepoFile(`fixtures/onset/${name}`) };
  }
  if (!existsSync(script!)) throw new Usage(`there is no file ${script}`);
  // The file goes to another machine. So a path that somebody, or a program, got wrong must not reach any file there is.
  const [here, path] = [realpathSync(process.cwd()), realpathSync(script!)];
  if (!path.startsWith(here.endsWith(sep) ? here : here + sep)) throw new Usage('the script must be in this directory or below it');
  const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  if (!text.startsWith('#!/')) throw new Usage('the script needs a first line that says what runs it, such as #!/bin/bash');
  return { name: basename(script!), script: text };
}

async function run(): Promise<number> {
  const { name, script } = step();
  const asked = {
    intervalMs: whole('interval', INTERVAL_MIN_MS, 60_000),
    copies: whole('copies', 1, 40) ?? 12,
    copiesMax: whole('copies-max', 1, 40) ?? 30,
    recordings: whole('recordings', 1, 12) ?? 12,
    settle: oneOf('settle', ['guest', 'none']),
    stop: oneOf('stop', ['never', 'write', 'all']),
  };
  const image = values.image ?? process.env['MIDSTEP_DRIVER_IMAGE'] ?? DRIVER_IMAGE;
  const base = loadConfig(process.env);
  const config = forOnset(base);
  const port = await cluster(config);
  const found = await host(port);
  if ((await port.inventory()).length > 0)
    throw new Missing('Things of an earlier search are still there. Look with cleanup-plan, remove with cleanup-owned.');
  for (const suffix of ['', '-wal', '-shm']) rmSync(config.database + suffix, { force: true });
  const db = database(config.database);
  // Copies stay switched off until a run of the driver has shown on this very cluster that they are isolated. Those files
  // are only read: a controller may be running on one of them, and it may be older than this.
  for (const path of [DRIVER_DB, base.database]) {
    if (!existsSync(path)) continue;
    const other = new Database(path, { readonly: true });
    adoptEvidence(other, db);
    other.close();
  }
  const truth = new TruthReader();
  const runtime: Runtime = new Runtime({
    db,
    config,
    clock: systemClock,
    port,
    github: null,
    log: { info: () => undefined, warn: () => undefined, error: (data, message) => say(`${message} ${JSON.stringify(data)}`) },
    onset: { alone: true, recorded: truth.read(() => port) },
  });
  await runtime.capabilities.refresh();
  if (runtime.capabilities.features().find(({ key }) => key === 'replay')?.enabled !== true)
    throw new Missing('It has not been shown on this cluster yet that copies are isolated. Run this first, here: npm run judge');

  const { limits } = config;
  say(`FIND THE MOMENT: a real step on a real cluster, without GitHub.
  cluster      virtax ${found.virtaxBuild}, ${found.workers} worker(s), ${found.architecture}, answers in ${found.apiMs} ms
  step         ${name}
  image        ${image}
  at most      ${limits.machines} machines, ${limits.points} points, ${asked.recordings} recordings, ${asked.copies} copies of each moment (${Math.max(asked.copies, asked.copiesMax)} at the two ends)
  memory       ${asked.settle === 'guest' ? `made ready in each copy, the step stopped: ${asked.stop}` : 'left as it is in each copy'}
  namespace    ${config.infra.namespace} (everything made carries it, and all of it is removed at the end)
`);
  if (limits.points < CAPTURES_MAX + 2)
    say(`With ${limits.points} points at a time a run gets fewer than ${CAPTURES_MAX} captures. MIDSTEP_MAX_POINTS sets that.\n`);
  const stop = new AbortController();
  const interrupt = () => {
    say('Stopping, and removing everything …');
    stop.abort();
  };
  process.once('SIGINT', interrupt).once('SIGTERM', interrupt);
  const startedAt = new Date();
  const log = (line: string) => say(`${String(Math.round((Date.now() - startedAt.getTime()) / 1000)).padStart(4)} s  ${line}`);
  try {
    const { findings, clean } = await findOnset(runtime, { image, name, script, ...asked, truth, signal: stop.signal, log });
    say(`\n${timeline(findings).join('\n')}`);
    if (values.json !== undefined) {
      mkdirSync(dirname(values.json), { recursive: true });
      const record = {
        schema: 'midstep.onset/1',
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        gitSha: commitHere(),
        host: found,
        image,
        limits: { machines: limits.machines, points: limits.points },
        ...findings,
        nothingLeft: clean,
      };
      writeFileSync(values.json, `${JSON.stringify(record, null, 2)}\n`);
      say(`\nWritten: ${join(values.json)}`);
    }
    if (clean) say('\nNothing that was made is left.');
    return clean && findings.state === 'completed' && findings.verdict?.kind !== 'undecided' ? 0 : 1;
  } finally {
    db.close();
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
