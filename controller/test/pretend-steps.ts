import { ProviderError, type VirtaxPort } from '../src/virtax/port.ts';

/** One run of a pretend step. It is open until `lostAt`, and is then drawn. Later copies have the lot that was drawn. */
export interface Plan {
  readonly endMs: number;
  /** When it is drawn how the step ends. Asked at the start of every run, so that each can be another one. */
  readonly lostAt: () => number;
  readonly passes: () => boolean;
}

interface Running {
  /** In the time of all machines. */
  startedAt: number;
  lostAt: number;
  passes: boolean | null;
  killed?: boolean;
}
interface Answer {
  readonly output?: string;
  readonly code: number;
}
type Frozen = Omit<Running, 'startedAt'> & { readonly at: number };

/**
 * Pretend machines in which a step runs, is captured while it does, and goes on in every copy from where it was. It answers
 * in the place of midstep-track and midstep-settle. Time is a number that goes on when somebody waits, so a step of eight
 * seconds takes none. It is no evidence of anything about virtax. Only tests may use it.
 */
export class PretendSteps {
  /** What was done to the memory of copies, in order. */
  readonly settled: string[] = [];
  /** Runs that were recorded or run plainly, by machine, with the moment at which each was drawn. */
  readonly truth = new Map<string, number>();
  /** Asked before each start of a machine from a point, which can be made to fail. */
  refuse: () => boolean = () => false;
  /** The program that makes the memory ready says that the step moved meanwhile. */
  disturbed: () => boolean = () => false;
  /** What a step that is waited for waits for itself, so that a test can look around in the middle of it. */
  gate: Promise<void> | null = null;
  /** So many calls are refused after each capture, as a machine that is held still does. */
  heldFor = 0;
  #time = 1000;
  readonly #plan: Plan;
  readonly #running = new Map<string, Running>();
  readonly #points = new Map<string, Frozen>();
  /** Machines that were quarantined, or copied from one that was. */
  readonly #marked = new Set<string>();
  readonly #held = new Map<string, number>();

  constructor(plan: Plan) {
    this.#plan = plan;
  }

  readonly pause = async (ms: number): Promise<void> => {
    this.#time += ms;
    await new Promise((resolve) => setImmediate(resolve));
  };

  carry(port: VirtaxPort): VirtaxPort {
    const unlessHeld = (machine: string) => {
      const left = this.#held.get(machine) ?? 0;
      if (left === 0) return;
      this.#held.set(machine, left - 1);
      throw new ProviderError('conflict', 'wrong-phase', 'the machine cannot do this in the phase it is in');
    };
    return {
      ...port,
      capture: async (spec) => {
        const id = await port.capture(spec);
        const run = this.#running.get(spec.machine);
        if (run !== undefined) {
          this.#draw(run);
          this.#points.set(id, { at: this.#time - run.startedAt, lostAt: run.lostAt, passes: run.passes });
          this.#held.set(spec.machine, this.heldFor);
        }
        // The point takes a moment to be ready, and the machine goes on meanwhile.
        this.#time += 40;
        return id;
      },
      startFork: async (spec) => {
        if (this.refuse()) throw new ProviderError('exhausted', 'no-room', 'no worker has room for the machine');
        const id = await port.startFork(spec);
        const point = this.#points.get(spec.point);
        if (point !== undefined) {
          this.#marked.add(id);
          this.#running.set(id, { startedAt: this.#time - point.at, lostAt: point.lostAt, passes: point.passes });
        }
        return id;
      },
      exec: async (machine, command, options) => {
        unlessHeld(machine);
        return port.exec(machine, command, options);
      },
    };
  }

  exec(machine: string, command: readonly string[]): Answer | Promise<Answer> | undefined {
    const [program = '', question = '', ...args] = command;
    const name = program.split('/').at(-1);
    if (name === 'midstep-settle') {
      if (question === '--hold') return { code: 0 };
      this.settled.push(machine);
      const fields = `mode=${args[0]} processes=3 read=900 written=400 read_ms=5.0 stopped_ms=2.5 tries=1 partial=0 skipped=0`;
      return { code: 0, output: `midstep-settle-result ${fields} disturbed=${this.disturbed() ? 1 : 0}\n` };
    }
    const running = this.#running.get(machine);
    if (name === 'midstep-quarantine') {
      // It ends what a runner runs below, and the step runs below the same. This is so with the real one.
      this.#marked.add(machine);
      if (running !== undefined) running.killed = true;
      return undefined;
    }
    if (name === 'test' && args[0] === '/run/midstep/quarantined') return { code: this.#marked.has(machine) ? 0 : 1 };
    if (name === 'cat' && question === '/run/midstep/driver/truth' && running !== undefined) {
      return { code: 0, output: `${((running.startedAt + running.lostAt) / 1000).toFixed(2)}\n${running.startedAt}\n` };
    }
    if (name !== 'midstep-track') return undefined;
    if (question === 'start') {
      const run = { startedAt: this.#time, lostAt: this.#plan.lostAt(), passes: null };
      this.#running.set(machine, run);
      this.truth.set(machine, run.lostAt);
      return { code: 0, output: 'at=0\n' };
    }
    const run = running;
    if (run === undefined) return { code: 3 };
    if (question === 'look') return { code: 0, output: this.#look(run) };
    if (question === 'wait') return this.#wait(run, Number(args[0]) * 1000);
    if (question === 'output') return { code: 0, output: `${this.#draw(run) === false ? 'lost' : 'fine'}\n` };
    if (question === 'show') return { code: 0, output: this.#show(run) };
    return { code: 3 };
  }

  async #wait(run: Running, ms: number): Promise<Answer> {
    await this.gate;
    this.#time = Math.max(this.#time, Math.min(this.#time + ms, run.startedAt + this.#plan.endMs));
    return { code: 0, output: this.#look(run) };
  }

  #draw(run: Running): boolean | null {
    if (run.passes === null && this.#time - run.startedAt >= run.lostAt) run.passes = this.#plan.passes();
    return run.passes;
  }

  #look(run: Running): string {
    const { endMs } = this.#plan;
    const at = this.#time - run.startedAt;
    if (run.killed === true) return `at=${at}\nmidstep-replay-result exit=137 ms=${at} timeout=0\n`;
    if (at < endMs) return `at=${at}\n`;
    return `at=${endMs}\nmidstep-replay-result exit=${this.#draw(run) === true ? 0 : 7} ms=${endMs} timeout=0\n`;
  }

  /** One process more and one file more once it is drawn, and a line for every second. */
  #show(run: Running): string {
    const drawn = this.#draw(run) !== null;
    const base64 = (text: string) => Buffer.from(text).toString('base64');
    const printed = 'tick\n'.repeat(Math.floor((this.#time - run.startedAt) / 1000));
    return [
      ['process', '40', '100', base64('bash')],
      ...(drawn ? [['process', '41', '900', base64('reporter')]] : []),
      ['output', String(printed.length), base64(printed)],
      ['file', 'f', '2', drawn ? '20.5' : '10.5', '10.1', base64(drawn ? '1\n' : '0\n'), base64('/work/counter')],
      ...(drawn ? [['file', 'd', '4096', '20.5', '20.5', '', base64('/run/lock')]] : []),
      ['file', 'd', '4096', '20.5', '1.0', '', base64('/tmp')],
      ['end', '10.0'],
    ]
      .map((fields) => `${fields.join('\t')}\0`)
      .join('');
  }
}
