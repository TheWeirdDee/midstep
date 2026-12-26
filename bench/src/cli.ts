import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { buildServer } from '../../controller/src/api/server.ts';
import { makeLocalLink } from '../../controller/src/auth/auth.ts';
import { loadConfig, ConfigError, type Config } from '../../controller/src/config.ts';
import { openDatabase, type Db } from '../../controller/src/db/open.ts';
import { adoptEvidence } from '../../controller/src/domain/capabilities.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import type { JobRow } from '../../controller/src/domain/rows.ts';
import { Evidence } from '../../controller/src/evidence/evidence.ts';
import { GitHubClient } from '../../controller/src/github/client.ts';
import { Runtime, type Log } from '../../controller/src/runtime.ts';
import type { OwnedThing, VirtaxPort } from '../../controller/src/virtax/port.ts';
import { connectSdk } from '../../controller/src/virtax/sdk.ts';
import { drive } from './driver.ts';
import { examine } from './github.ts';
import { build, buildGitHub, load, write, writeGitHub, type Recorded } from './report.ts';

/** Official image, by digest, so that a judge's cluster needs nothing of ours in a registry. */
const DRIVER_IMAGE = 'docker.io/library/postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57';
const RECORDED = 'results/raw/driver.json';
const DRIVER_DB = 'var/driver.db';
const BROKER_DB = 'var/broker.db';
const ORDER: Record<OwnedThing['kind'], number> = { machine: 0, point: 1, disk: 2, network: 3 };

const USAGE = `usage: node bench/src/cli.ts COMMAND [options]

  capabilities    what the approved cluster is, and what has been shown on it (reads only)
  judge           driver mode: the whole mechanism on an approved cluster, without GitHub, then clean up
                    --replays N (3)   --image REF   --captures N   --pairs N
                    --broker: with the runner image and the host broker, in the place of the controller
                    --open: then keeps the failed run open in the web app on this computer, until Ctrl+C
  test-live       the same with 30 captures and 5 pairs for the timings
                    --captures N   --pairs N   --replays N   --image REF
  judge-full      GitHub mode: looks at the newest failed GitHub job of the controller running here, at copies of its
                  machine, and at replays of its last step
                    --job ID   --replays N (3)
                  With --packets, judge and judge-full also watch the server's network devices for packets of a copy.
                  That works only on the server that runs virtax, with tcpdump and the right to use it.
  results         writes results/ again from the recorded run (no cluster needed)
  cleanup-plan    lists what this installation has on the cluster (reads only)
  cleanup-owned   deletes exactly that list
                    --yes

Exit codes: 0 all right, 1 a check failed, 2 wrong usage, 3 something is missing or not approved.`;

class Missing extends Error {}
const say = (line = '') => console.log(line);

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    replays: { type: 'string' },
    captures: { type: 'string' },
    pairs: { type: 'string' },
    image: { type: 'string' },
    job: { type: 'string' },
    broker: { type: 'boolean', default: false },
    packets: { type: 'boolean', default: false },
    open: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
const count = (name: 'replays' | 'captures' | 'pairs', fallback: number, max: number): number => {
  const value = values[name] === undefined ? fallback : Number(values[name]);
  if (!Number.isInteger(value) || value < 0 || value > max) throw new Missing(`--${name} must be a whole number up to ${max}`);
  return value;
};

/** One check waits for a replay to run out of time. */
const sooner = (config: Config): Config => ({ ...config, limits: { ...config.limits, replayTimeoutMs: 20_000 } });

/** The driver works in a namespace and a database of its own, apart from a controller on the same cluster. */
const forDriver = (config: Config): Config => ({
  ...config,
  database: DRIVER_DB,
  infra: { ...config.infra, namespace: `${config.infra.namespace.slice(0, 24)}-driver` },
});

/** Served to this computer and nobody else, whatever the settings say about a controller here. */
const onlyHere = (config: Config): Config => ({
  ...config,
  host: '127.0.0.1',
  publicOrigin: `http://127.0.0.1:${config.port}`,
  trustProxy: false,
  localLogin: true,
});

