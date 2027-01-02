import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../../controller/src/config.ts';
import { AppError, systemClock } from '../../controller/src/domain/core.ts';
import { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError } from '../../controller/src/virtax/port.ts';
import { commitHere } from '../../scripts/commit.ts';
import { CheckFailed } from './checks.ts';
import { cluster, database, forCold, host, Missing, Usage } from './cluster.ts';
import { fisher, judge, summary, table } from './cold-words.ts';
import { findCold } from './cold.ts';
import { DRIVER_IMAGE } from './guest.ts';

const OFFSETS_US = [200, 3000];
const RACE_MS = 5000;
const CAPTURE_AT_MS = 2200;

const USAGE = `usage: npm run cold-copies -- [options]

Shows whether programs in copies of a machine have the same time as in the machine itself. Two workers race for a number in a
machine that is never captured, and then in many copies of one point that was made well before the race is decided. It needs
no GitHub and no earlier run of anything else, and removes everything that it made.

  --runs N            races without any capture, for each of the two gaps, 4 to 100 (12)
  --copies K          copies for each of the two gaps, 4 to 200 (24)
  --at-once N         copies at a time, 1 to 3, as far as the limits allow (3). With 1 they cannot disturb each other
  --image REF         the image of the machine, with bash and perl in it (the same Postgres image as npm run judge)
  --json FILE         writes down everything that was seen

Exit codes: 0 it was measured, whatever the answer is, 1 it could not be measured or something was left behind, 2 wrong usage,
3 something is missing or not approved.`;

const say = (line = '') => console.log(line);

const given = () => {
  try {
    return parseArgs({
      options: {
        runs: { type: 'string' },
        copies: { type: 'string' },
        'at-once': { type: 'string' },
        image: { type: 'string' },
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
const whole = (name: 'runs' | 'copies' | 'at-once', fallback: number, min: number, max: number): number => {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (!Number.isInteger(value) || value < min || value > max) throw new Usage(`--${name} must be a whole number from ${min} to ${max}`);
  return value;
};

async function run(): Promise<number> {
  const asked = { runs: whole('runs', 12, 4, 100), copies: whole('copies', 24, 4, 200), atOnce: whole('at-once', 3, 1, 3) };
  const image = values.image ?? process.env['MIDSTEP_DRIVER_IMAGE'] ?? DRIVER_IMAGE;
  const config = forCold(loadConfig(process.env));
  const port = await cluster(config);
  if (config.limits.machines < 2) throw new Missing('This needs room for two machines at a time. MIDSTEP_MAX_MACHINES sets that.');
  const found = await host(port);
  if ((await port.inventory()).length > 0)
    throw new Missing('Things of an earlier run are still there. Look with cleanup-plan, remove with cleanup-owned.');
  for (const suffix of ['', '-wal', '-shm']) rmSync(config.database + suffix, { force: true });
  const db = database(config.database);
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });

  say(`COLD COPIES: does a copy behave like the machine it was taken of?
  cluster      virtax ${found.virtaxBuild}, ${found.workers} worker(s), ${found.architecture}, answers in ${found.apiMs} ms
  image        ${image}
  races        two workers, the second one ${OFFSETS_US.join(' or ')} us later; ${asked.runs} without a capture, then ${asked.copies} copies, for each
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
    const timing = { offsetsUs: OFFSETS_US, raceMs: RACE_MS, captureAtMs: CAPTURE_AT_MS };
    const { findings, clean } = await findCold(runtime, { image, ...asked, ...timing, signal: stop.signal, log });
    const answer = judge(findings.races, findings.touched);
    say(`\n${table(findings.races, findings.touched, answer).join('\n')}`);
    if (findings.touchedProblem !== null) say(`  There is no table of touched pages: ${findings.touchedProblem}.`);
    if (findings.atOnce > 1)
      say(`  Up to ${findings.atOnce} copies ran at a time. --at-once 1 rules out that they slowed each other down.`);
    if (values.json !== undefined) {
      mkdirSync(dirname(values.json), { recursive: true });
      const record = {
        schema: 'midstep.cold-copies/1',
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        gitSha: commitHere(),
        host: found,
        image,
        asked: { ...asked, ...timing },
        answer,
        ...findings,
        races: findings.races.map((race) => {
          const [uncaptured, copies] = [summary(race.uncaptured), summary(race.copies)];
          const fisherP = fisher(uncaptured.passed, uncaptured.of, copies.passed, copies.of);
          return { ...race, summary: { uncaptured, copies, fisherP } };
        }),
        nothingLeft: clean,
      };
      writeFileSync(values.json, `${JSON.stringify(record, null, 2)}\n`);
      say(`\nWritten: ${join(values.json)}`);
    }
    if (clean) say('\nNothing that was made is left.');
    return clean ? 0 : 1;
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
