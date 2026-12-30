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
  'original.network': 'A job’s own machine reaches the internet, and no private network, metadata address or mail server',
  'fork.isolation': 'A fork reaches nothing: IPv4, IPv6, DNS, metadata, its gateway or the original',
  'fork.packets': 'Seen from the server: packets of the original leave it, and no packet of a fork does',
  'fork.role': 'A copied step shell asks for permission and is held; the step does not run in the copy',
  'fork.divergence': 'Forks and the original do not see each other’s writes',
  'fork.terminal': 'A terminal opens in a fork over the management channel',
  'fork.cleanup': 'Closing a fork removes its machine, network and disks',
  'replay.original_gone': 'After the original is gone, its failure point still opens for inspection',
  'replay.same': 'Every replay of the unchanged step gives the original exit code',
  'replay.patch': 'With the source fix applied, the replay passes',
  'retention.failure_only': 'In failure-only mode a failed step has a point after it and none before, so it cannot be replayed',
  'retention.rolling': 'In rolling mode a newer point replaces the last one, and a note says why it went',
  'retention.full': 'In full-history mode points are kept, but never more than the limit',
  'limits.timeout': 'A replay that does not end is stopped at the time limit',
  'limits.machines': 'More replays than there is room for wait their turn, and the limit on machines holds',
  'limits.cancel': 'Canceling ends the running copies and gives their room back',
  'limits.session': 'An open copy whose time is up is closed and removed',
  'cleanup.lost': 'A copy whose creation was never confirmed is found by its label and removed',
  'cleanup.foreign': 'A thing that nobody recorded is set aside, not deleted',
  'refusal.no_room': 'A machine that the server has no room for is refused, and nothing is left of it',
  'refusal.point_gone': 'If a point is gone from the cluster, the replay says so instead of giving a result',
  'cleanup.all': 'At the end nothing that Midstep made is left on the cluster',
} as const;

/** What is shown on a job that GitHub gave to a runner of Midstep's. */
export const GITHUB_CHECKS = {
  'github.conclusion': 'GitHub says that the job failed, at one step, after the others succeeded',
  'github.runner': 'The runner that GitHub gave the job to is the machine that Midstep started for it',
  'github.points': 'The failed step has a ready point from before it and one from after it',
  'github.once': 'The step ran once, and GitHub got its own exit code',
  'inspect.memory': 'With the original gone, a copy has the process that the job started, with the same value in memory',
  'inspect.postgres': 'The copy has the job’s Postgres server, not restarted, with the bad row in it',
  'inspect.workspace': 'The copy’s workspace is at the commit that GitHub ran',
  'inspect.terminal': 'A database query typed into a terminal in the copy is answered, and the ticket for it works once',
  'copy.runner': 'No program of GitHub’s runner is alive in the copy, and no step shell',
  'copy.registration': 'GitHub does not know the job’s runner any more, and the files with its key are not in the copy',
  'copy.isolation': 'The original reached GitHub, and a copy reaches nothing',
  'copy.packets': 'Seen from the server: no packet of a copy leaves it',
  'copy.apart': 'Two copies share no machine, network or disk, and do not see each other’s writes',
  'job.replay': 'Every replay of the unchanged step ends as the step did on GitHub',
  'job.patch': 'With the source fix applied, the replay passes',
  'job.cleanup': 'Nothing of the copies is left on the cluster',
  'github.unchanged': 'GitHub’s record of the job is the same as before all of this',
} as const;
const TITLES = { ...CHECKS, ...GITHUB_CHECKS };
export type CheckId = keyof typeof TITLES;

/** Only the server that runs virtax can see these, so elsewhere they are left out. */
export const ON_THE_SERVER: ReadonlySet<CheckId> = new Set(['fork.packets', 'copy.packets']);
/** Needs a second machine and a minute, which somebody who only wants to see the failed run does not have to wait for. */
export const LIFECYCLE: ReadonlySet<CheckId> = new Set([
  'retention.failure_only',
  'retention.rolling',
  'retention.full',
  'limits.timeout',
  'limits.machines',
  'limits.cancel',
  'limits.session',
  'cleanup.lost',
  'cleanup.foreign',
  'refusal.no_room',
  'refusal.point_gone',
]);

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
/** And the same for the parts that only a real GitHub job can show. */
export const SHOWN_BY_GITHUB = {
  'runner.shim': ['github.conclusion', 'github.points', 'github.once', 'github.unchanged'],
  'github.jit': ['github.runner'],
} as const satisfies Partial<Record<CapabilityKey, readonly CheckId[]>>;

export class CheckFailed extends Error {}
export const expect = (ok: boolean, message: string): void => {
  if (!ok) throw new CheckFailed(message);
};

export class Checks {
  readonly #done = new Map<CheckId, Check>();
  readonly #planned: readonly CheckId[];
  readonly #log: (line: string) => void;

  constructor(planned: readonly CheckId[], log: (line: string) => void) {
    this.#planned = planned;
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
    this.#done.set(id, { id, title: TITLES[id], result, detail });
    this.#log(`${{ pass: 'PASS', fail: 'FAIL', not_run: 'SKIP' }[result]}  ${id.padEnd(22)} ${detail}`);
  }

  passed(id: CheckId): boolean {
    return this.#done.get(id)?.result === 'pass';
  }

  list(): Check[] {
    return this.#planned.map(
      (id) =>
        this.#done.get(id) ?? { id, title: TITLES[id], result: 'not_run', detail: 'An earlier check failed, so this was not reached.' },
    );
  }
}
