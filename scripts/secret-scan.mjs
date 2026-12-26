// Looks for credentials and private files in everything Git would publish. Prints where, never what.
// `--history` also reads every commit that is already there.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { program } from './program.ts';

const GIT = program('git');
const git = (...args) => execFileSync(GIT, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const CONTENT = [
  ['private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*\n[A-Za-z0-9+/=\s]{40}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ['boxd key', /\bbxd_[A-Za-z0-9_-]{16,}/],
  ['virtax key', /\bvxk?_[A-Za-z0-9_-]{24,}/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Anthropic or OpenAI key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}/],
  ['e-mail address', /\b[A-Za-z0-9._%+-]+@(?:gmail|outlook|hotmail|yahoo|icloud|proton)\.[a-z]{2,}\b/i],
  ['home directory', /[A-Za-z]:[\\/]+Users[\\/]+(?!you\b|name\b)[A-Za-z0-9._-]+[\\/]|\/c\/Users\/(?!you\b)[A-Za-z0-9._-]+\//],
];
const PATHS = [
  ['a private document', /(^|\/)(PRD|Midstep_Pre_)[^/]*\.md$/i],
  ['internal notes', /^internal\//],
  ['an environment file', /(^|\/)\.env(\.(?!example$)[^/]*)?$/],
  ['a key or a database', /\.(pem|key|p12|pfx|db|db-wal|db-shm|sqlite3?)$/i],
  ['cluster state', /(^|\/)\.virtax(-state)?\//],
];
// Written so that a scanner has something to find.
const ALLOWED = new Set(['controller/test/units.test.ts']);

const found = [];
const check = (where, path, text) => {
  for (const [what, pattern] of PATHS) if (pattern.test(path)) found.push(`${where}: ${what}`);
  if (text.includes('\0') || path === 'package-lock.json' || ALLOWED.has(path)) return;
  text.split('\n').forEach((line, index) => {
    for (const [what, pattern] of CONTENT) if (pattern.test(line)) found.push(`${where}:${index + 1}: ${what}`);
  });
  if (CONTENT[0][1].test(text)) found.push(`${where}: private key`);
};

// Tracked files and new ones that are not ignored: exactly what `git add -A` would take.
const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
for (const path of new Set(paths)) {
  try {
    check(path, path, readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
let commits = 0;
if (process.argv.includes('--history')) {
  for (const commit of git('rev-list', '--all').split('\n').filter(Boolean)) {
    commits += 1;
    for (const path of git('diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', '--diff-filter=AM', commit)
      .split('\0')
      .filter(Boolean)) {
      check(`${commit.slice(0, 8)} ${path}`, path, git('show', `${commit}:${path}`));
    }
    if (/co-authored-by/i.test(git('log', '-1', '--format=%B', commit))) found.push(`${commit.slice(0, 8)}: a co-author trailer`);
  }
}
if (found.length > 0) {
  console.error([...new Set(found)].join('\n'));
  process.exit(1);
}
console.log(`secret scan: ${paths.length} files${commits > 0 ? ` and ${commits} commits` : ''}, nothing found`);
