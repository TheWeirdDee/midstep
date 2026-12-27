import type { PatchView } from '@midstep/contract';

export type PatchReason = PatchView['reasons'][number];
export interface PatchCheck {
  readonly files: string[];
  readonly reasons: PatchReason[];
}

const MAX_BYTES = 256 * 1024;
const MAX_FILES = 50;

/**
 * A replay starts from memory and disks captured before the change. Installed packages, a migrated database and
 * running services all predate it. So a patch may only touch source that the step reads afresh, and anything that
 * would have changed what came before the step is refused.
 */
const FORBIDDEN: readonly { code: string; test: RegExp; message: string }[] = [
  { code: 'workflow', test: /^\.github\//, message: 'Workflow and action files run before the step.' },
  {
    code: 'secret_file',
    test: /((^|\/)(\.env($|\.)|id_(rsa|ed25519)|\.npmrc$|\.netrc$))|(\.(pem|key|p12|pfx)$)/i,
    message: 'It may hold a secret.',
  },
  {
    code: 'dependencies',
    test: /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|[^/]*\.gradle(\.kts)?)$/,
    message: 'Dependencies were installed before the point was taken.',
  },
  {
    code: 'environment',
    test: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|Makefile|CMakeLists\.txt)$/,
    message: 'It changes the build or its environment.',
  },
  { code: 'migration', test: /(^|\/)(migrations?|db\/schema)(\/|\.)/i, message: 'The database was migrated before the point was taken.' },
  {
    code: 'generated',
    test: /(^|\/)(dist|build|out|node_modules|vendor|target|\.git)\//,
    message: 'Generated or vendored files are not rebuilt in a replay.',
  },
];

const SECRETS =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}/;

/** Reads a unified diff as `git diff` writes it and says whether it may be replayed. Unknown syntax is refused. */
export function checkPatch(diff: string): PatchCheck {
  const reasons: PatchReason[] = [];
  const files: string[] = [];
  const refuse = (code: string, path: string | null, message: string) => void reasons.push({ code, path, message });

  if (diff.trim() === '')
    return { files, reasons: [{ code: 'empty', path: null, message: 'No file was changed since the commit of the job.' }] };
  if (Buffer.byteLength(diff) > MAX_BYTES) {
    return { files, reasons: [{ code: 'too_large', path: null, message: 'The change is too large to replay. Run the full workflow.' }] };
  }
  if (diff.includes('\0')) refuse('binary', null, 'Binary content cannot be replayed.');
  if (SECRETS.test(diff)) refuse('secret_content', null, 'The change contains something that looks like a credential.');

  const sections = diff.split(/^(?=diff --git )/m);
  if (sections[0]?.startsWith('diff --git ') === false) refuse('malformed', null, 'This is not a git diff.');
  for (const section of sections) {
    if (!section.startsWith('diff --git ')) continue;
    const header = section.split(/^@@ /m)[0] ?? '';
    const first = /^diff --git a\/(\S+) b\/(\S+)$/m.exec(header);
    if (first === null) {
      refuse('unsupported_path', null, 'A path is quoted or contains spaces, which this check does not read.');
      continue;
    }
    const path = first[2]!;
    files.push(path);
    const named = [
      first[1]!,
      path,
      ...[...header.matchAll(/^(?:---|\+\+\+) (?:[ab]\/)?(.+)$/gm)].map((m) => m[1]!).filter((p) => p !== '/dev/null'),
    ];
    if (named.some(unsafePath)) refuse('path', path, 'The path leaves the workspace.');
    if (new Set(named).size > 1) refuse('rename', path, 'Renames and copies are not supported.');
    if (/^(?:new file|old|new|deleted file) mode (120000|160000)$/m.test(header) || /^index \S+ (120000|160000)$/m.test(header)) {
      refuse('link', path, 'Symlinks and submodules are not supported.');
    }
    if (/^(?:old|new) mode /m.test(header)) refuse('mode', path, 'File mode changes are not supported.');
    if (/^(?:rename|copy|similarity|dissimilarity) /m.test(header)) refuse('rename', path, 'Renames and copies are not supported.');
    if (/^(?:GIT binary patch|Binary files )/m.test(section)) refuse('binary', path, 'Binary files cannot be replayed.');
    for (const rule of FORBIDDEN) if (rule.test.test(path)) refuse(rule.code, path, rule.message);
  }
  if (files.length > MAX_FILES) refuse('too_many_files', null, `The change touches more than ${MAX_FILES} files.`);
  const seen = new Set<string>();
  return {
    files,
    reasons: reasons.filter((r) => {
      const key = `${r.code}:${r.path}`;
      return seen.has(key) ? false : (seen.add(key), true);
    }),
  };
}

function unsafePath(path: string): boolean {
  return (
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('"') ||
    path.split('/').some((part) => part === '..' || part === '.' || part === '')
  );
}