/** A point of the driver's lives for an hour, so the run is not kept open longer than that. */
const OPEN_MINUTES = 50;
async function keepOpen(db: Db, config: Config): Promise<void> {
  const link = () => say(`\n  ${makeLocalLink(db, systemClock, config)}\n`);
  say('\nThe failed run is open in the web app. Only this computer can reach it. This link signs you in, once, within 5 minutes:');
  link();
  say(
    `Press Enter for another link. Type q and Enter, or press Ctrl+C, to remove everything and stop. That also happens after ${OPEN_MINUTES} minutes.`,
  );
  const lines = createInterface({ input: process.stdin });
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, OPEN_MINUTES * 60_000);
    const stop = () => {
      clearTimeout(timer);
      resolve();
    };
    process.once('SIGINT', stop).once('SIGTERM', stop);
    lines.on('line', (line) => (line.trim() === 'q' ? stop() : link()));
  });
  lines.close();
  say('\nRemoving everything …');
}

async function cluster(config: Config): Promise<VirtaxPort> {
  const { infra } = config;
  if (infra.state === 'locked') {
    throw new Missing(
      [
        infra.message,
        '',
        'Needed, in the environment or in .env:',
        '  LIVE_INFRA_APPROVED=true      the owner of the cluster agrees that machines are made on it',
        '  LIVE_INFRA_TARGET=ADDRESS     the cluster that was agreed on, the same as VIRTAX_API',
        '  VIRTAX_API=ADDRESS            its API, such as 10.0.0.5 (without a port)',
        '  VIRTAX_API_KEY=KEY            an operator key; it is not printed or stored',
        '',
        'Nothing was contacted and nothing was made.',
      ].join('\n'),
    );
  }
  return connectSdk(infra);
}

function database(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  return openDatabase(path);
}

const git = (...args: string[]): string | null => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/** Which code this is, marked if it was changed since. The results are not code, and a run before this one wrote them. */
function commitHere(): string | null {
  const commit = git('rev-parse', 'HEAD');
  return commit === null || (git('status', '--porcelain', '--', '.', ':!results') ?? '') === '' ? commit : `${commit}-dirty`;
}

async function host(port: VirtaxPort): Promise<Recorded['host']> {
  const info = await port.cluster();
  const answers: number[] = [];
  for (let i = 0; i < 9; i += 1) {
    const asked = performance.now();
    await port.cluster();
    answers.push(performance.now() - asked);
  }
  const said = process.env['MIDSTEP_HOST_VIRTUALIZATION'];
  return {
    virtaxBuild: info.build,
    sdkVersion: info.sdkVersion,
    architecture: [...new Set(info.nodes.flatMap((node) => node.architecture ?? []))].join(', ') || 'unknown',
    workers: info.nodes.filter((node) => node.worker).length,
    virtualization: said === 'nested' || said === 'bare-metal' ? said : 'unknown',
    apiMs: Math.round(answers.sort((a, b) => a - b)[4]! * 10) / 10,
  };
}

async function capabilities(): Promise<number> {
  const config = loadConfig(process.env);
  const port = await cluster(config);
  const db = database(config.database);
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  await runtime.capabilities.refresh();
  const { virtaxBuild, sdkVersion, workers, architecture } = await host(port);
  say(`virtax ${virtaxBuild}, SDK ${sdkVersion}, ${workers} worker(s), ${architecture}\n`);
  const driver = database(DRIVER_DB);
  const shown = new Runtime({ db: driver, config: forDriver(config), clock: systemClock, port, github: null });
  await shown.capabilities.refresh();
  for (const [who, list] of [
    ['controller', runtime.capabilities.list()],
    ['driver', shown.capabilities.list()],
  ] as const) {
    say(`${who}:`);
    for (const c of list) say(`  ${c.key.padEnd(18)} ${c.status.padEnd(17)} ${c.checkedAt ?? ''}`);
  }
  await port.close();
  return 0;
}

