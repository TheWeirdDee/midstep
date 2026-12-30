import type { Stat } from '@midstep/contract';
import { together } from '@midstep/contract/outcome';
import recording from 'virtual:recording';
import { duration } from './format.ts';

/**
 * The one job that the start page tells its story with. Every number and every line of output there comes from here, and
 * so from the files in results/. It is part of the page, which is therefore whole before anything has been asked for.
 */
export { recording };

/** The steps of the demo workflow by their number among the covered ones. The published record leaves out names. */
export const NAMES = { 1: 'Start Postgres and the keeper', 2: 'Check the orders' } as const;

export const step = (ordinal: 1 | 2) => recording.steps.find((s) => s.coverage === 'observed' && s.ordinal === ordinal)!;
export const point = (role: 'pre' | 'failure') => step(2).points.find((p) => p.role === role)!;
export const stat = (metric: string): Stat => recording.stats.find((s) => s.metric === metric)!;
export const median = (metric: string): string => duration(stat(metric).median);
export const check = (id: string) => recording.checks.find((c) => c.id === id)!;
export const passed = recording.checks.filter((c) => c.result === 'pass').length;
export const replays = (patched: boolean) => together(recording.replays.filter((r) => r.patched === patched).map((r) => r.counts));
export const compared = (metric: string): number => recording.comparison.stats.find((s) => s.metric === metric)!.median!;

const lines = (scene: keyof typeof recording.scenes): readonly string[] => (recording.scenes[scene] ?? '').trim().split('\n');
/** `name=value` as the demo prints it, from the log on GitHub or from inside a copy. */
export const value = (scene: keyof typeof recording.scenes, name: string): string =>
  lines(scene)
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1) ?? '';

export interface Order {
  readonly id: string;
  readonly kind: string;
  readonly cents: string;
}
/** The rows that the Postgres server in the copy still had. */
export const orders: readonly Order[] = lines('copy.postgres').flatMap((line) => {
  const [, id, kind, cents] = /^order=(\d+)\|(\w+)\|(-?\d+)$/.exec(line) ?? [];
  return id === undefined || kind === undefined || cents === undefined ? [] : [{ id, kind, cents }];
});
export const bad = orders.find((order) => order.kind === 'refund')!;
/** How many packets the copies sent, as seen from the server. */
export const packets = /of (\d+) packets/.exec(check('copy.packets').detail)?.[1] ?? '';
