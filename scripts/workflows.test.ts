import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const root = join(import.meta.dirname, '..');
const folder = join(root, '.github', 'workflows');
/** The programs of this repository that a workflow starts, with their arguments. */
const started = (file: string) =>
  [...readFileSync(join(folder, file), 'utf8').matchAll(/\bnode (\S+\.(?:ts|mjs))(.*)$/gm)].map((m) => `${m[1]}${m[2]}`.trim());

test('every program that a workflow starts is there', () => {
  const programs = readdirSync(folder).flatMap(started);
  expect(programs.length).toBeGreaterThan(0);
  for (const program of programs) expect([program, existsSync(join(root, program.split(' ')[0]!))]).toEqual([program, true]);
});

test('an image is published only after the tests that every push runs, started in the same way', () => {
  // The publishing workflow is started by hand, so nothing else would notice that one of its commands is wrong.
  expect(started('publish.yml')).toEqual(started('images.yml').filter((command) => !command.endsWith(' driver')));
});
