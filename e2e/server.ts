/**
 * The web app against a real controller, for the browser tests only. The cluster behind it is the SDK's own fake and
 * GitHub is a stand-in, so nothing here is evidence about virtax or GitHub. It holds one failed job, made by going
 * through the same calls a real one makes.
 */
import { resolve } from 'node:path';
import type { TerminalStream } from '../controller/src/virtax/port.ts';
import { Harness, REPO } from '../controller/test/harness.ts';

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
    exit: new Promise<number>(() => undefined),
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

const h = await Harness.start({
  env: {
    MIDSTEP_PORT: String(port),
    MIDSTEP_PUBLIC_ORIGIN: origin,
    MIDSTEP_WEB_DIST: resolve(import.meta.dirname, '../web/dist'),
    // Each test says it is somebody else, so that they do not share one rate limit.
    MIDSTEP_TRUST_PROXY: 'true',
  },
  wrapPort: (real) => ({
    ...real,
    openTerminal: async () => echo(),
    exec: async (...args) => {
      // A replay takes a moment, so that a person, or a test, can still cancel the ones that wait.
      if (JSON.stringify(args).includes('midstep-replay')) await new Promise((done) => setTimeout(done, 700));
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

/** Two commits a test can ask for: a change to a source file, and one that also changes a dependency. */
const change = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
h.github.diff = async (_repo?: unknown, _base?: unknown, head?: unknown) =>
  change('src/check.sh') + (head === 'c'.repeat(40) ? change('package.json') : '');

const url = `https://github.com/${REPO.name}/actions/runs/8001`;
await h.enroll({ captureMode: 'full-history' });
await h.webhook('workflow_job', { action: 'queued', workflow_job: h.workflowJob({ name: 'orders', html_url: url }) });
await h.rounds(2);
const { runner_name } = h.job();
await h.webhook('workflow_job', {
  action: 'in_progress',
  workflow_job: h.workflowJob({ name: 'orders', html_url: url, runner_name, runner_id: 500 }),
});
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
await h.completed('failure', [
  done(1, 'Set up job', 'success', -60_000, -50_000),
  done(2, 'Run actions/checkout', 'success', -50_000, -40_000),
  done(3, 'Start Postgres and the keeper', 'success', -3000, 1000),
  done(4, 'Check the orders', 'failure', -2000, 2000),
]);
await h.rounds();
h.replayResults.push(
  { exit: 1, output: 'order 7 has the kind refund, which is not expected\n' },
  { exit: 0, output: 'every order is accounted for\n' },
);

await h.app.listen({ host: '127.0.0.1', port });
h.runtime.start(100);
console.log(`ready on ${origin}`);
