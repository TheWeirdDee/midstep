import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test } from 'vitest';
import { evidenceReport } from '@midstep/contract';
import { SHOWN_BY } from '../bench/src/checks.ts';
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

test('the evidence page claims exactly what the code and the recorded runs show', () => {
  const level = {
    documented: 'Documented',
    compile_verified: 'Compiles',
    contract_tested: 'Tested against a stand-in',
    not_tested: 'Not tried',
  } as const;
  const page = read('docs/capabilities.md');
  const reports = ['results/summary.json', 'results/broker/summary.json'].map((path) => evidenceReport.parse(JSON.parse(read(path))));
  const passed = (id: string) => reports.every((r) => r.checks.some((c) => c.id === id && c.result === 'pass'));
  const shown = (key: string) => {
    const checks: readonly string[] | undefined = (SHOWN_BY as Record<string, readonly string[]>)[key];
    return checks?.every(passed) === true ? 'Yes' : 'No';
  };
  const rows = [...page.matchAll(/^\| ([^|]+)\| ([^|]+)\| ([^|]+)\|[^|]+\|[^|]+\|$/gm)].slice(2);
  expect(rows.map((m) => m.slice(1, 4).map((cell) => cell.trim()))).toEqual(
    Object.entries(CAPABILITIES).map(([key, c]) => [c.title, level[c.baseline], shown(key)]),
  );
  for (const { host } of reports) expect(page).toContain(`\`${host?.virtaxBuild}\``);
});

test('the timings in the README are the recorded ones', () => {
  const [stock, broker] = ['results/summary.json', 'results/broker/summary.json'].map((path) =>
    evidenceReport.parse(JSON.parse(read(path))),
  );
  const stat = (report: typeof stock, title: string) => report?.stats.find((s) => s.title === title);
  const page = read('README.md');
  const rows = [...page.matchAll(/^\| ([^|]+?) +\| (\d+) +\| (\d+) +\|$/gm)];
  expect(rows.length).toBeGreaterThan(3);
  for (const [, title = '', a, b] of rows) {
    expect([title, Number(a), Number(b)]).toEqual([title, stat(stock, title)?.median, stat(broker, title)?.median]);
  }
  const [a, b] = [stat(stock, 'Capture ready'), stat(broker, 'Capture ready')];
  expect([a?.n, a?.failures, b?.failures]).toEqual([b?.n, 0, 0]);
  expect(page).toContain(`the p95 of ${a?.n} was ${a?.p95} ms and ${b?.p95} ms`);
  for (const report of [stock, broker]) expect(report?.checks.map((c) => c.result)).toEqual(Array(17).fill('pass'));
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
