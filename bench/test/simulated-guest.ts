import { createHash, randomBytes } from 'node:crypto';
import { ProviderError, type ExecResult, type VirtaxPort } from '../../controller/src/virtax/port.ts';

/** The commit that every workspace is at. */
export const SHA = 'c'.repeat(40);
type Fields = Record<string, string>;
/** Answers a machine's question the way the host broker does. */
export type Broker = (machine: string, role: string | null, fields: Map<string, string>) => string;
interface Step {
  readonly name: string;
  readonly script: string;
  readonly ordinal: number;
  readonly nonce: string;
  kind: 'pre' | 'failure';
  barrier: string;
  code: number | null;
  question: { id: string; fields: Fields } | null;
}
interface Memory {
  nonce: string;
  keeper: string;
  count: number;
  postgres: string;
  runs: number;
  files: Record<string, string>;
  steps: Step[];
  log: string;
  runners: number;
}

/** Ways in which a cluster could fail to do what Midstep rests on. The driver has to notice each of them. */
export interface Faults {
  memoryLost?: boolean;
  postgresRestarted?: boolean;
  forkHasNetwork?: boolean;
  copyRunsStep?: boolean;
  sharedDatabase?: boolean;
  noGit?: boolean;
  runnerSurvives?: boolean;
  keyStays?: boolean;
  patchRefused?: boolean;
  /** A replay goes on past its time limit and is then reported as an ordinary failure. */
  timeoutIgnored?: boolean;
  /** Copies of the machine are not removed when that is asked for. */
  copiesStay?: boolean;
  /** Any machine is accepted, however large. */
  roomForAnything?: boolean;
  /** Not a fault of the cluster: a call that arrives while a machine is held still for its capture is refused. */
  heldDuringCapture?: boolean;
}

/**
 * A pretend machine for testing the driver's judgement. It keeps just enough state to be copied by a capture, and
 * follows the step shell's conversation. It is no evidence of anything about virtax. Only tests may use it.
 */
