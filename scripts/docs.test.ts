import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { expect, test } from 'vitest';
import { workflowFile } from '@midstep/contract/workflow';
import { comparison, evidenceReport, SCENES, walkthrough, type EvidenceReport } from '@midstep/contract';
import { SHOWN_BY, SHOWN_BY_GITHUB } from '../bench/src/checks.ts';
import { loadConfig, VARIABLES } from '../controller/src/config.ts';
import { CAPABILITIES } from '../controller/src/domain/capabilities.ts';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const pages = ['README.md', ...readdirSync(join(root, 'docs')).flatMap((name) => (name.endsWith('.md') ? [`docs/${name}`] : []))];
const REPORTS = ['results/summary.json', 'results/broker/summary.json', 'results/github/summary.json'];
const report = (path: string): EvidenceReport => evidenceReport.parse(JSON.parse(read(path)));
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
  const [stock, broker, real] = REPORTS.map(report) as [EvidenceReport, EvidenceReport, EvidenceReport];
  const passed = (key: string, by: Record<string, readonly string[]>, reports: EvidenceReport[]) =>
    by[key]?.every((id) => reports.every((r) => r.checks.some((c) => c.id === id && c.result === 'pass'))) === true;
  const shown = (key: string) => (passed(key, SHOWN_BY, [stock, broker]) || passed(key, SHOWN_BY_GITHUB, [real]) ? 'Yes' : 'No');
  const rows = [...page.matchAll(/^\| ([^|]+)\| ([^|]+)\| ([^|]+)\|[^|]+\|[^|]+\|$/gm)].slice(2);
  expect(rows.map((m) => m.slice(1, 4).map((cell) => cell.trim()))).toEqual(
    Object.entries(CAPABILITIES).map(([key, c]) => [c.title, level[c.baseline], shown(key)]),
  );
  for (const { host } of [stock, broker, real]) expect(page).toContain(`\`${host?.virtaxBuild}\``);
});

test('the timings in the README are the recorded ones', () => {
  const [stock, broker, real] = REPORTS.map(report) as [EvidenceReport, EvidenceReport, EvidenceReport];
  const stat = ({ stats }: EvidenceReport, title: string) => stats.find((s) => s.title === title);
  const page = read('README.md');
  const rows = [...page.matchAll(/^\| ([^|]+?) +\| (\d+) +\| (\d+) +\| (\d+|–) +\|$/gm)];
  expect(rows.length).toBeGreaterThan(3);
  for (const [, title = '', ...cells] of rows) {
    expect([title, ...cells]).toEqual([title, ...[stock, broker, real].map((r) => String(stat(r, title)?.median ?? '–'))]);
  }
  const [a, b] = [stat(stock, 'Capture ready'), stat(broker, 'Capture ready')];
  expect([a?.n, a?.failures, b?.failures]).toEqual([b?.n, 0, 0]);
  expect(page).toContain(`the p95 of ${a?.n} was ${a?.p95} ms and ${b?.p95} ms`);
  for (const { checks } of [stock, broker, real]) expect(checks.filter((c) => c.result !== 'pass')).toEqual([]);
  // What the page says in words about the runs.
  expect(page).toContain(`${stock.checks.length} of ${stock.checks.length} checks, with a stock`);
  expect(page).toContain(`${broker.checks.length} of ${broker.checks.length} checks, with our runner image`);
  expect(page).toContain(`[this job](${real.job?.url}): ${real.checks.length} of ${real.checks.length} checks`);
  expect(page).toContain(`of ${/of (\d+) packets/.exec(real.checks.find((c) => c.id === 'copy.packets')?.detail ?? '')?.[1]} packets`);
  expect(page).toContain(`The real job has only ${stat(real, 'Capture ready')?.n} captures`);
});

test('the cost of capture in the README is the recorded one', () => {
  const recorded = comparison.parse(JSON.parse(read('results/workflow/summary.json')));
  const of = (metric: string) => recorded.stats.find((s) => s.metric === metric)!;
  const page = read('README.md');
  const text = page.slice(page.indexOf('### What capture costs'), page.indexOf('## Reproduce it'));
  const rows = [...text.matchAll(/^\| ([^|]+?) +\| ([\d,]+) +\| ([\d,]+) +\| (−?[\d,]+) +\|$/gm)].map((m) => m.slice(1));
  const said = (value: number | null) =>
    String(value)
      .replace('-', '−')
      .replace(/\B(?=(\d{3})+$)/g, ',');
  expect(rows).toEqual(
    ['job', 'setup', 'short', 'medium', 'long'].map((key) => {
      const [on, off, extra] = [of(`compare_${key}_ms:on`), of(`compare_${key}_ms:off`), of(`compare_${key}_extra_ms`)];
      return [on.title.replace(/, captured$/, ''), ...[on, off, extra].map((s) => said(s.median))];
    }),
  );
  const [on, off] = [of('compare_job_ms:on'), of('compare_job_ms:off')];
  expect(text).toContain(`${on.n + on.failures} times with points and ${off.n + off.failures} times without`);
  expect(text).toContain(`${on.failures} and ${off.failures} of them failed`);
  expect(text).toContain(recorded.run.url);
});

