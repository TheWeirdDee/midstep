import { execFileSync } from 'node:child_process';
import { program } from './program.ts';

const git = (...args: string[]): string | null => {
  try {
    return execFileSync(program('git'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/** Which code this is, marked if it was changed since. The results are not code, and a run before this one wrote them. */
export function commitHere(): string | null {
  const commit = git('rev-parse', 'HEAD');
  return commit === null || (git('--no-optional-locks', 'status', '--porcelain', '--', '.', ':!results') ?? '') === ''
    ? commit
    : `${commit}-dirty`;
}
