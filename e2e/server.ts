/**
 * The web app against a real controller, for the browser tests only. The cluster behind it is the SDK's own fake and
 * GitHub is a stand-in, so nothing here is evidence about virtax or GitHub. Its jobs were made by going
 * through the same calls a real one makes.
 */
import { resolve } from 'node:path';
import type { TerminalStream } from '../controller/src/virtax/port.ts';
import { workflowFile } from '../contract/src/workflow.ts';
import { GRANT, Harness, REPO } from '../controller/test/harness.ts';
import { PretendSteps } from '../controller/test/pretend-steps.ts';

const port = Number(process.env['PORT'] ?? 8791);
const origin = `http://127.0.0.1:${port}`;

/** Repeats every line, as a shell with echo on would show it. */
function echo(): TerminalStream {
  const waiting: Uint8Array[] = [new TextEncoder().encode('\x1b[32mrunner@copy\x1b[0m:~$ ')];
  let wake: () => void = () => undefined;
  const line = { open: true };
  return {
    output: (async function* () {
      while (line.open) {
        const next = waiting.shift();
        if (next !== undefined) yield next;
        else await new Promise<void>((done) => (wake = done));
      }
    })(),
    write: async (data) => {
      waiting.push(typeof data === 'string' ? new TextEncoder().encode(data) : data);
      wake();
    },
    resize: async () => undefined,
    close: async () => {
      line.open = false;
      wake();
    },
  };
}

const ATTEMPTS = [
  { exit: 1, output: 'order 7 has the kind refund, which is not expected\n' },
  { exit: 0, output: 'every order is accounted for\n' },
];
/** A step that is decided 0.85 s after its start, for the search for that moment. */
let seed = 7;
const dice = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
const steps = new PretendSteps({ endMs: 1600, lostAt: () => 850, passes: () => dice() < 0.5 });
const h = await Harness.start({
  steps,
  env: {
    MIDSTEP_PORT: String(port),
    MIDSTEP_PUBLIC_ORIGIN: origin,
    MIDSTEP_WEB_DIST: resolve(import.meta.dirname, '../web/dist'),
    // Each test says it is somebody else, so that they do not share one rate limit.
    MIDSTEP_TRUST_PROXY: 'true',
    // With fewer, a search for a moment has no room for its captures.
    MIDSTEP_MAX_POINTS: '24',
  },
  wrapPort: (real) => ({
    ...real,
    openTerminal: async () => echo(),
    exec: async (...args) => {
      // One attempt fails and the next passes, however many tests came before.
      if (h.replayResults.length === 0) h.replayResults.push(...ATTEMPTS);
      // A replay takes a moment, so that a person, or a test, can still cancel the ones that wait.
      if (JSON.stringify(args).includes('midstep-replay')) await new Promise((done) => setTimeout(done, 700));
      if (args[1][0]?.endsWith('midstep-track') && args[1][1] === 'wait') await new Promise((done) => setTimeout(done, 150));
      return real.exec(...args);
    },
  }),
});
// GitHub's page would send the browser back with a code. This goes straight to that part.
h.identity.authorizeUrl = ({ state }) => `${origin}/auth/github/callback?code=ok&state=${state}`;
h.onExec = (exec) => {
  if (exec.command[1] === 'processes') {
    return { output: '  PID  ELAPSED COMMAND\n   41    03:12 postgres\n   57    03:10 keeper.sh\n' };
  }
  return undefined;
};

/** What GitHub lists for the one who signs in. The tests of each size connect one of their own, because all share one server. */
const listed = ['desktop', 'phone', 'tablet'].map((size, index) => ({
  ...GRANT,
  githubRepoId: 2001 + index,
  fullName: `owner/shop-${size}`,
  private: true,
}));
h.identity.who = { ...h.identity.who, repositories: [GRANT, ...listed] };
for (const { githubRepoId, fullName } of listed) h.github.names.set(githubRepoId, fullName);
h.github.files.set(h.github.run_.path, workflowFile('main'));
h.github.files.set(
  '.github/workflows/lint.yml',
  'on: pull_request\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n',
);

/** Two commits a test can ask for: a change to a source file, and one that also changes a dependency. */
const change = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
h.github.diff = async (_repo?: unknown, _base?: unknown, head?: unknown) =>
  change('src/check.sh') + (head === 'c'.repeat(40) ? change('package.json') : '');

const commit = (letter: string, message: string) => ({ sha: letter.repeat(40), message, author: 'owner', at: new Date().toISOString() });
h.github.commits_ = [commit('c', 'Update a dependency'), commit('b', 'Accept refunds'), commit('a', 'Check the orders')];

const HOUR = 3_600_000;
const url = (run: number) => `https://github.com/${REPO.name}/actions/runs/${run}`;
/** What GitHub says about one job. */
const event = (action: string, run: number, name: string, more: object = {}) =>
  h.webhook('workflow_job', { action, workflow_job: h.workflowJob({ name, run_id: run, html_url: url(run), ...more }) });

/** A job whose last step fails, with every point kept. */
async function fails(run: number): Promise<void> {
  h.githubJob += 1;
  await event('queued', run, 'orders');
  await h.rounds(2);
  const runner = { runner_name: h.job().runner_name, runner_id: 500 };
  await event('in_progress', run, 'orders', runner);
  await h.rounds(1);
  const machine = h.job().machine_id!;
  await h.step(machine, 1, 0);
  await h.step(machine, 2, 1);
  const at = (ms: number) => new Date(h.clock.now() + ms).toISOString();
  const done = (number: number, name: string, conclusion: string, from: number, to: number) => ({
    number,
    name,
    status: 'completed',
    conclusion,
    started_at: at(from),
    completed_at: at(to),
  });
  const steps = [
    done(1, 'Set up job', 'success', -60_000, -50_000),
    done(2, 'Run actions/checkout', 'success', -50_000, -40_000),
    done(3, 'Start Postgres and the keeper', 'success', -3000, 1000),
    done(4, 'Check the orders', 'failure', -2000, 2000),
  ];
  await event('completed', run, 'orders', { ...runner, conclusion: 'failure', steps });
  await h.rounds();
}
/** Jobs that somebody canceled before there was a machine for them. */
async function canceled(run: number, names: readonly string[]): Promise<void> {
  const first = h.githubJob + 1;
  h.githubJob += names.length;
  for (const action of ['queued', 'completed']) {
    for (const [index, name] of names.entries()) {
      await event(action, run, name, { id: first + index, ...(action === 'completed' ? { conclusion: 'cancelled' } : {}) });
    }
  }
}

// Yesterday: a failure whose points have run out since, a run of several jobs, and enough others to fill a page.
h.clock.advance(-26 * HOUR);
await h.enroll({ captureMode: 'full-history' });
await fails(7001);
await canceled(7002, ['round 1', 'round 2', 'round 3']);
for (let run = 7100; run < 7120; run += 1) await canceled(run, ['nightly']);
h.clock.advance(26 * HOUR);
await h.rounds();
// Now: the job that the tests open.
await fails(8001);

// The same job is the one that visitors may open.
h.config = { ...h.config, liveJob: h.job().id };
await h.crash();

await h.app.listen({ host: '127.0.0.1', port });
h.runtime.start(100);
console.log(`ready on ${origin}`);
