import { newId } from '../../controller/src/domain/core.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { ProviderError, providerCode } from '../../controller/src/virtax/port.ts';
import { CheckFailed, expect } from './checks.ts';
import type { Compared, Race, Touched, TouchTable } from './cold-words.ts';
import { DriverGuest, readRepoFile } from './guest.ts';
import { Stage } from './stage.ts';
import { pace, sleep, until } from './wait.ts';

const DIR = '/run/midstep-cold';
const BIN = '/opt/midstep/cold';
const PAGES = 8192;
const CAPTURE_MS = 60_000;
const LAUNCH_MS = 60_000;
/** So many copies of a point may be lost to the cluster before this gives up. They count neither for nor against it. */
const LOST_MAX = 4;

export interface ColdRun {
  readonly image: string;
  readonly offsetsUs: readonly number[];
  /** Races in the machine before anything is captured, for each offset. */
  readonly runs: number;
  readonly copies: number;
  /** Copies at a time, if there is room for so many. */
  readonly atOnce: number;
  /** From the start of a race until both workers go, and when in between it is captured. */
  readonly raceMs: number;
  readonly captureAtMs: number;
  readonly patienceMs?: number;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}
export interface ColdFindings {
  readonly races: readonly (Compared & {
    /** The captured machine's own race. It was held still for a moment, and has to fetch its memory again in part. */
    readonly source: Race;
    /** From asking for the capture until the point was ready. */
    readonly pointReadyMs: number;
    readonly lost: readonly string[];
  })[];
  readonly touched: TouchTable | null;
  /** Why there is no table, if there is none. */
  readonly touchedProblem: string | null;
  /** How many copies were there at a time at most. */
  readonly atOnce: number;
}

/**
 * Whether a program in a copy has the same time as in the machine that the copy was taken of. Two workers race for a number
 * in a machine that was never captured, and then the same race is captured once, well before it is decided, and goes on in
 * many copies of that one point.
 *
 * The machines are made by the controller's own classes, but its rounds do not run: there is no job here, and a point that
 * belongs to none would be tidied away by them.
 */
export async function findCold(runtime: Runtime, options: ColdRun): Promise<{ findings: ColdFindings; clean: boolean }> {
  const lab = new ColdLab(runtime, options);
  const sweeper = lab.sweep();
  let findings: ColdFindings;
  let clean: boolean;
  try {
    findings = await lab.run();
  } finally {
    clean = await lab.clean();
    await sweeper.stop();
    if (!clean) options.log('something is left on the cluster; look with cleanup-plan, remove with cleanup-owned');
  }
  return { findings, clean };
}

class ColdLab {
  readonly #r: Runtime;
  readonly #o: ColdRun;
  readonly #patience: number;
  #most = 0;

  constructor(runtime: Runtime, options: ColdRun) {
    this.#r = runtime;
    this.#o = options;
    this.#patience = options.patienceMs ?? 60_000;
  }

