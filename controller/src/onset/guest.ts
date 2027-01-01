import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { OnsetStop } from '../domain/rows.ts';
import { parseReplayResult, type ReplayResult } from '../replay/outcome.ts';
import { ProviderError, unlessHeld, type ExecResult, type VirtaxPort } from '../virtax/port.ts';
import { parseScene, type Scene } from './scene.ts';

const BIN = '/opt/midstep/bin';
const TRACK = `${BIN}/midstep-track`;
const SETTLE = `${BIN}/midstep-settle`;
const SHIM = fileURLToPath(new URL('../../../shim/bin/', import.meta.url));
/** Of what the step prints, as much as is kept of a run. */
const OUTPUT_BYTES = 32 * 1024;

/** How far a tracked step is, in the machine's own time since it began. */
export interface Look {
  readonly atMs: number;
  /** Null while it runs. `unreadable` when it ended without the helper's word on how. */
  readonly ended: ReplayResult | 'unreadable' | null;
}

/** What was done to the memory of a copy before its step counted. */
export interface Settled {
  readonly mode: OnsetStop;
  readonly processes: number;
  /** Pages that were read, and pages that were also written with what was in them. */
  readonly read: number;
  readonly written: number;
  readonly readMs: number;
  readonly stoppedMs: number;
  /** Not every page was reached in the time that there is for it. */
  readonly partial: boolean;
}

/** The step in one copy, started there or carried over from the machine that the copy was taken of. */
export class TrackedStep {
  readonly #port: VirtaxPort;
  readonly #machine: string;

  constructor(port: VirtaxPort, machine: string) {
    this.#port = port;
    this.#machine = machine;
  }

  /** The image of a runner can be older than these helpers, so they are always brought along. */
  async install(): Promise<void> {
    for (const path of [TRACK, SETTLE]) {
      const text = readFileSync(SHIM + path.slice(BIN.length + 1), 'utf8').replaceAll('\r\n', '\n');
      await unlessHeld(() => this.#port.writeFile(this.#machine, path, text, { mode: 0o755, user: 'root' }));
    }
  }

  async start(stepOrdinal: number, timeoutMs: number): Promise<Look> {
    return readLook(await this.#ask([TRACK, 'start', '--step', String(stepOrdinal), '--timeout', String(Math.ceil(timeoutMs / 1000))]));
  }

  async look(): Promise<Look> {
    return readLook(await this.#ask([TRACK, 'look']));
  }

  /** Comes back when the step has ended, or after so many seconds. */
  async wait(seconds: number): Promise<Look> {
    return readLook(await this.#ask([TRACK, 'wait', String(seconds)], (seconds + 15) * 1000));
  }

  async output(): Promise<{ text: string; truncated: boolean }> {
    const { stdout, truncated } = await this.#run([TRACK, 'output'], 15_000, OUTPUT_BYTES);
    return { text: decode(stdout), truncated };
  }

  async settle(stop: OnsetStop): Promise<Settled> {
    const said = /^midstep-settle-result (.*)$/m.exec(await this.#ask([SETTLE, '--stop', stop], 60_000))?.[1];
    if (said === undefined) throw new ProviderError('conflict', 'settle-failed', 'the memory of the step was not made ready');
    const fields = new Map(said.split(' ').map((field) => field.split('=') as [string, string]));
    const number = (key: string) => Number(fields.get(key) ?? 0);
    if (number('disturbed') > 0) {
      throw new ProviderError('conflict', 'settle-disturbed', 'the step went on while its memory was written');
    }
    return {
      mode: stop,
      processes: number('processes'),
      read: Math.round(number('read')),
      written: Math.round(number('written')),
      readMs: number('read_ms'),
      stoppedMs: number('stopped_ms'),
      partial: number('partial') > 0,
    };
  }

  /** Stops the step where it is, for good. What is looked at afterwards does not change any more. */
  async hold(): Promise<void> {
    await this.#ask([SETTLE, '--hold']);
  }

  async scene(): Promise<Scene> {
    const { stdout } = await this.#run([TRACK, 'show'], 40_000, 1024 * 1024);
    const found = parseScene(decode(stdout));
    if (found === null) throw new ProviderError('conflict', 'look-failed', 'the machine could not be looked into');
    return found;
  }

  async #ask(command: readonly string[], timeoutMs = 20_000): Promise<string> {
    return decode((await this.#run(command, timeoutMs, 4096)).stdout);
  }

  async #run(command: readonly string[], timeoutMs: number, maxOutputBytes: number): Promise<ExecResult> {
    const result = await unlessHeld(() => this.#port.exec(this.#machine, command, { timeoutMs, user: 'root', maxOutputBytes }));
    if (result.code !== 0) throw new ProviderError('conflict', 'helper-failed', `${command[0]} ended with ${result.code}`);
    return result;
  }
}

function readLook(answer: string): Look {
  const [first = '', ...rest] = answer.trimEnd().split('\n');
  const at = /^at=(\d{1,10})$/.exec(first)?.[1];
  if (at === undefined) throw new ProviderError('conflict', 'helper-failed', 'the helper gave an answer that is not one');
  return { atMs: Number(at), ended: rest.length === 0 ? null : (parseReplayResult(rest.join('\n')) ?? 'unreadable') };
}

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
