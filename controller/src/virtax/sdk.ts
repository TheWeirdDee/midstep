import { connect, failed, id, MiB, sdkVersion, VirtaxError, type Client, type Disk, type Machine, type Network, type Point } from 'virtax';
import type { ResourceKind } from '@midstep/contract';
import { EGRESS, reachOf } from './egress.ts';
import {
  ProviderError,
  type BootSpec,
  type ExecResult,
  type ExecSpec,
  type ForkSpec,
  type MachineFacts,
  type OwnedThing,
  type PointFacts,
  type ProviderErrorKind,
  type Tagged,
  type VirtaxPort,
} from './port.ts';

/** The labels that make a resource ours. They are written when it is made, in the same call, never added afterwards. */
export const LABEL = {
  namespace: 'midstep.ns',
  operation: 'midstep.op',
  role: 'midstep.role',
  holder: 'midstep.holder',
} as const;

const KINDS: Record<string, ProviderErrorKind> = {
  invalid: 'invalid',
  missing: 'missing',
  conflict: 'conflict',
  exhausted: 'exhausted',
  forbidden: 'forbidden',
  unavailable: 'unavailable',
};

function translate(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof VirtaxError) {
    const { code } = error.failure;
    const failureClass = error.failure.class;
    // A call cut off half way may have been carried out. Treat it as unknown, not as failed.
    const kind: ProviderErrorKind =
      code === 'outcome-unknown' || code === 'connection-lost' || code === 'timed-out'
        ? 'outcome_unknown'
        : code === 'point-failed'
          ? 'point_failed'
          : code === 'cancelled'
            ? 'timed_out'
            : (KINDS[failureClass] ?? 'unavailable');
    return new ProviderError(kind, code, error.message, { cause: error });
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new ProviderError('timed_out', 'deadline', 'the wait was given up', { cause: error });
  }
  return new ProviderError('unavailable', 'unexpected', 'the cluster client failed', { cause: error });
}

async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translate(error);
  }
}

export interface SdkOptions {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly namespace: string;
}

export async function connectSdk(options: SdkOptions): Promise<VirtaxPort> {
  const client = await guard(() => connect({ endpoint: options.endpoint, apiKey: options.apiKey }));
  return sdkPort(client, options.namespace);
}

