import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test } from 'vitest';
import { loadConfig, VARIABLES } from '../controller/src/config.ts';
import { CAPABILITIES } from '../controller/src/domain/capabilities.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const pages = ['README.md', ...readdirSync(join(root, 'docs')).map((name) => `docs/${name}`)];
const outsideCode = (text: string) => text.replace(/^```[\s\S]*?^```$/gm, '').replace(/`[^`\n]*`/g, '');
const anchor = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

test('.env.example names every variable, and changes nothing until it is filled in', () => {
  const text = read('.env.example');
  const optional = [...text.matchAll(/^# ([A-Z_]+)=(.*)$/gm)].map((m) => [m[1] ?? '', m[2] ?? ''] as const);
  const given = Object.entries(parseEnv(text) as Record<string, string>);
  const names = [...given, ...optional].map(([name]) => name);
  // The last two are read by the driver only.
  expect(names.sort()).toEqual([...VARIABLES, 'MIDSTEP_DRIVER_IMAGE', 'MIDSTEP_HOST_VIRTUALIZATION'].sort());
  expect(loadConfig(Object.fromEntries([...given, ...optional]))).toEqual(loadConfig({}));
});

test('the evidence page claims exactly what the code claims', () => {
  const level = {
    documented: 'Documented',
    compile_verified: 'Compiles',
    contract_tested: 'Tested against a stand-in',
    not_tested: 'Not tried',
  } as const;
  const rows = [...read('docs/capabilities.md').matchAll(/^\| ([^|]+)\| ([^|]+)\|[^|]+\|[^|]+\|$/gm)].slice(2);
  expect(Object.fromEntries(rows.map((m) => [m[1]?.trim(), m[2]?.trim()]))).toEqual(
    Object.fromEntries(Object.values(CAPABILITIES).map((c) => [c.title, level[c.baseline]])),
  );
});

test.each(pages)('every link in %s leads somewhere', (page) => {
  const broken: string[] = [];
  for (const [, href = ''] of outsideCode(read(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https:\/\//.test(href)) continue;
    const [path = '', hash] = href.split('#');
    const target = path === '' ? page : join(dirname(page), path);
    if (!existsSync(join(root, target))) broken.push(href);
    else if (hash !== undefined && ![...read(target).matchAll(/^#+ (.+)$/gm)].some((m) => anchor(m[1] ?? '') === hash)) broken.push(href);
  }
  expect(broken).toEqual([]);
});

test('every command in the documents exists', () => {
  const targets = new Set([...read('Makefile').matchAll(/^([a-z-]+):.*##/gm)].map((m) => m[1]));
  const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  const missing: string[] = [];
  for (const page of pages) {
    const text = read(page);
    for (const [, name = ''] of text.matchAll(/(?:`|^)make ([a-z-]+)/gm)) if (!targets.has(name)) missing.push(`${page}: make ${name}`);
    for (const [, name = ''] of text.matchAll(/npm run ([a-z:-]+)/g))
      if (scripts[name] === undefined) missing.push(`${page}: npm run ${name}`);
  }
  expect(missing).toEqual([]);
  // What a target runs has to exist too.
  for (const [, name = ''] of read('Makefile').matchAll(/npm run --silent ([a-z-]+)/g)) expect(scripts).toHaveProperty([name]);
});
