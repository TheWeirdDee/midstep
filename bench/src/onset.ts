import { describeOnset, completedOf } from '@midstep/contract/moment';
import { onsetDifferences, onsetVerdict, type OnsetDifferences, type OnsetVerdict } from '@midstep/contract/onset';
import { newId, sha256 } from '../../controller/src/domain/core.ts';
import type { OnsetCaptureRow, OnsetRow, OnsetRunRow, OnsetStop } from '../../controller/src/domain/rows.ts';
import { progressOf, THINNED } from '../../controller/src/onset/progress.ts';
import type { Progress } from '../../controller/src/onset/search.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import type { VirtaxPort } from '../../controller/src/virtax/port.ts';
import { expect } from './checks.ts';
import { DriverGuest, STATE } from './guest.ts';
import { Stage } from './stage.ts';
import { pace, sleep, until } from './wait.ts';

export interface OnsetRun {
  readonly image: string;
  /** What the step is called in the record, and the program that it is. */
  readonly name: string;
  readonly script: string;
  readonly copies: number;
  readonly copiesMax: number;
  readonly recordings: number;
  readonly intervalMs: number | null;
  readonly settle: 'guest' | 'none';
  readonly stop: OnsetStop;
  readonly truth: TruthReader;
  /** How long the cluster may take to let go of something. */
  readonly patienceMs?: number;
  /** Ends the search early. Everything is still removed. */
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}

/** Everything that was seen, without the names that the cluster has for its things, and without what the step printed. */
export interface OnsetFindings {
  readonly step: { readonly name: string; readonly sha256: string; readonly exitCode: number; readonly tookMs: number };
  readonly asked: Pick<OnsetRow, 'copies' | 'copies_max' | 'interval_ms' | 'settle'> & {
    readonly stop: OnsetStop;
    readonly recordings: number;
  };
  readonly state: OnsetRow['state'];
  readonly errorCode: string | null;
  readonly verdict: OnsetVerdict | null;
  readonly words: { readonly headline: string; readonly notes: string[] } | null;
  readonly differences: OnsetDifferences | null;
  readonly recordings: {
    readonly run: number;
    readonly state: string;
    readonly exitCode: number | null;
    readonly runMs: number | null;
    /** How often it was captured at its end. It doubles each time that every second capture is given up. */
    readonly intervalMs: number | null;
    readonly captures: {
      readonly ordinal: number;
      readonly atMs: number;
      readonly untilMs: number | null;
      readonly readyMs: number | null;
      readonly problem: string | null;
      /** Given up for later ones, because the run took longer than its captures were planned for. */
      readonly thinned: boolean;
    }[];
  }[];
  readonly runs: {
    readonly run: number;
    readonly kind: OnsetRunRow['kind'];
    readonly capture: number | null;
    readonly state: string;
    readonly exitCode: number | null;
    readonly errorCode: string | null;
    readonly launchMs: number | null;
    readonly runMs: number | null;
    readonly settle: unknown;
  }[];
  /** What the step itself wrote down, if it is one of ours. Put in when the search was over, which never saw it. */
  readonly truth: { readonly atMs: number; readonly inside: boolean } | null;
}

/**
 * Reads the moment that a fixture wrote down for itself. It is apart from the search on purpose: nothing in the controller
 * knows that there is such a file, and what is read here is only looked at when there is an answer to hold against it.
 */
export class TruthReader {
  readonly #found = new Map<string, number>();

  readonly read =
    (port: () => VirtaxPort) =>
    async (machine: string, runId: string): Promise<void> => {
      const { code, text } = await new DriverGuest(port(), machine).exec(['/bin/cat', `${STATE}/driver/truth`, `${STATE}/track/began`]);
      const [up, began] = text.trim().split('\n').map(Number);
      if (code === 0 && Number.isFinite(up) && Number.isFinite(began)) this.#found.set(runId, Math.round(up! * 1000 - began!));
    };

