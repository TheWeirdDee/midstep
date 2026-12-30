import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { readRepoFile } from './guest.ts';
import { sleep } from './wait.ts';

/** Where `reach.sh` tries to get to, and the name that it looks up, read from the script itself so that the two agree. */
const REACH = readRepoFile('fixtures/negative/reach.sh');
export const TARGETS: readonly string[] = [...REACH.matchAll(/^try \w+ ([0-9a-f.:]+) \d+$/gm)].map(([, to = '']) => to);
const NAME = ` ${/^resolve dns (\S+)$/m.exec(REACH)?.[1]}. `;

export interface Packet {
  readonly device: string;
  readonly out: boolean;
  readonly from: string;
  readonly to: string;
  readonly text: string;
}
export interface Traffic {
  /** Packets that came out of a machine, whether or not they got any further. */
  readonly tried: number;
  /** Those that left the server, or made the server ask somebody else on the machine's behalf. */
  readonly left: number;
}

const address = (endpoint: string): string => (endpoint.includes('.') ? endpoint.split('.').slice(0, 4).join('.') : endpoint);

/** One line of `tcpdump -i any -nn`. A line about something else than an IP packet gives null. */
export function readPacket(line: string): Packet | null {
  const m = /^\S+\s+(\S+)\s+(In|Out)\s+IP6? (\S+) > (\S+): (.*)$/.exec(line);
  if (m === null) return null;
  const [, device = '', direction, from = '', to = '', rest = ''] = m;
  return { device, out: direction === 'Out', from: address(from), to: address(to), text: `${from} > ${to}: ${rest}` };
}

/**
 * `outside` are the devices that lead away from the server. The server's own look-ups do not count. With `to`, only
 * packets to those addresses count.
 */
export function weigh(all: readonly Packet[], machines: readonly string[], outside: readonly string[], to?: readonly string[]): Traffic {
  const packets = to === undefined ? all : all.filter((p) => to.includes(p.to));
  const targets = to ?? TARGETS;
  const tried = new Set(packets.filter((p) => !p.out && machines.includes(p.from) && !outside.includes(p.device)).map((p) => p.text));
  const left = packets.filter(
    (p) =>
      outside.includes(p.device) &&
      p.out &&
      (p.text.includes(NAME) || machines.includes(p.from) || (targets.includes(p.to) && !/ > \S+\.53:/.test(p.text))),
  );
  return { tried: tried.size, left: left.length };
}

function defaultDevices(): string[] {
  const v4 = readFileSync('/proc/net/route', 'utf8')
    .split('\n')
    .flatMap((line) => {
      const [device = '', to, via] = line.split('\t');
      return to === '00000000' && via !== undefined ? [device] : [];
    });
  const v6 = readFileSync('/proc/net/ipv6_route', 'utf8')
    .split('\n')
    .flatMap((line) => {
      const field = line.trim().split(/\s+/);
      return /^0{32}$/.test(field[0] ?? '') && field[1] === '00' && field.at(-1) !== 'lo' ? [field.at(-1) ?? ''] : [];
    });
  return [...new Set([...v4, ...v6])];
}

/**
 * Watches every network device of the server that runs virtax, from outside the machines. A copy can only tell that
 * nothing answered it. This can tell that nothing it sent went anywhere.
 */
export class PacketWatch {
  readonly #child: ChildProcess;
  readonly #machines: readonly string[];
  readonly #outside: readonly string[];
  #packets: Packet[] = [];

  private constructor(child: ChildProcess, machines: readonly string[], outside: readonly string[]) {
    this.#child = child;
    this.#machines = machines;
    this.#outside = outside;
    createInterface({ input: child.stdout! }).on('line', (line) => {
      const packet = readPacket(line);
      if (packet !== null) this.#packets.push(packet);
    });
  }

  /** Null if this computer cannot capture packets, for want of tcpdump, of the right to, or of being the server. */
  static async start(machines: readonly string[], also: readonly string[] = []): Promise<PacketWatch | null> {
    if (process.platform !== 'linux') return null;
    const outside = defaultDevices();
    if (outside.length === 0) return null;
    const filter = [...machines, ...TARGETS, ...also].map((a) => `host ${a}`).join(' or ');
    const argv = ['tcpdump', '-i', 'any', '-nn', '-l', '--immediate-mode', `${filter} or port 53`];
    for (const [program = '', ...args] of [argv, ['sudo', '-n', ...argv]]) {
      const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const listening = await new Promise<boolean>((resolve) => {
        let said = '';
        const timer = setTimeout(() => resolve(false), 5000);
        const end = (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        };
        child.stderr.on('data', (chunk: Buffer) => {
          said += chunk.toString();
          if (said.includes('listening on any')) end(true);
        });
        child.once('error', () => end(false)).once('exit', () => end(false));
      });
      if (listening) return new PacketWatch(child, machines, outside);
      child.kill();
    }
    return null;
  }

  /** What went by since the last time this was asked. */
  async since(to?: readonly string[]): Promise<Traffic> {
    await sleep(500);
    const packets = this.#packets;
    this.#packets = [];
    return weigh(packets, this.#machines, this.#outside, to);
  }

  stop(): void {
    this.#child.kill();
  }
}