async function judge(defaults: { captures: number; pairs: number }): Promise<number> {
  const { broker, open } = values;
  const base = loadConfig(process.env);
  if (open && broker) throw new Missing('--open is for this computer only, and --broker listens on an address. Choose one.');
  if (open && !existsSync(join(base.webDist, 'index.html'))) throw new Missing('The web app is not built. Run: npm run build');
  // The host service knows one controller and one namespace. With --broker this run takes the place of that controller.
  const config = broker ? sooner({ ...base, database: BROKER_DB }) : open ? onlyHere(forDriver(base)) : sooner(forDriver(base));
  const runner = base.infra.state === 'approved' ? base.infra.runnerImage : null;
  if (broker && base.infra.state === 'approved') {
    if (base.brokerSecret === null) throw new Missing('--broker needs MIDSTEP_BROKER_SECRET, the value that the host service has.');
    if (values.image === undefined && runner === null) throw new Missing('--broker needs the runner image, in MIDSTEP_RUNNER_IMAGE.');
  }
  const options = {
    broker,
    packets: values.packets,
    // Whoever only wants to see the failed run does not have to wait for these.
    lifecycle: !open,
    image: values.image ?? (broker ? runner : process.env['MIDSTEP_DRIVER_IMAGE']) ?? DRIVER_IMAGE,
    replays: count('replays', 3, 20),
    captures: count('captures', defaults.captures, 200),
    pairs: count('pairs', defaults.pairs, 50),
  };
  const port = await cluster(config);
  const found = await host(port);
  const { limits } = config;
  say(`DRIVER MODE: the real mechanism on a real cluster, without GitHub.
  cluster      virtax ${found.virtaxBuild}, ${found.workers} worker(s), ${found.architecture}, answers in ${found.apiMs} ms
  image        ${options.image}
  at most      ${limits.machines} machines, ${limits.cpus} vCPU, ${limits.memoryMiB} MiB, ${limits.points} points
  namespace    ${config.infra.namespace} (everything made carries it, and all of it is removed at the end)
`);
  const before = await port.inventory();
  if (before.length > 0)
    throw new Missing(
      broker
        ? `${before.length} things of this installation's controller are on the cluster, such as the points of a failed job. This run would remove them. Look with cleanup-plan, remove with cleanup-owned.`
        : `${before.length} things of an earlier driver run are still there. Look with cleanup-plan, remove with cleanup-owned.`,
    );
  // A fresh database for each run, so that timings of two hosts or two versions are never put together.
  for (const suffix of ['', '-wal', '-shm']) rmSync(config.database + suffix, { force: true });
  const db = database(config.database);

  const log: Log = {
    info: () => undefined,
    warn: () => undefined,
    error: (data, message) => say(`      ${message} ${JSON.stringify(data)}`),
  };
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null, log });
  const startedAt = new Date().toISOString();
  const commit = commitHere();
  const app = broker || open ? await buildServer({ runtime, identity: null }) : null;
  await app?.listen({ host: config.host, port: config.port });
  const { checks, jobId } = await drive(runtime, { ...options, commit, log: say, ...(open ? { hold: () => keepOpen(db, config) } : {}) });
  await app?.close();

  const out = broker ? 'results/broker' : 'results';
  let run: Recorded['run'] = null;
  if (jobId !== null) {
    const { id } = (db.prepare(`SELECT id FROM users LIMIT 1`).get() as { id: string } | undefined) ?? { id: null };
    if (id !== null) run = new Evidence(db, systemClock, out).publish(jobId, id);
  }
  const recorded: Recorded = {
    startedAt,
    finishedAt: new Date().toISOString(),
    gitSha: commit,
    image: options.image,
    channel: broker ? 'broker' : 'management',
    host: found,
    checks,
    run,
  };
  // Somebody was using the cluster in between, so a demo is not a measurement and leaves the recorded one as it is.
  if (!broker && !open) {
    mkdirSync(dirname(RECORDED), { recursive: true });
    writeFileSync(RECORDED, `${JSON.stringify(recorded, null, 2)}\n`);
  }
  const files = open ? [] : write(out, build(recorded, db, new Date()), run);
  const own = database(loadConfig(process.env).database);
  adoptEvidence(db, own);
  own.close();
  const bad = checks.filter((c) => c.result !== 'pass');
  say(
    `\n${checks.length - bad.length} of ${checks.length} checks passed.${open ? '' : ` Written: ${files.map((f) => join(out, f)).join(', ')}`}`,
  );
  db.close();
  await port.close();
  return bad.length === 0 ? 0 : 1;
}

