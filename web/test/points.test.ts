import type { PointView } from '@midstep/contract';
import { expect, test } from 'vitest';
import { closed, isStale, nextEnd, standing, usable } from '../src/points.ts';

const at = Date.parse('2026-12-29T18:00:00Z');
const point = (more: Partial<PointView> = {}): PointView => ({
  id: 'pt_1',
  role: 'failure',
  state: 'ready',
  requestedAt: '2026-12-29T17:00:00Z',
  readyAt: '2026-12-29T17:00:01Z',
  acceptMs: 5,
  readyMs: 60,
  expiresAt: '2026-12-29T18:00:00Z',
  reason: null,
  usable: true,
  unusableReason: null,
  ...more,
});

test('a point that the server called usable stops being so at the moment its time ends', () => {
  for (const [now, open] of [
    [at - 1, true],
    [at, false],
    [at + 1, false],
  ] as const) {
    expect(usable(point(), now)).toBe(open);
    expect(closed(point(), now, 'none')).toBe(open ? null : 'The retention period ended.');
    expect(standing(point(), now)).toBe(open ? 'ready' : 'expired');
  }
  // While its job still runs, nothing says when it ends.
  expect(usable(point({ expiresAt: null }), at + 1e12)).toBe(true);
});

test('the reason of the server goes before the one of the clock, and a missing point has its own', () => {
  const made = point({ state: 'deleted', reason: 'made_room', usable: false, unusableReason: 'It was removed to make room.' });
  expect(closed(made, at + 1, '')).toBe('It was removed to make room.');
  expect(closed(undefined, at, 'There is no point.')).toBe('There is no point.');
  expect(usable(undefined, at)).toBe(false);
});

test('expired, removed, failed and never captured are four different things', () => {
  const gone = { usable: false, unusableReason: 'x' };
  expect(
    [
      point({ ...gone, state: 'deleted', reason: 'expired' }),
      point({ ...gone, state: 'deleting', reason: 'made_room' }),
      point({ ...gone, state: 'failed', reason: 'provider_point_failed' }),
      point({ ...gone, state: 'capturing' }),
      undefined,
    ].map((p) => standing(p, at - 1)),
  ).toEqual(['expired', 'removed', 'failed', 'capturing', 'none']);
});

test('a page wakes up for the next end that is still ahead, and for nothing else', () => {
  const [early, late] = ['2026-12-29T18:00:00Z', '2026-12-29T19:00:00Z'];
  expect(nextEnd([late, null, early, undefined], at - 1)).toBe(at);
  expect(nextEnd([late, early], at)).toBe(Date.parse(late));
  expect(nextEnd([early, null], at)).toBeNull();
  expect([404, 409, 410].every(isStale)).toBe(true);
  expect([0, 400, 401, 403, 422, 429, 500, 503].some(isStale)).toBe(false);
});