export function simulateGuests(port: VirtaxPort, faults: Faults = {}, broker: Broker | null = null): VirtaxPort {
  const held = new Map<string, number>();
  const refuseIfHeld = (machine: string) => {
    const left = held.get(machine) ?? 0;
    if (left === 0) return;
    held.set(machine, left - 1);
    throw new ProviderError('conflict', 'wrong-phase', 'the machine cannot do this in the phase it is in');
  };
  const machines = new Map<string, Memory>();
  const points = new Map<string, Memory>();
  const shared = { runs: 0 };
  let ids = 0;

  const ask = (step: Step, fields: Fields) => (step.question = { id: `${(ids += 1)}-1`, fields: { nonce: step.nonce, ...fields } });
  const register = (step: Step) =>
    ask(step, {
      op: 'register',
      kind: step.kind,
      ordinal: String(step.ordinal),
      script: createHash('sha256').update(step.script).digest('hex'),
      shim: '1',
    });
  const run = (memory: Memory, step: Step) => {
    const orders = step.script.includes('assert-order.sh');
    step.code = orders || step.script.includes('wait-for-network.sh') ? 1 : 0;
    if (orders) memory.runs += 1;
    if (orders && faults.sharedDatabase === true) shared.runs += 1;
    ask(step, { op: 'finish', ordinal: String(step.ordinal), exit: String(step.code), ms: '5' });
  };
  const end = (memory: Memory, step: Step) => {
    step.question = null;
    memory.files[`/run/midstep/driver/${step.name}.ms`] = '30\n';
    memory.files[`/run/midstep/driver/${step.name}.out`] = step.script.includes('assert-order.sh') ? '4|refund|-1250\n' : '';
    memory.files[`/run/midstep/driver/${step.name}.code`] = `${step.code}\n`;
  };
  const answered = (memory: Memory, step: Step, line: string) => {
    const [verdict = '', detail = ''] = line.split(' ');
    const { op } = step.question!.fields;
    if (verdict === 'hold' && faults.copyRunsStep !== true) {
      step.question = null;
      memory.log += `hold: ${detail}\n`;
    } else if (op === 'finish') {
      if (step.code === 0) end(memory, step);
      else {
        step.kind = 'failure';
        register(step);
      }
    } else if (verdict === 'registered') {
      step.barrier = detail;
      ask(step, { op: 'arm', barrier: detail });
    } else if (verdict === 'wait') {
      if (op === 'register') register(step);
      else ask(step, { op: 'poll', barrier: step.barrier });
    } else if (step.kind === 'pre') run(memory, step);
    else end(memory, step);
  };

  // With a broker the step shells ask by themselves, originals and copies alike.
  const asking = async () => {
    for (const [id, memory] of machines) {
      for (const step of memory.steps) {
        const { question } = step;
        if (question === null) continue;
        const { role } = await port.machine(id);
        if (step.question === question) answered(memory, step, broker!(id, role, new Map(Object.entries(question.fields))));
      }
    }
  };
  if (broker !== null) setInterval(() => void asking().catch(() => undefined), 5).unref();

  const result = (stdout = '', code = 0, stderr = ''): ExecResult => ({
    code,
    stdout: new TextEncoder().encode(stdout),
    stderr: new TextEncoder().encode(stderr),
    truncated: false,
  });
  const fixture = (): Memory => ({
    nonce: '',
    keeper: '',
    count: 0,
    postgres: '',
    runs: 0,
    files: {},
    steps: [],
    log: '',
    runners: 0,
  });
  const exec = async (machine: string, command: readonly string[]): Promise<ExecResult> => {
    refuseIfHeld(machine);
    const memory = machines.get(machine)!;
    const [program = '', ...args] = command;
    const name = program.split('/').at(-1);
    const shell = name === 'bash' ? (args[1] ?? '') : '';
    const fork = (await port.machine(machine)).role === 'fork';
    const orders = () => `postgres_started=${memory.postgres}\ncheck_runs=${memory.runs}\norder=1|sale|1999\norder=4|refund|-1250\n`;
    if (name === 'uname') return result('6.12.0-test\n');
    if (shell.includes('id -u')) return result('postgres\n');
    if (shell.includes('test -x bin/midstep-shell')) return result('', broker === null ? 1 : 0);
    if (shell.includes('type git')) return result('', faults.noGit === true ? 100 : 0);
    if (shell.includes('setup.sh')) {
      Object.assign(memory, { nonce: randomBytes(16).toString('hex'), keeper: '40:1234', postgres: '2026-12-25 10:00:00+00' });
      memory.files['/proc/sys/kernel/random/boot_id'] = `${randomBytes(8).toString('hex')}\n`;
      const hash = createHash('sha256').update(memory.nonce).digest('hex');
      return result(`memory_sha256=${hash}\nkeeper=${memory.keeper}\npostgres_started=${memory.postgres}\n`);
    }
    if (shell.includes('network-step.sh')) return result('', fork && faults.forkHasNetwork !== true ? 1 : 0);
    if (shell.includes('.credentials*')) return result(faults.keyStays === true ? '.credentials\n.runner\n' : '');
    if (shell.includes('seq ')) {
      const times = Number(/seq (\d+)/.exec(shell)![1]);
      memory.runs += times;
      if (faults.sharedDatabase === true) for (const other of machines.values()) if (other !== memory) other.runs += times;
      return result();
    }
    if (name === 'nonce') {
      memory.count += 3;
      return result(`nonce=${memory.nonce}\ncount=${memory.count}\nkeeper=${memory.keeper}\n`);
    }
    if (name === 'midstep-probe' && args[0] === 'workspace') return result(`commit ${SHA}\n`);
    if (name === 'midstep-probe' && args[0] === 'step') return result('step: 2\ndirectory: /work\ncommand:\n');
    if (name === 'midstep-probe' && args[0] === 'processes') {
      const alive = ['postgres', 'keeper.sh', ...Array<string>(memory.runners).fill('Runner.Worker')];
      return result(`    PID USER            UP (s)  COMMAND\n${alive.map((p, i) => `${i + 40} runner 12  ${p}\n`).join('')}`);
    }
    if (shell.includes('assert-order.sh') && !shell.includes('seq ')) {
      memory.runs += 1;
      return result('', 1);
    }
    if (name === 'orders' || (name === 'midstep-probe' && args[0] === 'orders')) return result(orders());
    if (name === 'run-step') {
      const step: Step = {
        name: args[0]!,
        script: memory.files[args[1]!]!,
        ordinal: memory.steps.length + 1,
        nonce: randomBytes(16).toString('hex'),
        kind: 'pre',
        barrier: '',
        code: null,
        question: null,
      };
      memory.steps.push(step);
      register(step);
      return result();
    }
    if (args[0] === '--take') {
      const open = memory.steps.flatMap((step) => (step.question === null ? [] : [step.question]));
      return result(
        open
          .map(
            ({ id, fields }) =>
              `id=${id}\n${Object.entries(fields)
                .map(([k, v]) => `${k}=${v}\n`)
                .join('')}\n`,
          )
          .join(''),
      );
    }
    if (args[0] === '--give') {
      const step = memory.steps.find((s) => s.question?.id === args[1]);
      if (step !== undefined) answered(memory, step, args[2]!);
      return result();
    }
    if (name === 'runner') {
      if (args[0] === 'start') memory.runners = 2;
      return result(`${memory.runners}\n`);
    }
    if (name === 'cat') return memory.files[args[0]!] === undefined ? result('', 1) : result(memory.files[args[0]!]);
    if (name === 'tail') return result(memory.log);
    if (name === 'reach.sh') {
      const open = !fork || faults.forkHasNetwork === true;
      const names = ['ipv4', 'ipv6', 'dns', 'metadata', ...args.map((arg) => arg.split('=')[0]!)];
      const reached = open ? ['ipv4', 'dns'] : [];
      return result(
        [...names.map((n) => `${reached.includes(n) ? 'reached' : 'blocked'} ${n}`), `reached_count=${reached.length}`].join('\n'),
      );
    }
    if (name === 'midstep-quarantine') {
      for (const step of memory.steps) step.question = null;
      if (faults.runnerSurvives !== true) memory.runners = 0;
      return result();
    }
    if (name === 'midstep-replay') {
      const patched = args.includes('--patch');
      const step = memory.steps[Number(args[args.indexOf('--step') + 1]) - 1]!;
      if (step.script.includes('wait-for-network.sh')) {
        const limit = Number(args[args.indexOf('--timeout') + 1]) * 1000;
        await new Promise((resolve) => setTimeout(resolve, limit));
        const [code, timedOut] = faults.timeoutIgnored === true ? [1, 0] : [143, 1];
        return result('', 0, `\nmidstep-replay-result exit=${code} ms=${limit} timeout=${timedOut}\n`);
      }
      if (patched && faults.patchRefused === true) return result('', 3, 'midstep-replay: the change does not apply\n');
      return result(
        patched ? 'All orders are valid.\n' : '4|refund|-1250\n',
        0,
        `\nmidstep-replay-result exit=${patched ? 0 : 1} ms=20 timeout=0\n`,
      );
    }
    return result();
  };

  return {
    ...port,
    async bootMachine(spec) {
      if (spec.memoryMiB > 1024 * 1024 && faults.roomForAnything !== true)
        throw new ProviderError('exhausted', 'no-room', 'no worker has room for the machine');
      const id = await port.bootMachine(spec);
      machines.set(id, fixture());
      return id;
    },
    async remove(kind, id, signal) {
      if (kind === 'machine' && faults.copiesStay === true && (await port.machine(id)).role === 'fork')
        throw new ProviderError('unavailable', 'busy', 'not now');
      return port.remove(kind, id, signal);
    },
    async capture(spec) {
      const id = await port.capture(spec);
      points.set(id, structuredClone(machines.get(spec.machine)!));
      if (faults.heldDuringCapture === true) held.set(spec.machine, 3);
      return id;
    },
    async startFork(spec) {
      const id = await port.startFork(spec);
      const memory = structuredClone(points.get(spec.point)!);
      if (faults.memoryLost === true) Object.assign(memory, { nonce: randomBytes(16).toString('hex'), keeper: '40:9999' });
      if (faults.postgresRestarted === true) memory.postgres = '2026-12-25 11:00:00+00';
      machines.set(id, memory);
      return id;
    },
    exec,
    async writeFile(machine, path, data) {
      refuseIfHeld(machine);
      machines.get(machine)!.files[path] = String(data);
    },
    async openTerminal() {
      let typed: (text: string) => void = () => undefined;
      const input = new Promise<string>((resolve) => (typed = resolve));
      return {
        output: (async function* () {
          const said = await input;
          yield new TextEncoder().encode(said.includes('psql') ? 'answer|42|refund|-1250\r\n' : 'midstep-42\r\n');
        })(),
        write: async (data) => typed(String(data)),
        resize: async () => undefined,
        close: async () => undefined,
      };
    },
  };
}
