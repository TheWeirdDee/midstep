import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { program } from './program.ts';

let dir: string;
const add = (folder: string, file: string) => {
  mkdirSync(join(dir, folder), { recursive: true });
  const path = join(dir, folder, file);
  writeFileSync(path, '');
  chmodSync(path, 0o755);
  return path;
};
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'midstep-path-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a program is found by its full path, in the order of PATH', () => {
  const first = add('one', 'git');
  add('two', 'git');
  mkdirSync(join(dir, 'zero', 'git'), { recursive: true });
  expect(program('git', ['zero', 'one', 'two'].map((folder) => join(dir, folder)).join(delimiter), false)).toBe(first);
  const exe = add('one', 'git.exe');
  expect(program('git', join(dir, 'one'), true)).toBe(exe);
});

test('one in the current folder, or in a folder that PATH names only in part, is never taken', () => {
  add('here', 'git');
  for (const path of ['', '.', relative(process.cwd(), join(dir, 'here')), delimiter]) {
    expect(() => program('git', path, false)).toThrow('git is not installed');
  }
});
