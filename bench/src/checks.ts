import type { CapabilityKey } from '../../controller/src/domain/capabilities.ts';
import type { EvidenceReport } from '@midstep/contract';

export type Check = EvidenceReport['checks'][number];

/** Everything the driver sets out to show, in order. One that was never reached is reported as not run, not left out. */
export const CHECKS = {
  'boot.machine': 'A machine boots from the image and takes commands',
  'boot.fixture': 'Postgres and a process with a value held only in memory are running in it',
  'capture.points': 'The failed step has a ready point from before it and one from after it',
  'capture.once': 'The step ran exactly once in the original and its exit code came through',
  'survival.memory': 'A fork has the same process, with the same value in memory, still counting',
  'survival.postgres': 'A fork has the same Postgres server, not restarted, with the bad row in it',
  'survival.before': 'A fork of the before-point has the state from before the step ran',
  'survival.network': 'Limit, as documented: a step that needs the internet does not work in a fork',
  'fork.isolation': 'A fork reaches nothing: IPv4, IPv6, DNS, metadata, its gateway or the original',
  'fork.role': 'A copied step shell asks for permission and is held; the step does not run in the copy',
  'fork.divergence': 'Forks and the original do not see each other’s writes',
  'fork.terminal': 'A terminal opens in a fork over the management channel',
  'fork.cleanup': 'Closing a fork removes its machine, network and disks',
  'replay.original_gone': 'After the original is gone, its failure point still opens for inspection',
  'replay.same': 'Every replay of the unchanged step gives the original exit code',
  'replay.patch': 'With the source fix applied, the replay passes',
  'cleanup.all': 'At the end nothing that Midstep made is left on the cluster',
} as const;
export type CheckId = keyof typeof CHECKS;

/** The checks that have to pass before a part counts as shown on a cluster. */
export const SHOWN_BY = {
  'machine.boot': ['boot.machine'],
  'point.ready': ['capture.points', 'capture.once'],
  'state.survival': ['survival.memory', 'survival.postgres', 'survival.before', 'fork.divergence'],
  'fork.isolation': ['fork.isolation'],
  'fork.role': ['fork.role'],
  'cleanup.owned': ['fork.cleanup'],
  'terminal.channel': ['fork.terminal'],
} as const satisfies Partial<Record<CapabilityKey, readonly CheckId[]>>;

export class CheckFailed extends Error {}
export const expect = (ok: boolean, message: string): void => {
  if (!ok) throw new CheckFailed(message);
};

export class Checks {
  readonly #done = new Map<CheckId, Check>();
  readonly #log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.#log = log;
  }

  /** Runs one check and writes down how it went. `work` gives back what was seen. */
  async run(id: CheckId, work: () => Promise<string>): Promise<boolean> {
    try {
      this.#set(id, 'pass', await work());
      return true;
    } catch (error) {
      // An unexpected error is named, not quoted: the cluster's own messages can carry ids and addresses.
      const known = error instanceof CheckFailed || (error instanceof Error && 'code' in error && typeof error.code === 'string');
      const detail =
        error instanceof CheckFailed ? error.message : known ? `error ${(error as { code: string }).code}` : 'unexpected error';
      this.#set(id, 'fail', detail);
      return false;
    }
  }

  skip(id: CheckId, why: string): void {
    this.#set(id, 'not_run', why);
  }

  #set(id: CheckId, result: Check['result'], detail: string): void {
    this.#done.set(id, { id, title: CHECKS[id], result, detail });
    this.#log(`${{ pass: 'PASS', fail: 'FAIL', not_run: 'SKIP' }[result]}  ${id.padEnd(22)} ${detail}`);
  }

  passed(id: CheckId): boolean {
    return this.#done.get(id)?.result === 'pass';
  }

  list(): Check[] {
    return (Object.keys(CHECKS) as CheckId[]).map(
      (id) =>
        this.#done.get(id) ?? { id, title: CHECKS[id], result: 'not_run', detail: 'An earlier check failed, so this was not reached.' },
    );
  }
}
