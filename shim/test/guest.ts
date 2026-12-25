import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
/** On Windows `bash` alone may be WSL's. Git's own is meant. */
export const BASH = process.env['MIDSTEP_TEST_BASH'] ?? (windows ? 'C:/Program Files/Git/usr/bin/bash.exe' : '/bin/bash');
export const posix = (path: string): string =>
  windows ? path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`) : path;

export interface Ended {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The real scripts, copied into a directory of their own, with their own state and a broker address of the test's choice. */
export class Guest {
  readonly dir = mkdtempSync(join(tmpdir(), 'midstep-guest-'));
  readonly state = join(this.dir, 'run');
  readonly #children = new Set<ReturnType<typeof spawn>>();

  constructor(broker: string, settings: Record<string, string> = {}) {
    cpSync(fileURLToPath(new URL('../bin', import.meta.url)), join(this.dir, 'bin'), { recursive: true });
    mkdirSync(join(this.dir, 'etc'));
    mkdirSync(this.state);
    this.identity('runner-1 10.64.0.2');
    // Winsock will not start in an empty environment, which is what the scripts give curl.
    this.script(
      'bin/curl',
      windows ? '#!/bin/bash\nexport SYSTEMROOT="C:\\\\Windows"\nexec /mingw64/bin/curl "$@"\n' : '#!/bin/bash\nexec curl "$@"\n',
    );
    const conf = {
      broker,
      state: posix(this.state),
      curl: posix(join(this.dir, 'bin/curl')),
      poll: '0.05',
      polls: '40',
      confirm: '5',
      run_as: '',
      git: windows ? '/mingw64/bin/git' : '/usr/bin/git',
      ...settings,
    };
    writeFileSync(
      join(this.dir, 'etc/shim.conf'),
      Object.entries(conf)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  }

  script(path: string, text: string): string {
    const full = join(this.dir, path);
    writeFileSync(full, text);
    chmodSync(full, 0o755);
    return posix(full);
  }

  /** Stands in for the host name and address, which a real copy finds changed. */
  identity(value: string): void {
    this.script('bin/midstep-identity', `#!/bin/bash -p\necho ${JSON.stringify(value)}\n`);
  }

  bin(name: string): string {
    return posix(join(this.dir, 'bin', name));
  }

  read(path: string): string {
    const full = join(this.state, path);
    return existsSync(full) ? readFileSync(full, 'utf8') : '';
  }

  run(command: string, options: { env?: Record<string, string>; input?: string; cwd?: string } = {}): Promise<Ended> {
    return this.start(command, options).ended;
  }

  /** Runs `command` in a bash of its own, in a fixed environment. */
  start(
    command: string,
    options: { env?: Record<string, string>; input?: string; cwd?: string } = {},
  ): { ended: Promise<Ended>; kill: () => void } {
    const child = spawn(BASH, ['--noprofile', '--norc', '-c', command], {
      cwd: options.cwd ?? this.dir,
      env: {
        PATH: windows ? `C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\Git\\mingw64\\bin` : (process.env['PATH'] ?? '/usr/bin:/bin'),
        ...(windows ? { SYSTEMROOT: process.env['SYSTEMROOT'] ?? 'C:\\Windows', MSYS: 'winsymlinks:nativestrict' } : {}),
        HOME: this.dir,
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
    const ended = new Promise<Ended>((resolve) => {
      child.on('close', (code) => {
        this.#children.delete(child);
        resolve({ code, stdout, stderr });
      });
    });
    return { ended, kill: () => child.kill('SIGKILL') };
  }

  /**
   * A held step shell ignores every signal but KILL, and killing the shell that started it leaves it behind. So this
   * ends whatever runs from this directory, found by its unique name, together with what that is waiting for.
   */
  remove(): void {
    const mine = this.dir.split(/[\\/]/).at(-1)!;
    const sweep = `ps -ef | awk -v dir=${mine} '{ pid[NR] = $2; up[$2] = $3; if (index($0, dir) && !/awk/) hit[$2] = 1 }
      END { for (n in pid) { p = pid[n]; if (p in hit || up[p] in hit) print p } }' | while read -r p; do kill -KILL "$p" 2>/dev/null; done`;
    spawnSync(BASH, ['--noprofile', '--norc', '-c', `PATH=/usr/bin:/bin; ${sweep}`], { timeout: 10_000 });
    for (const child of this.#children) child.kill('SIGKILL');
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

export type Question = Record<string, string>;

/** A broker that answers from a script and keeps what it was asked. */
export class Answers {
  readonly asked: Question[] = [];
  readonly #server: Server;
  readonly #answer: (question: Question, asked: readonly Question[]) => string | null;

  constructor(answer: (question: Question, asked: readonly Question[]) => string | null) {
    this.#answer = answer;
    this.#server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8').on('data', (text: string) => (body += text));
      request.on('end', () => {
        const question = Object.fromEntries(new URLSearchParams(body));
        this.asked.push(question);
        const line = this.#answer(question, this.asked);
        if (line === null) response.writeHead(502).end('error\n');
        else response.end(`${line}\n`);
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  ops(): string[] {
    return this.asked.map((q) => (q['op'] === 'register' ? `register:${q['kind']}` : (q['op'] ?? q['event'] ?? '?')));
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}

export const until = async (what: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('it never happened');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
