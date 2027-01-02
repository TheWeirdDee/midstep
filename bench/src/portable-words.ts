import type { Facts } from './guest.ts';

export interface State {
  readonly facts: Facts;
  /** Made by the kernel when it starts. Another one would mean that the machine was booted and not carried on. */
  readonly boot: string;
}

/** One round on one worker. Either something went wrong on the cluster, or everything else is there. */
export interface CopySeen {
  readonly asked: string;
  readonly round: number;
  readonly on?: string;
  readonly problem?: string;
  readonly state?: {
    readonly sameMemory: boolean;
    readonly sameProcess: boolean;
    readonly stillRuns: boolean;
    readonly sameBoot: boolean;
    readonly samePostgres: boolean;
    readonly sameRows: boolean;
  };
  /** From asking for the copy, with its network and disks still to be made. */
  readonly ms?: {
    readonly running: number;
    readonly firstCommand: number;
    /** Until the process in memory and the database had both answered. */
    readonly answered: number;
  };
  readonly replay?: {
    readonly on: string;
    readonly exitCode: number;
    readonly sameExit: boolean;
    readonly sameOutput: boolean;
    readonly runningMs: number;
    readonly firstCommandMs: number;
    readonly stepMs: number;
  };
}

export interface Lost {
  readonly worker: string;
  /** From taking it away until the cluster said that it is gone. */
  readonly seenMs: number;
  readonly copy: CopySeen;
}

export interface Route {
  readonly from: string;
  readonly to: string;
  /** From asking for a point until the whole of it was kept. */
  readonly capture: { readonly beforeReadyMs: number | null; readonly afterReadyMs: number | null };
  readonly original: { readonly exitCode: number; readonly outputSha256: string };
  readonly copies: readonly CopySeen[];
  readonly apart: {
    readonly tried: number;
    readonly reached: readonly string[];
    readonly writesSeenInCopy: number;
    readonly writesSeenInOriginal: number;
  };
  readonly lost: Lost | null;
}

const STATE_WORDS = {
  sameMemory: 'another value in memory',
  sameProcess: 'another process',
  stillRuns: 'a process that does not go on',
  sameBoot: 'a kernel that was started again',
  samePostgres: 'a Postgres that was started again',
  sameRows: 'other rows',
} as const;

/** What was wrong with a copy. Nothing, if it was like the original and the step ended in it as it did there. */
export function wrong(copy: CopySeen): string[] {
  if (copy.problem !== undefined) return [`it could not be used (${copy.problem})`];
  const { state, replay } = copy;
  if (state === undefined || replay === undefined) return ['it was not looked at'];
  return [
    ...(copy.on === copy.asked && replay.on === copy.asked ? [] : ['it was on the wrong worker']),
    ...(Object.keys(STATE_WORDS) as (keyof typeof STATE_WORDS)[]).flatMap((key) => (state[key] ? [] : [`it had ${STATE_WORDS[key]}`])),
    ...(replay.sameExit ? [] : [`the step ended with ${replay.exitCode}`]),
    ...(replay.sameOutput ? [] : ['the step printed something else']),
  ];
}

const median = (values: readonly number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
};

export interface Side {
  readonly worker: string;
  readonly of: number;
  readonly good: number;
  /** The first copy that ever ran on that worker, when nothing of the point was there yet. */
  readonly first: NonNullable<CopySeen['ms']> | null;
  readonly median: NonNullable<CopySeen['ms']> | null;
}

export function side(route: Route, worker: string): Side {
  const copies = route.copies.filter((copy) => copy.asked === worker);
  const timed = copies.flatMap((copy) => copy.ms ?? []);
  return {
    worker,
    of: copies.length,
    good: copies.filter((copy) => wrong(copy).length === 0).length,
    first: copies[0]?.ms ?? null,
    median:
      timed.length === 0
        ? null
        : {
            running: median(timed.map((ms) => ms.running)),
            firstCommand: median(timed.map((ms) => ms.firstCommand)),
            answered: median(timed.map((ms) => ms.answered)),
          },
  };
}

export interface Answer {
  readonly holds: boolean;
  readonly headline: string;
  readonly problems: readonly string[];
}

export function judge(routes: readonly Route[]): Answer {
  const problems = routes.flatMap((route) => {
    const there = `${route.from} to ${route.to}`;
    const { apart } = route;
    return [
      ...route.copies.flatMap((copy) => wrong(copy).map((what) => `${there}, copy ${copy.round} on ${copy.asked}: ${what}`)),
      ...(apart.reached.length === 0 ? [] : [`${there}: a copy reached ${apart.reached.join(', ')}`]),
      ...(apart.writesSeenInCopy > 0 ? [] : [`${there}: a copy did not see its own writes`]),
      ...(apart.writesSeenInOriginal === 0 ? [] : [`${there}: the original saw the writes of a copy`]),
      ...(route.lost === null ? [] : wrong(route.lost.copy).map((what) => `${there}, without ${route.lost!.worker}: ${what}`)),
    ];
  });
  const moved = routes.map((route) => side(route, route.to));
  const [good, of] = [moved.reduce((n, s) => n + s.good, 0), moved.reduce((n, s) => n + s.of, 0)];
  const holds = problems.length === 0 && of > 0;
  return {
    holds,
    headline: holds
      ? `A machine that failed on one worker was opened on another one ${good} of ${of} times, and its step failed there in the same way.`
      : `It did not hold: ${good} of ${of} copies on another worker were like the original.`,
    problems,
  };
}

const seconds = (ms: number | null | undefined): string => (ms === null || ms === undefined ? '-' : `${(ms / 1000).toFixed(2)} s`);

export function table(routes: readonly Route[], answer: Answer): string[] {
  const row = (...cells: string[]) =>
    `  ${cells[0]!.padEnd(34)}${cells[1]!.padEnd(10)}${cells
      .slice(2)
      .map((cell) => cell.padEnd(16))
      .join('')}`.trimEnd();
  const lines: string[] = [];
  for (const route of routes) {
    const { capture, apart, lost } = route;
    lines.push(
      `${route.from} to ${route.to}`,
      `  The points were ready after ${seconds(capture.beforeReadyMs)} and ${seconds(capture.afterReadyMs)}.`,
      row('copies', 'alike', 'running', 'first command', 'state answered'),
    );
    for (const worker of [route.to, route.from]) {
      const { of, good, first, median: middle } = side(route, worker);
      const what = worker === route.to ? 'on the other worker' : 'on the same worker';
      lines.push(
        row(`${what}, median`, `${good}/${of}`, seconds(middle?.running), seconds(middle?.firstCommand), seconds(middle?.answered)),
      );
      lines.push(row('  the first of them', '', seconds(first?.running), seconds(first?.firstCommand), seconds(first?.answered)));
    }
    lines.push(
      `  Of ${apart.tried} ways out, a copy on ${route.to} reached ${apart.reached.length === 0 ? 'none' : apart.reached.join(', ')}. It wrote ${apart.writesSeenInCopy} rows, and the original has ${apart.writesSeenInOriginal} of them.`,
    );
    if (lost !== null) {
      const problems = wrong(lost.copy);
      lines.push(
        problems.length === 0
          ? `  Then ${lost.worker} was taken away after one more failure, before anything was copied. That machine opened on ${route.to} all the same, and its step failed there in the same way.`
          : `  Then ${lost.worker} was taken away. Of a copy on ${route.to}: ${problems.join('; ')}.`,
      );
    }
    lines.push('');
  }
  return [...lines, answer.headline, ...answer.problems.map((problem) => `  - ${problem}`)];
}