test('the walkthrough is of the job that the report is about, and is whole', () => {
  const recorded = walkthrough.parse(JSON.parse(read('results/github/walkthrough.json')));
  expect(recorded.job).toEqual({ url: report(REPORTS[2]!).job?.url, sha: report(REPORTS[2]!).job?.sha });
  expect(Object.keys(recorded.scenes).sort()).toEqual([...SCENES].sort());
});

test.each(pages)('every link in %s leads somewhere', (page) => {
  const broken = [...read(page).matchAll(/<img src="([^"]+)"/g)].flatMap(([, src = '']) =>
    existsSync(join(root, dirname(page), src)) ? [] : [src],
  );
  for (const [, href = ''] of outsideCode(read(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https:\/\//.test(href)) continue;
    const [path = '', hash] = href.split('#');
    const target = path === '' ? page : join(dirname(page), path);
    if (!existsSync(join(root, target))) broken.push(href);
    else if (hash !== undefined && ![...read(target).matchAll(/^#+ (.+)$/gm)].some((m) => anchor(m[1] ?? '') === hash)) broken.push(href);
  }
  expect(broken).toEqual([]);
});

test('every promise in the code map names a test that is there', () => {
  const page = read('docs/architecture.md');
  const table = page.slice(page.indexOf('## What is promised'), page.indexOf('## Tests'));
  const named = [...table.matchAll(/\]\(\.\.\/([^)]+\.test\.ts)\): "([^"]+)"/g)];
  expect(named.length).toBeGreaterThan(12);
  for (const [, file = '', name = ''] of named) expect([file, name, read(file).includes(`'${name}'`)]).toEqual([file, name, true]);
});

test('for each part of virtax the page names a call that is in the code, a check of a live run that passed, and a test', () => {
  const calls = read('controller/src/virtax/sdk.ts') + read('services/host/src/main.ts');
  const passed = REPORTS.flatMap((path) => report(path).checks).filter((check) => check.result === 'pass');
  const sections = read('docs/virtax.md')
    .split(/^## /m)
    .filter((section) => section.includes('**How we know.**') && section.includes('```'));
  expect(sections.length).toBe(7);
  for (const section of sections) {
    const [title] = section.split('\n');
    const made = [...section.matchAll(/(?:client|runtime)\.([a-z]+(?:\.[a-z]+)*)\(/gi)].map((m) => m[1]!);
    expect(made.length, title).toBeGreaterThan(0);
    // `list` is called with the kind as a variable.
    for (const call of made) expect([title, call, calls.includes(`.${call}(`) || call === 'machine.list']).toEqual([title, call, true]);
    const live = [...section.slice(section.indexOf('Live:'), section.indexOf('Tests:')).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(live.length, title).toBeGreaterThan(0);
    for (const name of live) expect([title, name, passed.some((check) => check.title === name)]).toEqual([title, name, true]);
    const tests = [...section.matchAll(/\]\(\.\.\/([^)]+\.test\.ts)\): "([^"]+)"/g)];
    expect(tests.length, title).toBeGreaterThan(0);
    for (const [, file = '', name = ''] of tests) expect([file, name, read(file).includes(`'${name}'`)]).toEqual([file, name, true]);
  }
});

test('every command in the documents exists', () => {
  const targets = new Set([...read('Makefile').matchAll(/^([a-z-]+):.*##/gm)].map((m) => m[1]));
  const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  const missing: string[] = [];
  for (const page of pages) {
    const text = read(page);
    for (const [, name = ''] of text.matchAll(/(?:`|^)make ([a-z-]+)/gm)) if (!targets.has(name)) missing.push(`${page}: make ${name}`);
    for (const [, name = ''] of text.matchAll(/npm run ([a-z0-9:-]+)/g))
      if (scripts[name] === undefined) missing.push(`${page}: npm run ${name}`);
  }
  expect(missing).toEqual([]);
  // What a target runs has to exist too.
  for (const [, name = ''] of read('Makefile').matchAll(/npm run --silent ([a-z-]+)/g)) expect(scripts).toHaveProperty([name]);
});

test('the workflow in the documents is the one that the web app offers', () => {
  expect(read('docs/github-app.md')).toContain(`\`\`\`yaml\n${workflowFile('main')}\`\`\``);
});
