import type { MachineRole, ResourceKind } from '@midstep/contract';

/**
 * What Midstep needs from a virtualization cluster, in Midstep's own words. Nothing outside `controller/src/virtax/`
 * imports the SDK, so an upstream change lands in one file.
 */
export interface VirtaxPort {
  readonly connected: boolean;
  cluster(): Promise<ClusterInfo>;

  /** Everything carrying this installation's namespace label. The only things Midstep may ever delete. */
  inventory(): Promise<OwnedThing[]>;
  /** What a given operation made, found by label. Used to settle a create whose answer never arrived. */
  findByOperation(kind: ResourceKind, operationId: string): Promise<string[]>;

  createNetwork(spec: Tagged): Promise<string>;
  importImage(spec: Tagged & { reference: string }, signal: AbortSignal): Promise<string>;
  copyDisk(spec: Tagged & { disk: string }, signal: AbortSignal): Promise<string>;
  bootMachine(spec: BootSpec): Promise<string>;
  /** Starts a machine from a point. There is no egress parameter: a fork always starts with nothing allowed out. */
  startFork(spec: ForkSpec): Promise<string>;

  machine(id: string): Promise<MachineFacts>;
  untilRunning(id: string, signal: AbortSignal): Promise<void>;

  /** Answers when the cluster has accepted the capture. The state is not usable, nor necessarily taken, until ready. */
  capture(spec: Tagged & { machine: string }): Promise<string>;
  untilPointReady(id: string, signal: AbortSignal): Promise<PointFacts>;
  point(id: string): Promise<PointFacts>;

  exec(machine: string, command: readonly string[], options: ExecSpec): Promise<ExecResult>;
  writeFile(machine: string, path: string, data: string | Uint8Array, options?: { mode?: number; user?: string }): Promise<void>;
  openTerminal(machine: string, size: TerminalSize): Promise<TerminalStream>;

  /** Removes one thing. A thing that is already gone counts as removed. */
  remove(kind: ResourceKind, id: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface Tagged {
  readonly name: string;
  readonly operationId: string;
  readonly role: MachineRole;
  readonly holder: string;
}

export interface BootSpec extends Tagged {
  readonly disk: string;
  readonly network: string;
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly egress: Exclude<Reach, 'other'>;
  /** The worker that it has to be on. The cluster chooses when this is left out. */
  readonly on?: string;
}

/** Where a net may send to. `internet` is every public address: no private network, no metadata address and no mail. */
export type Reach = 'all' | 'internet' | 'none' | 'other';

export interface ForkSpec extends Tagged {
  readonly point: string;
  readonly network: string;
  /** Block device name to the writable copy made for this fork alone. */
  readonly disks: Readonly<Record<string, string>>;
  /** As in `BootSpec`. */
  readonly on?: string;
}

export interface ClusterInfo {
  readonly build: string;
  readonly sdkVersion: string;
  readonly nodes: readonly {
    name: string;
    architecture: string | null;
    worker: boolean;
    /** It is alive and takes new machines. */
    open: boolean;
  }[];
}

export interface OwnedThing {
  readonly kind: ResourceKind;
  readonly id: string;
  readonly role: string | null;
  readonly holder: string | null;
  readonly operationId: string | null;
}

export interface MachineFacts {
  readonly id: string;
  readonly phase: 'stopped' | 'running' | 'paused' | 'hibernated';
  /** The worker that has it. */
  readonly on: string;
  readonly role: string | null;
  readonly nets: readonly { name: string; network: string; ip: string; egress: Reach }[];
  readonly blocks: readonly { name: string; disk: string }[];
}

export interface PointFacts {
  readonly id: string;
  readonly ready: boolean;
  readonly failed: string | null;
  readonly machine: string;
  readonly disks: Readonly<Record<string, string>>;
  readonly nets: readonly string[];
}

export interface ExecSpec {
  readonly timeoutMs: number;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string | Uint8Array;
  readonly maxOutputBytes?: number;
}

export interface ExecResult {
  /** The exit code, or 128 + n when a signal ended the command. */
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly truncated: boolean;
}

export interface TerminalSize {
  readonly columns: number;
  readonly rows: number;
}

export interface TerminalStream {
  readonly output: AsyncIterable<Uint8Array>;
  write(data: Uint8Array | string): Promise<void>;
  resize(size: TerminalSize): Promise<void>;
  close(): Promise<void>;
}

export type ProviderErrorKind =
  | 'unavailable'
  | 'missing'
  | 'conflict'
  | 'exhausted'
  | 'forbidden'
  | 'invalid'
  /** The call may or may not have happened. Never retry a create on this without looking first. */
  | 'outcome_unknown'
  | 'point_failed'
  | 'timed_out';

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly code: string;
  constructor(kind: ProviderErrorKind, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProviderError';
    this.kind = kind;
    this.code = code;
  }
}

/**
 * A machine is held still for some milliseconds while it is captured, and a call that arrives just then is refused before
 * anything of it runs. Whoever talks to a machine that is being captured meets that, and asks again.
 */
export async function unlessHeld<T>(call: () => Promise<T>): Promise<T> {
  for (let left = 40; ; left -= 1) {
    try {
      return await call();
    } catch (error) {
      if (left === 0 || !(error instanceof ProviderError && error.code === 'wrong-phase')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Said by Midstep about a copy it refused to use, and not by the cluster. An owner has to be able to tell these apart. */
const OURS: ReadonlySet<string> = new Set([
  'isolation-unverified',
  'wrong-worker',
  'quarantine-failed',
  'helper-failed',
  'look-failed',
  'settle-failed',
  'settle-disturbed',
]);

/** What an owner gets to see of an error. The cluster's own text never is. */
export function providerCode(error: unknown): string {
  if (!(error instanceof ProviderError)) return 'internal_error';
  return OURS.has(error.code) ? error.code.replaceAll('-', '_') : `provider_${error.kind}`;
}