  async run(): Promise<ColdFindings> {
    const { image, offsetsUs, runs, log } = this.#o;
    log('booting a machine');
    const spec = { image, command: ['/bin/sleep'], args: ['infinity'] };
    const job = await this.#r.jobs.drive(new Stage(this.#r).repo(), 'cold copies', spec);
    const source = new DriverGuest(this.#r.port, job.machine_id!);
    await source.must(['/bin/mkdir', '-p', DIR, BIN, '/run/midstep']);
    for (const name of ['race', 'touch']) {
      await source.write(`${BIN}/${name}`, readRepoFile(`fixtures/cold/${name}`), { mode: 0o755, user: 'root' });
    }
    // A copy is only used if its original was quarantined. There is no runner and no key in this one that could be ended.
    await source.must(['/usr/bin/touch', '/run/midstep/quarantined']);

    // All of this comes before the first capture, which changes the machine that is captured as well.
    const alone: Race[][] = [];
    for (const offset of offsetsUs) {
      log(`${runs} races with a gap of ${offset} us, with nothing captured`);
      const races: Race[] = [];
      for (let i = 0; i < runs; i += 1) {
        await this.#start(source, offset);
        races.push(await this.#outcome(source, this.#o.raceMs));
      }
      alone.push(races);
    }
    const original = await this.#orWhy(async () => {
      await this.#fill(source);
      return this.#touch(source);
    });

    const races = [];
    for (const [i, offsetUs] of offsetsUs.entries())
      races.push({ offsetUs, uncaptured: alone[i]!, ...(await this.#copied(source, offsetUs)) });
    const copy = typeof original === 'string' ? original : await this.#orWhy(() => this.#touchInCopy(source));
    const why = [original, copy].find((found) => typeof found === 'string');
    return {
      races,
      touched: typeof original === 'string' || typeof copy === 'string' ? null : { original, copy },
      touchedProblem: why ?? null,
      atOnce: this.#most,
    };
  }

  /** The table is an extra. What goes wrong with it does not take away what the races have shown. */
  async #orWhy(work: () => Promise<Touched[]>): Promise<Touched[] | string> {
    try {
      return await work();
    } catch (error) {
      if (this.#o.signal?.aborted === true || !(error instanceof CheckFailed || error instanceof ProviderError)) throw error;
      return error instanceof CheckFailed ? error.message : providerCode(error);
    }
  }

  /** The race goes on by itself. The connection that started it does not exist in a copy. */
  async #start(guest: DriverGuest, offsetUs: number): Promise<void> {
    this.#stopped();
    const race = `${BIN}/race ${offsetUs} ${this.#o.raceMs} ${DIR}`;
    await guest.must(['/bin/bash', '-c', `rm -f ${DIR}/result; setsid -f ${race} </dev/null >/dev/null 2>${DIR}/said`]);
  }

  /** Nobody asks the machine anything before its race can be over: each question would be another program that runs in it. */
  async #outcome(guest: DriverGuest, overInMs: number): Promise<Race> {
    await sleep(overInMs + 2 * pace.lookMs);
    const text = await until('the end of the race', this.#patience, async () => {
      this.#stopped();
      return (await guest.exec(['/bin/cat', `${DIR}/result`, `${DIR}/said`])).text.match(/^(kept=.*|race: .*)$/m)?.[0];
    });
    const [, kept, first, second] = /^kept=([01]) first_us=(\d+) second_us=(\d+)$/.exec(text) ?? [];
    expect(kept !== undefined, `the race did not work: ${text.slice(0, 120)}`);
    return { kept: kept === '1', firstUs: Number(first), secondUs: Number(second) };
  }