  of(runId: string | null): number | null {
    return runId === null ? null : (this.#found.get(runId) ?? null);
  }
}

/**
 * Looks for the moment in one step, with no GitHub in it. The step runs once in a machine of its own, through the real step
 * shell, which captures the point before it. Everything after that is what the controller does when an owner asks for it.
 */
export async function findOnset(runtime: Runtime, options: OnsetRun): Promise<{ findings: OnsetFindings; clean: boolean }> {
  const stage = new Stage(runtime);
  const { jobs, port, db, clock, resources, onset } = runtime;
  const { log } = options;
  const patience = options.patienceMs ?? 60_000;
  let jobId: string | null = null;
  let searchId: string | null = null;
  let pump: { stop: () => Promise<void> } | null = null;
  let findings: OnsetFindings;
  let clean: boolean;
  const stopped = () => expect(options.signal?.aborted !== true, 'stopped');
  try {
    // The first round tidies up after a run that died. It has to be over before there is anything new to mistake for that.
    await runtime.tick();
    runtime.start(pace.roundMs);
    log('booting a machine');
    const job = await jobs.drive(stage.repo(), `onset ${options.name}`.slice(0, 60), {
      image: options.image,
      command: ['/bin/sleep'],
      args: ['infinity'],
    });
    jobId = job.id;
    stopped();
    const guest = new DriverGuest(port, job.machine_id!);
    const user = await guest.install(false, { git: false });
    await guest.write('/work/step', options.script, { mode: 0o755, user });
    // The point before a step that passed is as good a start as the one before a step that failed.
    jobs.setMode(jobId, 'full-history');
    pump = stage.answerQuestions(guest);
    log('running the step once, with a point before it');
    const first = await stage.step(guest, user, 'step', '/work/step\n', runtime.config.limits.replayTimeoutMs + 60_000);
    await pump.stop();
    pump = null;
    log(`it took ${(first.ms / 1000).toFixed(1)} s and ended with ${first.code}`);
    jobs.finish(jobId, 'failed', null, clock.now());
    await until('the end of the first machine', patience, () => runtime.ledger.used().machines === 0);
    stopped();

    const { id: stepId } = db.prepare('SELECT id FROM steps WHERE job_id = ? ORDER BY ordinal DESC').get(jobId) as { id: string };
    searchId = onset.request({
      jobId,
      stepId,
      actor: stage.actor(),
      key: newId('op'),
      copies: options.copies,
      copiesMax: options.copiesMax,
      recordings: options.recordings,
      intervalMs: options.intervalMs,
      settle: options.settle,
      stop: options.stop,
    });
    const search = () => db.prepare('SELECT * FROM onset_searches WHERE id = ?').get(searchId) as OnsetRow;
    let said = '';
    while (['queued', 'recording', 'searching'].includes(search().state) && options.signal?.aborted !== true) {
      const now = standing(progressOf(db, search()));
      if (now !== said) log(now);
      said = now;
      await sleep(pace.lookMs);
    }
    if (options.signal?.aborted === true) onset.cancel(searchId, stage.actor());
    findings = gather(runtime, search(), options, { exitCode: first.code, tookMs: first.ms });
  } finally {
    await pump?.stop();
    if (searchId !== null) onset.cancel(searchId, stage.actor());
    if (jobId !== null) {
      jobs.finish(jobId, 'infra_error', 'driver_stopped', clock.now());
      db.prepare('UPDATE points SET expires_at = 0 WHERE job_id = ?').run(jobId);
    }
    resources.releaseHolder(`img_${sha256(options.image).slice(0, 24)}`);
    // Also when something went wrong: nobody else will come for these.
    clean = await until('an empty inventory', 3 * patience, async () => (await port.inventory()).length === 0).then(
      () => true,
      () => false,
    );
    if (!clean) log('something is left on the cluster; look with cleanup-plan, remove with cleanup-owned');
    await runtime.stop();
  }
  return { findings, clean };
}

/** Where a search is, in one line. */
function standing({ recordings, endMs, moments, control }: Progress): string {
  if (endMs === null)
    return recordings.open > 0 ? `recording run ${completedOf(recordings) + 1}` : `${completedOf(recordings)} recorded, none failed yet`;
  const tested = moments.filter(({ tally }) => completedOf(tally) + tally.open > 0);
  const marks = tested.map(({ ordinal, tally }) => `#${ordinal} ${tally.passed}/${completedOf(tally)}`);
  return `of ${moments.length} captures: ${marks.join('  ') || 'none tried yet'}   plain ${control.passed}/${completedOf(control)}`;
}

function gather(runtime: Runtime, search: OnsetRow, options: OnsetRun, ran: { exitCode: number; tookMs: number }): OnsetFindings {
  const { db } = runtime;
  const runs = db.prepare('SELECT * FROM onset_runs WHERE search_id = ? ORDER BY ordinal').all(search.id) as OnsetRunRow[];
  const captures = db
    .prepare('SELECT c.* FROM onset_captures c JOIN onset_runs r ON r.id = c.run_id WHERE r.search_id = ? ORDER BY c.ordinal')
    .all(search.id) as OnsetCaptureRow[];
  const verdict = search.verdict_json === null ? null : onsetVerdict.parse(JSON.parse(search.verdict_json));
  const truth = options.truth.of(search.recording_id);
  return {
    step: { name: options.name, sha256: sha256(options.script), ...ran },
    asked: {
      copies: search.copies,
      copies_max: search.copies_max,
      recordings: search.max_recordings,
      interval_ms: search.interval_ms,
      settle: search.settle,
      stop: search.settle_stop,
    },
    state: search.state,
    errorCode: search.error_code,
    verdict,
    words: verdict === null ? null : describeOnset(verdict),
    differences: search.differences_json === null ? null : onsetDifferences.parse(JSON.parse(search.differences_json)),
    recordings: runs
      .filter(({ kind }) => kind === 'recording')
      .map((run) => ({
        run: run.ordinal,
        state: run.state,
        exitCode: run.exit_code,
        runMs: run.run_ms,
        intervalMs: run.interval_ms,
        captures: captures
          .filter(({ run_id }) => run_id === run.id)
          .map((c) => ({
            ordinal: c.ordinal,
            atMs: c.at_ms,
            untilMs: c.until_ms,
            readyMs: c.ready_ms,
            problem: c.ready_ms === null ? c.reason : null,
            thinned: c.reason === THINNED,
          })),
      })),
    runs: runs.map((run) => ({
      run: run.ordinal,
      kind: run.kind,
      capture: captures.find(({ id }) => id === run.capture_id)?.ordinal ?? null,
      state: run.state,
      exitCode: run.exit_code,
      errorCode: run.error_code,
      launchMs: run.launch_ms,
      runMs: run.run_ms,
      settle: run.settle_json === null ? null : (JSON.parse(run.settle_json) as unknown),
    })),
    truth: truth === null ? null : { atMs: truth, inside: verdict !== null && holds(verdict, truth) },
  };
}

/** Whether a moment lies in the answer. Without a bracket there is nothing for it to lie in. */
function holds({ kind, last, first, endMs }: OnsetVerdict, atMs: number): boolean {
  return kind === 'between' && last !== null && atMs >= last.atMs && atMs <= (first?.untilMs ?? endMs ?? 0);
}

const seconds = (ms: number): string => (ms / 1000).toFixed(2).padStart(6);

/** The answer as text: a line for each capture of the recorded run, and the words that go with it. */
export function timeline({ verdict, words, differences, recordings, runs, truth }: OnsetFindings): string[] {
  if (verdict === null || words === null) return ['The search did not get to an answer.'];
  const lines: string[] = [];
  const bar = (passed: number, done: number) => '█'.repeat(Math.round((passed / done) * 20)).padEnd(20, '░');
  const count = (kind: OnsetRunRow['kind'], capture: number | null) => {
    const own = runs.filter((run) => run.kind === kind && run.capture === capture);
    const passed = own.filter(({ state }) => state === 'passed').length;
    const done = passed + own.filter(({ state }) => state === 'command_failed' || state === 'timed_out').length;
    return { passed, done, lost: own.length - done };
  };
  const shown = ({ passed, done, lost }: ReturnType<typeof count>) =>
    done === 0 && lost === 0
      ? '·'
      : `${done === 0 ? ' '.repeat(20) : bar(passed, done)}  ${passed} of ${done} passed${lost === 0 ? '' : `, ${lost} lost to the cluster`}`;
  const failed = recordings.find(({ state }) => state === 'command_failed' || state === 'timed_out');
  lines.push(`${'before the step'.padEnd(38)}${shown(count('plain', null))}   (plain replay)`);
  for (const { ordinal, atMs, untilMs, readyMs, thinned } of failed?.captures ?? []) {
    if (untilMs === null || thinned) continue;
    const mark = ordinal === verdict.last?.ordinal ? '┌' : ordinal === verdict.first?.ordinal ? '└' : ' ';
    lines.push(
      `${mark} #${String(ordinal).padEnd(2)} ${seconds(atMs)}-${seconds(untilMs).trim()} s`.padEnd(21) +
        `held ≤ ${readyMs} ms`.padEnd(17) +
        shown(count('copy', ordinal)),
    );
  }
  if (failed?.runMs != null)
    lines.push(`      ${seconds(failed.runMs)} s`.padEnd(38) + `the recorded run failed with exit code ${failed.exitCode}`);
  lines.push('', words.headline, ...words.notes.map((note) => `  ${note}`));
  if (differences !== null) {
    const { processes, files, machineFiles, output, partial } = differences;
    lines.push('', 'What is different between the two:');
    for (const name of processes.started) lines.push(`  + process ${name}`);
    for (const name of processes.ended) lines.push(`  - process ${name}`);
    for (const file of files) {
      const text = (value: string | null) => (value === null ? '' : JSON.stringify(value));
      const how = file.before === null && file.after === null ? '' : `  ${text(file.before)} → ${text(file.after)}`;
      lines.push(
        `  ${{ created: '+', changed: '~', removed: '-' }[file.change]} ${file.directory ? 'directory' : 'file'} ${file.path}${how}`,
      );
    }
    if (machineFiles > 0) lines.push(`  (and ${machineFiles} of the files that name the machine, which every copy has of its own)`);
    if (output !== '')
      lines.push(
        '  printed:',
        ...output
          .trimEnd()
          .split('\n')
          .map((line) => `    ${line}`),
      );
    if (partial) lines.push('  (not everything is listed)');
  }
  if (truth !== null)
    lines.push('', `The step itself noted ${seconds(truth.atMs).trim()} s, which is ${truth.inside ? 'inside' : 'not inside'} the answer.`);
  return lines;
}
