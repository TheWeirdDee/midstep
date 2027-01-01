import { answerLine, readQuestion, type CheckpointResponse } from '@midstep/contract';
import { newId } from '../../controller/src/domain/core.ts';
import type { RepoRow } from '../../controller/src/domain/rows.ts';
import type { Runtime } from '../../controller/src/runtime.ts';
import { STATE, type DriverGuest } from './guest.ts';
import { pace, sleep, until } from './wait.ts';

/** What a run without GitHub puts in the place of GitHub: a repository, somebody who may use it, and steps in a machine. */
export class Stage {
  readonly #r: Runtime;

  constructor(runtime: Runtime) {
    this.#r = runtime;
  }

  repo(): RepoRow {
    const { db, clock } = this.#r;
    const now = clock.now();
    db.prepare(
      `INSERT INTO repos (id, github_repo_id, full_name, trusted_ref, trusted_workflow, eligibility, eligibility_reason, capture_mode,
                          retention_hours, created_at, updated_at)
       VALUES (?, 0, 'midstep/driver', 'none', 'none', 'blocked', 'driver_only', 'rolling', 1, ?, ?) ON CONFLICT (github_repo_id) DO NOTHING`,
    ).run(newId('repo'), now, now);
    return db.prepare('SELECT * FROM repos WHERE github_repo_id = 0').get() as RepoRow;
  }

  actor(): string {
    const { db, clock } = this.#r;
    const found = db.prepare(`SELECT id FROM users WHERE kind = 'local-operator'`).get() as { id: string } | undefined;
    if (found !== undefined) return found.id;
    const id = newId('usr');
    db.prepare(`INSERT INTO users (id, kind, login, created_at) VALUES (?, 'local-operator', 'driver', ?)`).run(id, clock.now());
    return id;
  }

  /** Runs one step through the step shell, with its points before and after it, and waits for its end. */
  async step(guest: DriverGuest, user: string, name: string, script: string, ms = 180_000): Promise<{ code: number; ms: number }> {
    const file = `${STATE}/driver/${name}.sh`;
    await guest.write(file, script, { mode: 0o644, user });
    await guest.must(['/opt/midstep/fixture/run-step', name, file], { user });
    const read = async (kind: string) => (await guest.exec(['/bin/cat', `${STATE}/driver/${name}.${kind}`])).text.trim();
    const code = await until(`the end of step ${name}`, ms, async () => {
      const text = await read('code');
      return /^\d+$/.test(text) && text;
    });
    return { code: Number(code), ms: Number(await read('ms')) };
  }

  /** Stands where the host broker stands. Which machine is asking is known, because it is the one being read. */
  answerQuestions(guest: DriverGuest): { stop: () => Promise<void> } {
    const state = { stopped: false };
    const loop = (async () => {
      while (!state.stopped) {
        try {
          const role = (await this.#r.port.machine(guest.machine)).role ?? '';
          for (const { id, fields } of await guest.questions())
            await guest.answer(id, answerLine(this.decide(guest.machine, role, fields)));
        } catch {
          // The machine or the cluster did not answer. The shell asks again, and so do we.
        }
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

  decide(machine: string, labelRole: string, fields: Map<string, string>): CheckpointResponse {
    const question = readQuestion(fields, { machine, labelRole });
    return question === null ? { verdict: 'uncaptured', reason: 'not_understood' } : this.#r.checkpoint(question);
  }
}