/** Works next to a running controller. It asks for copies the way the web app does and lets the controller make them. */
async function judgeFull(): Promise<number> {
  const config = loadConfig(process.env);
  const port = await cluster(config);
  const { app } = config.github;
  if (app === null) throw new Missing('No GitHub App is configured, so the job cannot be looked up (docs/github-app.md).');
  const db = database(config.database);
  const runtime = new Runtime({ db, config, clock: systemClock, port, github: null });
  await runtime.capabilities.refresh();
  const lead = db.prepare('SELECT expires_at FROM leader').get() as { expires_at: number } | undefined;
  if (lead === undefined || lead.expires_at < Date.now())
    throw new Missing('No controller is running on this database. Start one with: npm start');
  const job = (
    values.job === undefined
      ? db.prepare(`SELECT * FROM jobs WHERE source = 'github' AND state = 'failed' ORDER BY finished_at DESC LIMIT 1`).get()
      : db.prepare(`SELECT * FROM jobs WHERE source = 'github' AND id = ?`).get(values.job)
  ) as JobRow | undefined;
  if (job === undefined) {
    throw new Missing(
      'No failed GitHub job has been recorded. Run the "Midstep demo" workflow in the enrolled repository first (docs/github-app.md).',
    );
  }
  const found = await host(port);
  say(`GITHUB MODE: a real job, looked at next to the controller that ran it.
  cluster   virtax ${found.virtaxBuild}, ${found.workers} worker(s), ${found.architecture}, answers in ${found.apiMs} ms
  job       ${job.name}, ${job.state}
  run       ${job.run_url ?? 'unknown'}
  commit    ${job.head_sha ?? 'unknown'}
`);
  const startedAt = new Date().toISOString();
  const github = GitHubClient.fromFile({ appId: app.id, privateKeyFile: app.privateKeyFile, clock: systemClock });
  const examined = await examine(runtime, github, job, {
    replays: Math.max(1, count('replays', 3, 20)),
    packets: values.packets,
    log: say,
  });
  const recorded: Recorded = {
    startedAt,
    finishedAt: new Date().toISOString(),
    gitSha: commitHere(),
    image: '',
    channel: 'broker',
    host: found,
    checks: examined.checks,
    run: null,
  };
  const out = 'results/github';
  const files = writeGitHub(
    out,
    buildGitHub(recorded, examined.job!, db, job.id),
    new Evidence(db, systemClock, config.resultsDir).document(job.id),
  );
  const bad = examined.checks.filter((c) => c.result !== 'pass').length;
  say(
    `\n${examined.checks.length - bad} of ${examined.checks.length} checks passed. Written: ${files.map((f) => join(out, f)).join(', ')}`,
  );
  db.close();
  await port.close();
  return bad === 0 ? 0 : 1;
}

async function cleanup(remove: boolean): Promise<number> {
  const config = loadConfig(process.env);
  let left = 0;
  // The controller's own things, and the driver's. Nothing outside these two namespaces is ever listed.
  for (const scope of [config, forDriver(config)]) {
    const port = await cluster(scope);
    const things = (await port.inventory()).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    say(`${scope.infra.namespace}: ${things.length === 0 ? 'nothing' : `${things.length} things, in the order they have to go`}`);
    for (const thing of things) say(`  ${thing.kind.padEnd(8)} ${thing.id}  role=${thing.role ?? '?'} for=${thing.holder ?? '?'}`);
    if (remove && things.length > 0) {
      if (!values.yes) throw new Missing('This deletes everything listed above. Stop the controller first, then say so with --yes.');
      for (const thing of things) {
        for (let attempt = 1; ; attempt += 1) {
          try {
            await port.remove(thing.kind, thing.id, AbortSignal.timeout(60_000));
            break;
          } catch (error) {
            // A disk stays held for a moment after its machine is gone.
            if (attempt >= 5) {
              say(
                `  could not remove ${thing.kind} ${thing.id}: ${error instanceof Error && 'code' in error ? String(error.code) : 'error'}`,
              );
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
          }
        }
      }
      left += (await port.inventory()).length;
      say(`${scope.infra.namespace}: ${left} left`);
    }
    await port.close();
  }
  return left === 0 ? 0 : 1;
}

function results(): number {
  const recorded = load(RECORDED);
  const db = recorded === null ? null : database(DRIVER_DB);
  const files = write('results', build(recorded, db, new Date()), recorded?.run ?? null);
  db?.close();
  say(recorded === null ? 'No live run has been recorded, so the report says "not measured".' : `Written: ${files.join(', ')}`);
  return 0;
}

const COMMANDS: Record<string, () => Promise<number> | number> = {
  capabilities,
  judge: () => judge({ captures: 0, pairs: 0 }),
  'test-live': () => judge({ captures: 30, pairs: 5 }),
  'judge-full': judgeFull,
  results,
  'cleanup-plan': () => cleanup(false),
  'cleanup-owned': () => cleanup(true),
};

const command = COMMANDS[positionals[0] ?? ''];
if (values.help || command === undefined || positionals.length !== 1) {
  say(USAGE);
  process.exit(values.help ? 0 : 2);
}
try {
  process.exitCode = await command();
} catch (error) {
  const explained = error instanceof Missing || error instanceof ConfigError;
  console.error(
    explained
      ? error.message
      : `failed: ${error instanceof Error ? `${error.name} ${'code' in error ? String(error.code) : ''}` : 'unknown error'}`,
  );
  process.exitCode = explained ? 3 : 1;
}
