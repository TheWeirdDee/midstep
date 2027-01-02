import { nearestRank } from '../../controller/src/evidence/stats.ts';

/** What one race gave. The times are counted from the moment that both workers waited for, in the machine's own clock. */
export interface Race {
  /** Both updates are there. */
  readonly kept: boolean;
  readonly firstUs: number;
  readonly secondUs: number;
}
/** The same race, left alone in the machine and then in copies of it. */
export interface Compared {
  /** How much later than the first one the second worker starts. */
  readonly offsetUs: number;
  readonly uncaptured: readonly Race[];
  readonly copies: readonly Race[];
}
/** How long a page took to be touched, in microseconds as perl sees them. */
export interface Touched {
  readonly what: string;
  readonly mean: number;
  readonly median: number;
  readonly worst: number;
}
export interface TouchTable {
  readonly original: readonly Touched[];
  readonly copy: readonly Touched[];
}

export interface Summary {
  readonly passed: number;
  readonly of: number;
  /** When each worker was done, in milliseconds after the moment. */
  readonly first: { readonly median: number; readonly worst: number };
  readonly second: { readonly median: number; readonly worst: number };
}
export const VERDICTS = ['alike', 'copies_fail_more', 'copies_pass_more', 'copies_slower'] as const;
export interface ColdAnswer {
  readonly verdict: (typeof VERDICTS)[number];
  readonly headline: string;
  readonly notes: readonly string[];
}

/** A difference that chance brings about as often as this is not called one. It is shared out among the races. */
const BY_CHANCE = 0.05;
/** So many times longer is more than one machine differs from itself. */
const SLOWER = 3;

/**
 * Fisher's exact test, for both directions: how often chance alone gives a table at least as unlikely as this one, when
 * both sides have the same chance to pass.
 */
export function fisher(passedA: number, ofA: number, passedB: number, ofB: number): number {
  const logs = [0];
  for (let i = 1; i <= ofA + ofB; i += 1) logs.push(logs[i - 1]! + Math.log(i));
  const choose = (n: number, k: number) => logs[n]! - logs[k]! - logs[n - k]!;
  const passed = passedA + passedB;
  const chance = (inA: number) => Math.exp(choose(ofA, inA) + choose(ofB, passed - inA) - choose(ofA + ofB, passed));
  const seen = chance(passedA);
  let sum = 0;
  for (let inA = Math.max(0, passed - ofB); inA <= Math.min(ofA, passed); inA += 1) {
    // Two tables that are equally unlikely may differ in the last digit.
    if (chance(inA) <= seen * (1 + 1e-7)) sum += chance(inA);
  }
  return Math.min(1, sum);
}

const spread = (us: readonly number[]) => {
  const sorted = [...us].sort((a, b) => a - b);
  return { median: (nearestRank(sorted, 50) ?? 0) / 1000, worst: (sorted.at(-1) ?? 0) / 1000 };
};
export const summary = (races: readonly Race[]): Summary => ({
  passed: races.filter(({ kept }) => kept).length,
  of: races.length,
  first: spread(races.map(({ firstUs }) => firstUs)),
  second: spread(races.map(({ secondUs }) => secondUs)),
});

/** How long a worker took from its own start, in the middle of all of them. */
const worked = (all: readonly Compared[], of: 'uncaptured' | 'copies'): number =>
  spread(all.flatMap((c) => c[of].flatMap(({ firstUs, secondUs }) => [firstUs, secondUs - c.offsetUs]))).median;

const ms = (value: number): string => `${value.toFixed(value < 10 ? 1 : 0)} ms`;
export const chanceOf = (p: number): string => (p < 0.001 ? '<0.001' : p.toFixed(3));

