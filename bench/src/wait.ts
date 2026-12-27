import { expect } from './checks.ts';

/**
 * How often to look, how long to watch for something that must not happen, and how often the controller makes a round.
 * These fit a real cluster. The tests' pretend one answers at once, so they set them lower.
 */
export const pace = { lookMs: 100, settleMs: 3000, roundMs: 200 };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Maybe<T> = T | null | undefined | false;

/** Looks again and again until there is something to see. Not seeing it in time is a failed check. */
export async function until<T>(what: string, ms: number, look: () => Maybe<T> | Promise<Maybe<T>>): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const found = await look();
    if (found !== null && found !== undefined && found !== false) return found;
    expect(performance.now() < end, `${what} did not happen in ${Math.round(ms / 1000)} s`);
    await sleep(pace.lookMs);
  }
}
