import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { connect, type Client } from 'virtax';
import { control, Failed, type Control, type FakeExec } from 'virtax/testing';
import { reachOf } from '../src/virtax/egress.ts';
import { LABEL, sdkPort } from '../src/virtax/sdk.ts';
import type { Tagged, VirtaxPort } from '../src/virtax/port.ts';

/**
 * These run the real SDK client against the control-plane fake that upstream ships in `virtax/testing`. They prove
 * Midstep's calls are well formed and its error mapping is right. They prove nothing about a real cluster.
 */
let cluster: Control;
let client: Client;
let port: VirtaxPort;
let execs: FakeExec[];
const soon = () => AbortSignal.timeout(5000);
const tag = (operationId: string, role: Tagged['role'] = 'original'): Tagged => ({
  name: `t-${operationId}`,
  operationId,
  role,
  holder: 'job_test',
});

async function start(options: Parameters<typeof control>[0] = {}): Promise<void> {
  execs = [];
  cluster = await control({
    exec: (exec) => {
      execs.push(exec);
      if (exec.command[0] === 'fail') return { output: 'partial', errors: 'broken\n', code: 7 };
      if (exec.command[0] === 'killed') return { signal: 'TERM' };
      if (exec.command[0] === 'loud') return { output: 'x'.repeat(5000), code: 0 };
      return { output: `ran ${exec.command.join(' ')}\n`, code: 0 };
    },
    ...options,
  });
  client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
  port = sdkPort(client, 'ns-a');
}
beforeEach(() => start());
afterEach(async () => {
  await client.close();
  await cluster.close();
});

async function boot(p: VirtaxPort = port): Promise<{ machine: string; network: string; disk: string }> {
  const network = await p.createNetwork(tag('op_net'));
  const disk = await p.importImage({ ...tag('op_disk'), reference: 'docker.io/library/busybox:1.37' }, soon());
  const machine = await p.bootMachine({ ...tag('op_mch'), disk, network, cpus: 2, memoryMiB: 1024, egress: 'all' });
  await p.untilRunning(machine, soon());
  return { machine, network, disk };
}