  async #copied(source: DriverGuest, offsetUs: number) {
    const { raceMs, captureAtMs, copies, log } = this.#o;
    await this.#start(source, offsetUs);
    await sleep(captureAtMs);
    const { point, readyMs } = await this.#capture(source, `race-${offsetUs}`);
    // With a result already there, the copies would all have that one and there would be nothing to compare.
    const early = (await source.exec(['/usr/bin/test', '-e', `${DIR}/result`])).code !== 0;
    expect(early, 'the capture took longer than the race, so there is no point from before its end');
    const ran = await this.#outcome(source, Math.max(0, raceMs - captureAtMs - readyMs));
    log(`captured once, ${captureAtMs / 1000} s into a race with a gap of ${offsetUs} us; starting ${copies} copies of that`);
    const races: Race[] = [];
    const lost: string[] = [];
    let begun = 0;
    const worker = async () => {
      while (begun - lost.length < copies && lost.length <= LOST_MAX) {
        begun += 1;
        const race = await this.#inCopy(point, (guest) => this.#outcome(guest, raceMs - captureAtMs));
        // No room for one more at a time. Those that have a place go on.
        if (race === null) {
          begun -= 1;
          return;
        }
        if (typeof race === 'string') lost.push(race);
        else races.push(race);
      }
    };
    const atOnce = await Promise.allSettled(Array.from({ length: this.#o.atOnce }, worker));
    for (const end of atOnce) if (end.status === 'rejected') throw end.reason;
    expect(races.length >= copies, `only ${races.length} of ${copies} copies could be run (${[...new Set(lost)].join(', ') || 'no room'})`);
    await this.#r.resources.removeOne(point);
    return { copies: races, source: ran, pointReadyMs: readyMs, lost };
  }

  async #capture(source: DriverGuest, name: string): Promise<{ point: string; readyMs: number }> {
    const { ops, port } = this.#r;
    const asked = performance.now();
    const made = { key: `capture:${name}`, kind: 'point', role: 'original', holder: this.#holder(), name: `midstep-cold-${name}` } as const;
    const point = await ops.create(made, (tag) => port.capture({ ...tag, machine: source.machine }));
    const facts = await port.untilPointReady(point, AbortSignal.timeout(CAPTURE_MS));
    expect(facts.ready && facts.failed === null, 'the point cannot be used');
    return { point, readyMs: Math.round(performance.now() - asked) };
  }

  /** One isolated copy, as every other one of Midstep's. Null when there is no place for it, and a code when it was lost. */
  async #inCopy<T>(point: string, work: (guest: DriverGuest) => Promise<T>): Promise<T | string | null> {
    this.#stopped();
    const { ledger, forks, resources, port } = this.#r;
    const holder = newId('run');
    if (!ledger.reserve(holder, 'driver', 600_000).admitted) return null;
    this.#most = Math.max(this.#most, ledger.used().machines - 1);
    try {
      const { machine } = await forks.open(holder, { provider_id: point }, AbortSignal.timeout(LAUNCH_MS), { carriesStep: true });
      return await work(new DriverGuest(port, machine));
    } catch (error) {
      if (error instanceof ProviderError) return providerCode(error);
      if (error instanceof DOMException && error.name === 'TimeoutError') return 'provider_timed_out';
      throw error;
    } finally {
      forks.close(holder);
      await until('the end of a copy', this.#patience, () => resources.settled(holder));
      ledger.release(holder);
    }
  }

  async #fill(guest: DriverGuest): Promise<void> {
    await guest.must([
      '/bin/bash',
      '-c',
      `cd ${DIR} && rm -f ready go touched && setsid -f ${BIN}/touch ${PAGES} ${DIR} </dev/null >/dev/null 2>${DIR}/said`,
    ]);
    await until('memory to be filled', this.#patience, async () => (await guest.exec(['/usr/bin/test', '-e', `${DIR}/ready`])).code === 0);
  }

  async #touch(guest: DriverGuest): Promise<Touched[]> {
    await guest.must(['/usr/bin/touch', `${DIR}/go`]);
    const text = await until('the touch of every page', this.#patience, async () => {
      const { code, text: said } = await guest.exec(['/bin/cat', `${DIR}/touched`]);
      return code === 0 && said;
    });
    return text
      .trim()
      .split('\n')
      .map((line) => {
        const [what = '', ...numbers] = line.split('\t');
        const [mean = Number.NaN, median = Number.NaN, worst = Number.NaN] = numbers.map(Number);
        expect(!Number.isNaN(mean + median + worst), 'the table of touched pages cannot be read');
        return { what, mean, median, worst };
      });
  }

  async #touchInCopy(source: DriverGuest): Promise<Touched[]> {
    this.#o.log('touching memory in one more copy');
    await this.#fill(source);
    const { point } = await this.#capture(source, 'touch');
    const found = await this.#inCopy(point, (guest) => this.#touch(guest));
    if (found === null || typeof found === 'string') throw new CheckFailed(`the copy could not be used (${found ?? 'no room'})`);
    return found;
  }

  #holder(): string {
    return (this.#r.db.prepare('SELECT slot FROM jobs LIMIT 1').get() as { slot: string }).slot;
  }

  #stopped(): void {
    expect(this.#o.signal?.aborted !== true, 'stopped');
  }

  /** Deletes what has been let go of, all the time, in the place of the controller's rounds. */
  sweep(): { stop: () => Promise<void> } {
    const state = { stopped: false };
    const loop = (async () => {
      while (!state.stopped) {
        await this.#r.resources.sweep();
        await sleep(pace.lookMs);
      }
    })();
    return {
      stop: async () => {
        state.stopped = true;
        await loop;
      },
    };
  }

  /** The database is this run's alone, so everything in it goes. Also what the cluster made without its answer arriving. */
  async clean(): Promise<boolean> {
    const { db, ops, port } = this.#r;
    const look = async () => {
      await ops.recover();
      db.prepare(`UPDATE resources SET state = 'deleting', next_attempt_at = 0 WHERE state = 'live'`).run();
      return (await port.inventory()).length === 0;
    };
    return until('an empty inventory', 3 * this.#patience, () => look().catch(() => false)).then(
      () => true,
      () => false,
    );
  }
}