export function sdkPort(client: Client, namespace: string): VirtaxPort {
  const described = (spec: Tagged) => ({
    name: spec.name,
    labels: {
      [LABEL.namespace]: namespace,
      [LABEL.operation]: spec.operationId,
      [LABEL.role]: spec.role,
      [LABEL.holder]: spec.holder,
    },
  });
  const ours = { [LABEL.namespace]: namespace };

  /**
   * A point's own frozen disks carry the labels of the disks they were taken from. They come and go with their point,
   * so they are not listed: one could be mistaken for the disk that an operation made, or for an orphan.
   */
  const listed = async (kind: ResourceKind, labels: Record<string, string>): Promise<readonly (Network | Disk | Machine | Point)[]> =>
    kind === 'disk' ? (await client.disk.list({ labels })).filter((disk) => !disk.frozen) : client[kind].list({ labels });

  const owned = (kind: ResourceKind, thing: Network | Disk | Machine | Point): OwnedThing => ({
    kind,
    id: thing.id,
    role: thing.labels?.[LABEL.role] ?? null,
    holder: thing.labels?.[LABEL.holder] ?? null,
    operationId: thing.labels?.[LABEL.operation] ?? null,
  });

  /** Reads the thing's labels back before touching it. Something without our namespace is never changed. */
  const assertOurs = async (kind: ResourceKind, value: string): Promise<void> => {
    const thing = await (kind === 'network'
      ? client.network.get(id.network(value))
      : kind === 'disk'
        ? client.disk.get(id.disk(value))
        : kind === 'machine'
          ? client.machine.get(id.machine(value))
          : client.point.get(id.point(value)));
    if (thing.labels?.[LABEL.namespace] !== namespace) {
      throw new ProviderError('forbidden', 'not-owned', `the ${kind} does not carry this installation's namespace`);
    }
  };

  const pointFacts = (point: Point): PointFacts => ({
    id: point.id,
    ready: point.ready,
    failed: point.failed ?? point.doubtful ?? null,
    machine: point.of,
    disks: point.disks,
    nets: point.shape.devices.filter((device) => device.kind === 'net').map((device) => device.name),
  });

  return {
    connected: true,

    cluster: () =>
      guard(async () => {
        const [version, nodes] = await Promise.all([client.cluster.version(), client.node.list()]);
        return {
          build: version.build,
          sdkVersion,
          nodes: nodes.map((node) => ({
            name: node.name,
            worker: node.kind === 'worker',
            open:
              node.kind === 'worker' &&
              node.health !== 'dead' &&
              node.placement !== 'excluded' &&
              (node.membership ?? 'serving') === 'serving',
            architecture: 'architecture' in node && typeof node.architecture === 'string' ? node.architecture : null,
          })),
        };
      }),

    inventory: () =>
      guard(async () => {
        const kinds: ResourceKind[] = ['machine', 'point', 'disk', 'network'];
        const lists = await Promise.all(kinds.map(async (kind) => (await listed(kind, ours)).map((thing) => owned(kind, thing))));
        return lists.flat();
      }),

    findByOperation: (kind, operationId) =>
      guard(async () => (await listed(kind, { ...ours, [LABEL.operation]: operationId })).map((thing) => thing.id)),

    createNetwork: (spec) => guard(async () => (await client.network.create(described(spec))).id),

    importImage: (spec, signal) =>
      guard(async () => (await client.disk.fromImage(spec.reference, described(spec), { wait: true, signal })).id),

    copyDisk: (spec, signal) => guard(async () => (await client.disk.copy(id.disk(spec.disk), described(spec), { wait: true, signal })).id),

    bootMachine: (spec: BootSpec) =>
      guard(async () => {
        const machine = await client.machine.create({
          ...described(spec),
          from: await client.image.oci(id.disk(spec.disk)),
          cpus: spec.cpus,
          memory: MiB(spec.memoryMiB),
          ...(spec.command ? { command: spec.command } : {}),
          ...(spec.args ? { args: spec.args } : {}),
          ...(spec.env ? { env: spec.env } : {}),
          ...(spec.on === undefined ? {} : { on: spec.on }),
          devices: [client.machine.device.net({ name: 'eth0', network: id.network(spec.network), egress: EGRESS[spec.egress] })],
        });
        return machine.id;
      }),

    startFork: (spec: ForkSpec) =>
      guard(async () => {
        const point = await client.point.get(id.point(spec.point));
        if (point.kind !== 'oci') throw new ProviderError('invalid', 'not-oci', 'only an oci point can be forked');
        const boot = spec.disks['boot'];
        if (boot === undefined) throw new ProviderError('invalid', 'no-boot-disk', 'the fork was given no boot disk');
        const mounts = new Map(point.shape.devices.flatMap((d) => (d.kind === 'block' ? [[d.name, d.mountAt] as const] : [])));
        const blocks = Object.entries(spec.disks)
          .filter(([name]) => name !== 'boot')
          .map(([name, disk]) => {
            const mountAt = mounts.get(name);
            return client.machine.device.block({ name, disk: id.disk(disk), ...(mountAt ? { mountAt } : {}) });
          });
        // `egress: false` goes in the create call itself: the machine never runs an instruction with any way out.
        const nets = pointFacts(point).nets.map((name) =>
          client.machine.device.net({ name, network: id.network(spec.network), egress: false }),
        );
        const machine = await client.machine.create({
          ...described(spec),
          from: await client.image.point(point, { disk: id.disk(boot) }),
          devices: [...nets, ...blocks],
          ...(spec.on === undefined ? {} : { on: spec.on }),
        });
        return machine.id;
      }),

    machine: (value) =>
      guard(async (): Promise<MachineFacts> => {
        const machine = await client.machine.get(id.machine(value));
        return {
          id: machine.id,
          phase: machine.phase,
          on: machine.on,
          role: machine.labels?.[LABEL.role] ?? null,
          nets: machine.devices.flatMap((device) =>
            device.kind === 'net'
              ? [
                  {
                    name: device.name,
                    network: device.network,
                    ip: device.ip,
                    egress: reachOf(device.egress),
                  } as const,
                ]
              : [],
          ),
          blocks: machine.devices.flatMap((device) => (device.kind === 'block' ? [{ name: device.name, disk: device.disk }] : [])),
        };
      }),

    untilRunning: (value, signal) =>
      guard(async () => {
        await client.machine.until(id.machine(value), 'running', { signal });
      }),

    capture: (spec) => guard(async () => (await client.machine.capture(id.machine(spec.machine), described(spec))).id),

    untilPointReady: (value, signal) =>
      guard(async () => pointFacts(await client.waitForReady(await client.point.get(id.point(value)), { signal }))),

    point: (value) => guard(async () => pointFacts(await client.point.get(id.point(value)))),

    exec: (value, command, options) => guard(() => run(client, value, command, options)),

    writeFile: (value, path, data, options) =>
      guard(async () => {
        await client.machine.fs.write(id.machine(value), path, data, options ?? {});
      }),

    openTerminal: (value, size) =>
      guard(async () => {
        const process = await client.machine.connect(id.machine(value), { terminal: size });
        return {
          output: process.output,
          write: (data) => process.write(data),
          resize: (next) => process.resize(next),
          close: () => process.close(),
        };
      }),

    remove: (kind, value, signal) =>
      guard(async () => {
        try {
          await assertOurs(kind, value);
          if (kind === 'network') await client.network.remove(id.network(value));
          else if (kind === 'disk') await client.disk.remove(id.disk(value));
          else if (kind === 'point') await client.point.remove(id.point(value));
          else {
            const machine = await client.machine.get(id.machine(value));
            if (machine.phase !== 'stopped') await client.machine.stop(machine.id, { force: true, wait: true, signal });
            // Its disks stay: each one is a resource of its own in the ledger and is removed on its own account.
            await client.machine.remove(machine.id);
          }
        } catch (error) {
          if (failed(error, 'missing')) return;
          throw error;
        }
      }),

    close: () => client.close(),
  };
}