describe('the SDK adapter against the upstream fake', () => {
  test('capture, then a fork on its own network with no egress and its own disk', async () => {
    const { machine, network } = await boot();
    const pointId = await port.capture({ ...tag('op_pt'), machine });
    const point = await port.untilPointReady(pointId, soon());
    expect(point).toMatchObject({ id: pointId, ready: true, failed: null, machine, nets: ['eth0'] });
    const forkNet = await port.createNetwork(tag('op_fnet', 'fork'));
    const copy = await port.copyDisk({ ...tag('op_fdisk', 'fork'), disk: point.disks['boot']! }, soon());
    const fork = await port.startFork({ ...tag('op_fork', 'fork'), point: pointId, network: forkNet, disks: { boot: copy } });
    const facts = await port.machine(fork);
    expect(fork).not.toBe(machine);
    expect(facts.role).toBe('fork');
    expect(facts.nets).toEqual([expect.objectContaining({ name: 'eth0', network: forkNet, egress: 'none' })]);
    expect(forkNet).not.toBe(network);
    expect(facts.blocks).toEqual([{ name: 'boot', disk: copy }]);

    // The deny has to be in the create request on the wire, not applied by a later call.
    const create = cluster.server.calls.filter((call) => call.method.endsWith('Machine.Create') || call.method.endsWith('/Create')).at(-1);
    expect(JSON.stringify(create?.request)).toContain('"egress":{"everything":false,');
    expect(cluster.server.calls.some((call) => /SetEgress/.test(call.method))).toBe(false);
  });

  test('a machine is made on the worker that was asked for, and says where it is', async () => {
    const { machine, network, disk } = await boot();
    expect((await port.machine(machine)).on).toBe('worker-1');
    const point = await port.untilPointReady(await port.capture({ ...tag('op_pt'), machine }), soon());
    const copy = await port.copyDisk({ ...tag('op_fdisk', 'fork'), disk: point.disks['boot']! }, soon());
    const fork = await port.startFork({ ...tag('op_fork', 'fork'), point: point.id, network, disks: { boot: copy }, on: 'worker-2' });
    expect((await port.machine(fork)).on).toBe('worker-2');
    const own = await port.copyDisk({ ...tag('op_own'), disk }, soon());
    const second = await port.bootMachine({ ...tag('op_b'), disk: own, network, cpus: 1, memoryMiB: 512, egress: 'none', on: 'worker-2' });
    expect((await port.machine(second)).on).toBe('worker-2');
  });

  test('a worker that is kept out of placement is not open', async () => {
    await client.node.exclude('worker-2');
    const { nodes } = await port.cluster();
    expect(nodes.filter((node) => node.worker).map(({ name, open }) => [name, open])).toEqual([
      ['worker-1', true],
      ['worker-2', false],
    ]);
  });

  test('a machine for a job is created with every private network closed to it, and read back as that', async () => {
    const network = await port.createNetwork(tag('op_net'));
    const disk = await port.importImage({ ...tag('op_disk'), reference: 'docker.io/library/busybox:1.37' }, soon());
    const machine = await port.bootMachine({ ...tag('op_mch'), disk, network, cpus: 1, memoryMiB: 512, egress: 'internet' });
    expect((await port.machine(machine)).nets).toEqual([expect.objectContaining({ network, egress: 'internet' })]);

    const net = (await client.machine.get(machine as Parameters<typeof client.machine.get>[0])).devices.find((d) => d.kind === 'net');
    const rules = net?.kind === 'net' && typeof net.egress !== 'boolean' ? net.egress : [];
    // Each address on its own, and not the list once more: what counts is that some rule closes it before all is let out.
    const closed = (address: string, port: number) => {
      const number = (ip: string) => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
      return rules.some(({ action, to, ports }) => {
        const [base = '', bits = '32'] = to.split('/');
        const size = 2 ** (32 - Number(bits));
        const covers = Math.floor(number(address) / size) === Math.floor(number(base) / size);
        return action === 'deny' && covers && (ports === undefined || ports.length === 0 || JSON.stringify(ports).includes(String(port)));
      });
    };
    for (const address of [
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.9.9',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '127.0.0.1',
    ]) {
      expect(closed(address, 443), address).toBe(true);
    }
    for (const address of ['1.1.1.1', '140.82.112.3', '172.32.0.1', '100.128.0.1', '192.0.2.1'])
      expect(closed(address, 443), address).toBe(false);
    expect([closed('1.1.1.1', 25), closed('1.1.1.1', 80)]).toEqual([true, false]);

    // Any other set of rules is not taken for ours.
    expect(reachOf(rules)).toBe('internet');
    expect(reachOf(rules.slice(1))).toBe('other');
    expect(reachOf([{ action: 'allow', to: '0.0.0.0/0' }, ...rules.slice(1)])).toBe('other');
  });

  test('a disk of a point that is not ready yet cannot be copied', async () => {
    const { machine } = await boot();
    // The fake finishes a point after 20 ms. A slow computer would lose that race, so here it takes longer.
    const wait = globalThis.setTimeout;
    const held = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((run: () => void, ms?: number) => wait(run, ms === 20 ? 20_000 : ms));
    const pointId = await port.capture({ ...tag('op_pt'), machine });
    held.mockRestore();
    const early = await port.point(pointId);
    expect(early.ready).toBe(false);
    await expect(port.copyDisk({ ...tag('op_early'), disk: early.disks['boot']! }, soon())).rejects.toMatchObject({ kind: 'conflict' });
  });

  test('exec keeps exit codes, maps signals and caps output', async () => {
    const { machine } = await boot();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const failedRun = await port.exec(machine, ['fail'], { timeoutMs: 5000 });
    expect([failedRun.code, text(failedRun.stdout), text(failedRun.stderr)]).toEqual([7, 'partial', 'broken\n']);
    expect((await port.exec(machine, ['killed'], { timeoutMs: 5000 })).code).toBe(143);
    const loud = await port.exec(machine, ['loud'], { timeoutMs: 5000, maxOutputBytes: 100 });
    expect([loud.stdout.length, loud.truncated]).toEqual([100, true]);
    await port.exec(machine, ['cat'], { timeoutMs: 5000, input: 'hello', user: 'runner', cwd: '/w', env: { A: '1' } });
    expect(execs.at(-1)).toMatchObject({ user: 'runner', cwd: '/w' });
    expect(text(execs.at(-1)!.input)).toBe('hello');
  });

  test('inventory and lookups only see this namespace', async () => {
    const mine = await boot();
    const other = sdkPort(client, 'ns-b');
    const theirs = await boot(other);
    const ids = (await port.inventory()).map((thing) => thing.id);
    expect(ids).toContain(mine.machine);
    expect(ids).not.toContain(theirs.machine);
    expect(await port.findByOperation('machine', 'op_mch')).toEqual([mine.machine]);
  });

  test('removal refuses anything outside the namespace, and treats an already-gone thing as removed', async () => {
    const stranger = await client.network.create({ name: 'someone-elses' });
    await expect(port.remove('network', stranger.id, soon())).rejects.toMatchObject({ kind: 'forbidden', code: 'not-owned' });
    expect(await client.network.get(stranger)).toBeTruthy();
    const { machine, network, disk } = await boot();
    await port.remove('machine', machine, soon());
    await port.remove('machine', machine, soon());
    await port.remove('disk', disk, soon());
    await port.remove('network', network, soon());
    expect(await port.inventory()).toEqual([]);
  });

  test('labels are written by the create call itself', async () => {
    const { machine } = await boot();
    expect((await client.machine.get(machine as `mch_${string}`)).labels).toEqual({
      [LABEL.namespace]: 'ns-a',
      [LABEL.operation]: 'op_mch',
      [LABEL.role]: 'original',
      [LABEL.holder]: 'job_test',
    });
  });

  test('a lost answer is reported as unknown, never as a failure', async () => {
    await client.close();
    await cluster.close();
    await start({
      handlers: {
        'Network.Create': () => {
          throw Object.assign(new Error('deadline'), { code: 4, details: 'too slow' });
        },
        'Disk.Copy': () => {
          throw new Failed('exhausted', 'no room');
        },
      },
    });
    await expect(port.createNetwork(tag('op_x'))).rejects.toMatchObject({ name: 'ProviderError', kind: 'outcome_unknown' });
    const disk = await port.importImage({ ...tag('op_disk'), reference: 'docker.io/library/busybox:1.37' }, soon());
    await expect(port.copyDisk({ ...tag('op_c'), disk }, soon())).rejects.toMatchObject({ kind: 'exhausted' });
  });

  test('cluster facts come from the cluster', async () => {
    const info = await port.cluster();
    expect(info.sdkVersion).toBe('0.1.21');
    expect(info.build).toEqual(expect.any(String));
  });
});

test('closing a terminal is not an error that nobody handles', async () => {
  // As the real client does it: everything that is still waiting on the call fails when the call is given up.
  let cut: (error: Error) => void = () => undefined;
  const lost = new Promise<never>((_resolve, reject) => (cut = reject));
  lost.catch(() => undefined);
  const client = {
    machine: {
      connect: async () => ({
        exit: lost,
        output: (async function* () {
          yield new Uint8Array([36]);
          await lost;
        })(),
        write: async () => undefined,
        resize: async () => undefined,
        close: async () => cut(new Error('cancelled')),
      }),
    },
  } as unknown as Client;
  const terminal = await sdkPort(client, 'ns').openTerminal('mch_00000000000000000001', { columns: 80, rows: 24 });
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', note);
  await terminal.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', note);
  expect(unhandled).toEqual([]);
});