/** What may be said. Both races are one question each, so each has to be twice as clear. */
export function judge(all: readonly Compared[], touched: TouchTable | null): ColdAnswer {
  const notes: string[] = [];
  const clear = all.flatMap((compared) => {
    const [a, b] = [summary(compared.uncaptured), summary(compared.copies)];
    const p = fisher(a.passed, a.of, b.passed, b.of);
    return p * all.length < BY_CHANCE ? [{ fewer: b.passed / b.of < a.passed / a.of }] : [];
  });
  const [alone, copied] = [worked(all, 'uncaptured'), worked(all, 'copies')];
  const slower = alone > 0 && copied / alone >= SLOWER;
  if (slower) notes.push(`A worker took ${ms(copied)} in a copy, and ${ms(alone)} where nothing was captured (median).`);
  const cold = touched !== null && (slowerTouch(touched, 'first read') || slowerTouch(touched, 'first write, already read'));
  if (cold) notes.push('The first touch of a page took much longer in a copy than in the machine that it was taken of.');

  const wide = all.reduce((a, b) => (a.offsetUs > b.offsetUs ? a : b));
  const { passed, of } = summary(wide.uncaptured);
  if (passed / of < 0.8) {
    notes.push(
      `Without any capture only ${passed} of ${of} passed with the wide gap, which should nearly always pass. This machine is disturbed by something else, so these numbers say little.`,
    );
  }
  if (clear.some(({ fewer }) => fewer)) {
    const why = cold ? 'its memory' : 'something about the copy';
    return {
      verdict: 'copies_fail_more',
      headline: `Copies fail more often than the original. A race in a copy on this cluster is decided by ${why}, and not by the program.`,
      notes,
    };
  }
  if (clear.length > 0) return { verdict: 'copies_pass_more', headline: 'Copies pass more often than the original.', notes };
  if (slower) {
    return {
      verdict: 'copies_slower',
      headline: 'The races came out alike, but the programs were much slower in a copy. Another race can still come out differently.',
      notes,
    };
  }
  notes.push('Only a difference that is large enough to show in this many copies is ruled out.');
  return { verdict: 'alike', headline: 'Copies behave like the original.', notes };
}

function slowerTouch({ original, copy }: TouchTable, what: string): boolean {
  const mean = (rows: readonly Touched[]) => rows.find((row) => row.what === what)?.mean;
  const [a, b] = [mean(original), mean(copy)];
  return a !== undefined && b !== undefined && b / a >= SLOWER;
}

/** Everything as text. */
export function table(all: readonly Compared[], touched: TouchTable | null, { headline, notes }: ColdAnswer): string[] {
  const lines = [
    `${'gap'.padEnd(10)}${''.padEnd(14)}${'passed'.padEnd(12)}${'first worker done'.padEnd(26)}second worker done`,
    `${''.padEnd(36)}${'median / worst'.padEnd(26)}median / worst`,
  ];
  for (const { offsetUs, uncaptured, copies } of all) {
    const [a, b] = [summary(uncaptured), summary(copies)];
    for (const [who, s] of [['not captured', a] as const, ['copies', b] as const]) {
      const pair = ({ median, worst }: Summary['first']) => `${ms(median)} / ${ms(worst)}`;
      lines.push(
        `${(who === 'copies' ? '' : `${offsetUs} us`).padEnd(10)}${who.padEnd(14)}${`${s.passed} of ${s.of}`.padEnd(12)}${pair(s.first).padEnd(26)}${pair(s.second)}`,
      );
    }
    lines.push(`${''.padEnd(10)}Fisher's exact p (two-sided) ${chanceOf(fisher(a.passed, a.of, b.passed, b.of))}`);
  }
  if (touched !== null) {
    const cell = (row: Touched | undefined) =>
      (row === undefined ? '-' : `${row.mean.toFixed(1)} / ${row.median.toFixed(1)} / ${row.worst.toFixed(0)}`).padEnd(26);
    lines.push('', `${'one page, mean / median / worst in us'.padEnd(40)}${'not captured'.padEnd(26)}a copy`);
    for (const row of touched.copy) {
      lines.push(`  ${row.what.padEnd(38)}${cell(touched.original.find(({ what }) => what === row.what))}${cell(row)}`);
    }
    lines.push('  Each number has the time in it that perl takes to measure. Compare them, and do not take one for the cost of a page.');
  }
  lines.push('', headline, ...notes.map((note) => `  ${note}`));
  return lines;
}
