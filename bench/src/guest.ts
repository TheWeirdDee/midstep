import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ProviderError, type ExecResult, type VirtaxPort } from '../../controller/src/virtax/port.ts';
import { CheckFailed } from './checks.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
export const STATE = '/run/midstep';

export interface Facts {
  readonly nonce: string;
  readonly count: number;
  /** Process id and start time. A process that was started again has another. */
  readonly keeper: string;
  readonly postgresStarted: string;
  readonly checkRuns: number;
  readonly orders: readonly string[];
}

/**
 * A machine is held still for some milliseconds while it is captured, and a call that arrives just then is refused before
 * anything of it runs. The driver watches a machine all the time, so it meets that, and asks again.
 */
async function unlessHeld<T>(call: () => Promise<T>): Promise<T> {
  for (let left = 40; ; left -= 1) {
    try {
      return await call();
    } catch (error) {
      if (left === 0 || !(error instanceof ProviderError && error.code === 'wrong-phase')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** One machine of the driver's, original or fork, reached only over the management channel. */
export class DriverGuest {
  readonly machine: string;
  readonly #port: VirtaxPort;

  constructor(port: VirtaxPort, machine: string) {
    this.#port = port;
    this.machine = machine;
  }

  async exec(command: readonly string[], options: { user?: string; timeoutMs?: number } = {}): Promise<ExecResult & { text: string }> {
    const result = await unlessHeld(() => this.#port.exec(this.machine, command, { user: 'root', timeoutMs: 30_000, ...options }));
    return { ...result, text: decode(result.stdout) + decode(result.stderr) };
  }

  async write(path: string, data: string, options: { mode: number; user: string }): Promise<void> {
    await unlessHeld(() => this.#port.writeFile(this.machine, path, data, options));
  }

  async must(command: readonly string[], options: { user?: string; timeoutMs?: number } = {}): Promise<string> {
    const result = await this.exec(command, options);
    if (result.code !== 0) {
      const said = result.text.trim().split('\n').at(-1)!.slice(0, 160);
      throw new CheckFailed(`${command[0]?.split('/').at(-1)} ended with ${result.code}${said === '' ? '' : `: ${said}`}`);
    }
    return decode(result.stdout);
  }

  /**
   * Puts the fixtures into a machine and, if its image is a stock one, the step shell and the helpers too. A runner's
   * image has its own, set up to ask the host broker, and those stay as they are.
   */
  async install(ownShell = false, { git: withGit = true } = {}): Promise<string> {
    const user = (
      await this.must(['/bin/bash', '-c', 'for u in runner postgres; do id -u $u >/dev/null 2>&1 && echo $u && exit; done; exit 1'])
    ).trim();
    if (!/^[a-z]+$/.test(user)) throw new CheckFailed('the image has no user to run the step as');
    if (ownShell) {
      const has = await this.exec([
        '/bin/bash',
        '-c',
        'cd /opt/midstep && test -x bin/midstep-shell && grep -q ^broker=http etc/shim.conf',
      ]);
      if (has.code !== 0) throw new CheckFailed('the image has no step shell that asks a host broker');
    }
    const files: [string, string, number][] = [
      ...(ownShell
        ? []
        : [
            ...list('shim/bin').map((name) => [`shim/bin/${name}`, `/opt/midstep/bin/${name}`, 0o755] as [string, string, number]),
            ['fixtures/demo/nonce', '/opt/midstep/fixture/nonce', 0o755] as [string, string, number],
            ['fixtures/demo/orders', '/opt/midstep/fixture/orders', 0o755] as [string, string, number],
          ]),
      ['fixtures/driver/run-step', '/opt/midstep/fixture/run-step', 0o755],
      ['fixtures/driver/runner', '/opt/midstep/fixture/runner', 0o755],
      ...['demo', 'negative'].flatMap((dir) =>
        list(`fixtures/${dir}`).map(
          (name) => [`fixtures/${dir}/${name}`, `/work/fixtures/${dir}/${name}`, 0o755] as [string, string, number],
        ),
      ),
    ];
    await this.must([
      '/bin/bash',
      '-c',
      `mkdir -p /opt/midstep/bin /opt/midstep/etc /opt/midstep/fixture /work/fixtures/demo /work/fixtures/negative && install -d -m 0700 -o ${user} ${STATE} && install -d -o ${user} ${STATE}/driver`,
    ]);
    for (const [from, to, mode] of files) await this.write(to, lf(readFileSync(ROOT + from, 'utf8')), { mode, user: 'root' });
    if (!ownShell) {
      await this.write(
        '/opt/midstep/etc/shim.conf',
        `broker=mail:\nstate=${STATE}\ncurl=/opt/midstep/bin/midstep-mail\npoll=0.1\npolls=900\nconfirm=60\nrun_as=${user}\n`,
        { mode: 0o644, user: 'root' },
      );
    }
    await this.must(['/bin/chown', '-R', user, '/work']);
    if (!withGit) return user;
    // A replay applies a change with git, which a runner's image has and a database's image may not. Now is the time to
    // add it: the original has a network, and a fork of it never will.
    const git = await this.exec(
      ['/bin/bash', '-c', 'type git || { apt-get update -qq && apt-get install -y -qq --no-install-recommends git; }'],
      { timeoutMs: 180_000 },
    );
    if (git.code !== 0) throw new CheckFailed('the image has no git, and it could not be installed');
    return user;
  }

  /** The questions that step shells in this machine are waiting on. */
  async questions(): Promise<{ id: string; fields: Map<string, string> }[]> {
    const text = await this.must(['/opt/midstep/bin/midstep-mail', '--take']);
    return text
      .split('\n\n')
      .map((block) => pairs(block))
      .filter((fields) => /^\d+-\d+$/.test(fields.get('id') ?? ''))
      .map((fields) => ({ id: fields.get('id')!, fields }));
  }

  async answer(id: string, line: string): Promise<void> {
    // A question that timed out meanwhile is simply asked again.
    await this.exec(['/opt/midstep/bin/midstep-mail', '--give', id, line]);
  }

  async facts(): Promise<Facts> {
    const memory = pairs(await this.must(['/opt/midstep/fixture/nonce']));
    const text = await this.must(['/opt/midstep/fixture/orders']);
    const database = pairs(text);
    return {
      nonce: memory.get('nonce') ?? '',
      count: Number(memory.get('count')),
      keeper: memory.get('keeper') ?? '',
      postgresStarted: database.get('postgres_started') ?? '',
      checkRuns: Number(database.get('check_runs')),
      orders: text.split('\n').flatMap((line) => (line.startsWith('order=') ? [line.slice(6)] : [])),
    };
  }

  /** Two programs under the names of GitHub's runner, so that a copy has something to end. */
  async startRunner(): Promise<void> {
    await this.must(['/opt/midstep/fixture/runner', 'start']);
  }

  async runnersAlive(): Promise<number> {
    return Number(await this.must(['/opt/midstep/fixture/runner', 'alive']));
  }

  /** Puts in the test of every way out, for a machine that the driver did not set up. */
  async bringReach(): Promise<void> {
    await this.must(['/bin/mkdir', '-p', '/work/fixtures/negative']);
    await this.write('/work/fixtures/negative/reach.sh', readRepoFile('fixtures/negative/reach.sh'), { mode: 0o755, user: 'root' });
  }

  /** Every way out that worked. */
  async reach(extra: readonly string[] = []): Promise<{ reached: string[]; tried: number; said: string }> {
    const text = await this.must(['/work/fixtures/negative/reach.sh', ...extra], { timeoutMs: 90_000 });
    const lines = text.split('\n');
    const reached = lines.flatMap((line) => (line.startsWith('reached ') ? [line.slice(8)] : []));
    const tried = reached.length + lines.filter((line) => line.startsWith('blocked ')).length;
    if (!text.includes(`reached_count=${reached.length}`) || tried < 4) throw new CheckFailed('the reach test did not finish');
    return { reached, tried, said: text };
  }
}

const list = (dir: string): string[] =>
  readdirSync(ROOT + dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
const lf = (text: string): string => text.replaceAll('\r\n', '\n');
/** Postgres as its makers publish it. `make judge` needs no image of ours. */
export const DRIVER_IMAGE = 'docker.io/library/postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57';

export const readRepoFile = (path: string): string => lf(readFileSync(ROOT + path, 'utf8'));

function pairs(text: string): Map<string, string> {
  return new Map(
    text.split('\n').flatMap((line) => {
      const at = line.indexOf('=');
      return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : [];
    }),
  );
}