const DEFAULT_OUTPUT = 256 * 1024;

/** Runs a command and keeps at most `maxOutputBytes` of each stream; the rest is read and dropped so the command can end. */
async function run(client: Client, machine: string, command: readonly string[], options: ExecSpec): Promise<ExecResult> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const limit = options.maxOutputBytes ?? DEFAULT_OUTPUT;
  const process = await client.machine.spawn(id.machine(machine), command, {
    signal,
    ...(options.user ? { user: options.user } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (options.input !== undefined) await process.write(options.input);
  await process.end();
  let truncated = false;
  const collect = async (stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    let kept = 0;
    for await (const chunk of stream) {
      const room = limit - kept;
      if (chunk.length > room) truncated = true;
      if (room > 0) {
        const part = chunk.subarray(0, room);
        chunks.push(part);
        kept += part.length;
      }
    }
    return Buffer.concat(chunks);
  };
  const [stdout, stderr, ended] = await Promise.all([collect(process.output), collect(process.errors), process.exit]);
  if (signal.aborted) throw new ProviderError('timed_out', 'exec-deadline', 'the command ran past its deadline');
  const code = 'code' in ended ? ended.code : 'signal' in ended ? 128 + (SIGNALS[ended.signal.replace(/^SIG/, '')] ?? 0) : 128;
  return { code, stdout, stderr, truncated };
}

const SIGNALS: Record<string, number> = { HUP: 1, INT: 2, QUIT: 3, ABRT: 6, KILL: 9, SEGV: 11, PIPE: 13, ALRM: 14, TERM: 15 };
