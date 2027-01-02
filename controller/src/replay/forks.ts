import type { Operations } from '../domain/operations.ts';
import type { Resources } from '../domain/resources.ts';
import type { PointRow } from '../domain/rows.ts';
import { ProviderError, type MachineFacts, type PointFacts, type VirtaxPort } from '../virtax/port.ts';

export const GUEST = {
  quarantine: '/opt/midstep/bin/midstep-quarantine',
  replay: '/opt/midstep/bin/midstep-replay',
  probe: '/opt/midstep/bin/midstep-probe',
} as const;

/** What the quarantine leaves behind in a machine, and so in every copy of it. */
const QUARANTINED = '/run/midstep/quarantined';

export interface ForkOptions {
  /**
   * For a copy of a copy, in which a step goes on. Its original was quarantined before that step began, so there is no
   * runner in it to end. To quarantine it again would end the step: that runs below the same programs as a runner does.
   * So only the mark of the first time is looked for. Isolation is checked as in every other copy.
   */
  readonly carriesStep?: boolean;
  /** The worker that the copy has to be on. One that the cluster puts elsewhere is refused. */
  readonly on?: string;
  /** Called as soon as the copy is known to be isolated and runs, before anything else happens in it. */
  readonly first?: (machine: string) => Promise<void>;
}
export interface Fork {
  readonly machine: string;
}

/**
 * Starts one isolated copy of a point.
 *
 * Every fork gets a network of its own and writable copies of every disk. The deny rule and the `fork` role are part
 * of the create request, so there is no moment at which the copy runs without them. The machine is then read back,
 * and anything that is not exactly what was asked for is torn down before a single command is run in it.
 */
export class Forks {
  readonly #port: VirtaxPort;
  readonly #ops: Operations;
  readonly #resources: Resources;

  constructor(port: VirtaxPort, ops: Operations, resources: Resources) {
    this.#port = port;
    this.#ops = ops;
    this.#resources = resources;
  }

  async open(
    holder: string,
    point: Pick<PointRow, 'provider_id'>,
    signal: AbortSignal,
    { carriesStep = false, on, first }: ForkOptions = {},
  ): Promise<Fork> {
    if (point.provider_id === null) throw new ProviderError('missing', 'no-point', 'the point has no provider id');
    const source = await this.#port.point(point.provider_id);
    const made = (key: string, kind: 'network' | 'disk' | 'machine') =>
      ({ key, kind, role: 'fork', holder, name: `midstep-${holder}-${key.replace(':', '-')}` }) as const;

    const network = await this.#ops.create(made('network', 'network'), (tag) => this.#port.createNetwork(tag));
    const disks: Record<string, string> = {};
    for (const [name, disk] of Object.entries(source.disks)) {
      signal.throwIfAborted();
      disks[name] = await this.#ops.create(made(`disk:${name}`, 'disk'), (tag) => this.#port.copyDisk({ ...tag, disk }, signal));
    }
    signal.throwIfAborted();
    const machine = await this.#ops.create(made('machine', 'machine'), (tag) =>
      this.#port.startFork({ ...tag, point: source.id, network, disks, ...(on === undefined ? {} : { on }) }),
    );
    const facts = await this.#port.machine(machine);
    assertIsolated(facts, { source, network, disks });
    if (on !== undefined && facts.on !== on) {
      throw new ProviderError('conflict', 'wrong-worker', `the copy was asked for on ${on}, and it is on ${facts.on}`);
    }
    await this.#port.untilRunning(machine, signal);
    await first?.(machine);
    const command = carriesStep ? ['/usr/bin/test', '-e', QUARANTINED] : [GUEST.quarantine];
    const quarantined = await this.#port.exec(machine, command, { timeoutMs: 15_000, user: 'root' });
    if (quarantined.code !== 0) throw new ProviderError('conflict', 'quarantine-failed', 'the copied runner could not be stopped');
    return { machine };
  }

  close(holder: string): void {
    this.#resources.releaseHolder(holder);
  }
}

/** Refuses a fork that shares anything writable or reachable with the machine it came from. */
export function assertIsolated(
  machine: MachineFacts,
  expected: { source: PointFacts; network: string; disks: Readonly<Record<string, string>> },
): void {
  const problems: string[] = [];
  if (machine.role !== 'fork') problems.push('role');
  if (machine.id === expected.source.machine) problems.push('same-machine');
  if (machine.nets.length !== expected.source.nets.length) problems.push('net-count');
  for (const net of machine.nets) {
    if (net.egress !== 'none') problems.push(`egress:${net.name}`);
    if (net.network !== expected.network) problems.push(`network:${net.name}`);
  }
  const frozen = new Set(Object.values(expected.source.disks));
  const given = new Set(Object.values(expected.disks));
  if (given.size !== frozen.size) problems.push('disk-count');
  for (const block of machine.blocks) {
    if (frozen.has(block.disk) || !given.has(block.disk)) problems.push(`disk:${block.name}`);
  }
  if (problems.length > 0) {
    throw new ProviderError('conflict', 'isolation-unverified', `the fork is not isolated as asked: ${problems.join(', ')}`);
  }
}
