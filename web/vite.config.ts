import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { comparison, evidenceReport, onsetVerdict, publicRun, walkthrough, type OnsetVerdict } from '@midstep/contract';
import react from '@vitejs/plugin-react';
import { Marked } from 'marked';
import { defineConfig, type Plugin } from 'vite';
import { wrong, type Route, type Side } from '../bench/src/portable-words.ts';

const controller = process.env['MIDSTEP_DEV_CONTROLLER'] ?? 'http://127.0.0.1:8787';
const REPOSITORY = 'https://github.com/TheWeirdDee/midstep/blob/main/';

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/<[^<>]*>|[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The /docs pages are the files in docs/, turned into HTML when the app is built, so there is one text to keep right. */
function docs(): Plugin {
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        return `<h${depth} id="${slug(text)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      link({ href, tokens }) {
        const page = /^([\w-]+)\.md(#[\w-]+)?$/.exec(href);
        const target = page !== null ? `/docs/${page[1]}${page[2] ?? ''}` : href.startsWith('../') ? REPOSITORY + href.slice(3) : href;
        return `<a href="${target}">${this.parser.parseInline(tokens)}</a>`;
      },
      // A line may be wider than a phone. The box scrolls, and the keyboard can reach it.
      code({ text, lang }) {
        return `<pre tabindex="0" role="region" aria-label="${lang === 'sh' ? 'Commands' : lang === undefined || lang === '' ? 'Diagram' : 'Example'}"><code>${escape(text)}</code></pre>\n`;
      },
      // A path breaks after a slash and not in the middle of a name.
      codespan({ text }) {
        return `<code>${escape(text).replace(/\//g, '/<wbr>')}</code>`;
      },
      table(token) {
        const cell = (tag: 'th' | 'td', tokens: (typeof token.header)[number]['tokens']) =>
          `<${tag}${tag === 'th' ? ' scope="col"' : ''}>${this.parser.parseInline(tokens)}</${tag}>`;
        const head = token.header.map((h) => cell('th', h.tokens)).join('');
        const rows = token.rows.map((row) => `<tr>${row.map((c) => cell('td', c.tokens)).join('')}</tr>`).join('');
        const name = token.header.map((h) => h.text).join(', ');
        return `<div class="scroll" role="region" tabindex="0" aria-label="${name}"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
      },
    },
  });
  return {
    name: 'midstep-docs',
    transform(source, id) {
      if (!id.endsWith('.md')) return null;
      const title = /^# (.+)$/m.exec(source)?.[1];
      if (title === undefined) throw new Error(`${basename(id)} has no title`);
      const html = marked.parse(source, { async: false });
      // A picture becomes a file of the site, as the site shows none from elsewhere.
      const pictures = [...new Set([...html.matchAll(/ src="(images\/[\w.-]+)"/g)].map(([, src = '']) => src))];
      const imports = pictures.map((src, i) => `import p${i} from './${src}';\n`).join('');
      const placed = pictures.map((src, i) => `.replaceAll(${JSON.stringify(`"${src}"`)}, '"' + p${i} + '"')`).join('');
      return {
        code: `${imports}export default { title: ${JSON.stringify(title)}, html: ${JSON.stringify(html)}${placed} }`,
        moduleType: 'js',
      };
    },
  };
}

/** What the start page shows of the recorded job, picked from results/ when the app is built. Nobody types a number. */
function recording(): Plugin {
  const NAME = 'virtual:recording';
  const file = (path: string): string => readFileSync(join(import.meta.dirname, '..', 'results', path), 'utf8');
  const read = (path: string): unknown => JSON.parse(file(path));
  const driver = (path: string) => {
    const { generatedAt, gitSha, checks } = evidenceReport.parse(read(path));
    return { at: generatedAt, sha: gitSha, passed: checks.filter((c) => c.result === 'pass').length, total: checks.length };
  };
  return {
    name: 'midstep-recording',
    resolveId: (id) => (id === NAME ? `\0${NAME}` : null),
    load(id) {
      if (id !== `\0${NAME}`) return null;
      const report = evidenceReport.parse(read('github/summary.json'));
      const run = publicRun.parse(read('github/run.json'));
      const seen = walkthrough.parse(read('github/walkthrough.json'));
      const jobs = comparison.parse(read('workflow/summary.json'));
      const written = /^\| Written to its disk \(MiB\) \| (\d+) .*? \| (\d+) /m.exec(file('workflow/README.md'));
      if (report.job === null || report.host === null || report.job.url !== run.runUrl || report.job.url !== seen.job.url)
        throw new Error('the records in results/github are not all of one job');
      if (written === null) throw new Error('results/workflow/README.md does not say how much was written to the disk');
      const picked = {
        url: report.job.url,
        sha: report.job.sha,
        at: report.generatedAt,
        host: report.host,
        checks: report.checks,
        stats: report.stats,
        steps: run.steps,
        replays: run.replays,
        // The list of names in the environment is long, and only the walkthrough shows it.
        scenes: { ...seen.scenes, 'copy.step': undefined },
        stock: driver('summary.json'),
        broker: driver('broker/summary.json'),
        comparison: {
          url: jobs.run.url,
          at: jobs.generatedAt,
          writtenMiB: { on: Number(written[1]), off: Number(written[2]) },
          stats: jobs.stats.filter((s) => /^compare_(job|short|medium|long)_(extra_)?ms/.test(s.metric)),
        },
      };
      return { code: `export default ${JSON.stringify(picked)}`, moduleType: 'js' };
    },
  };
}

interface RecordedSearch {
  readonly startedAt: string;
  readonly step: { readonly name: string };
  readonly verdict: OnsetVerdict;
  readonly words: { readonly headline: string };
  readonly truth: { readonly atMs: number } | null;
  readonly recordings: readonly {
    readonly exitCode: number | null;
    readonly runMs: number;
    readonly captures: readonly { readonly ordinal: number; readonly atMs: number; readonly readyMs: number }[];
  }[];
  readonly runs: readonly { readonly kind: string; readonly capture: number | null; readonly state: string }[];
}
interface RecordedRace {
  readonly offsetUs: number;
  readonly summary: Record<
    'uncaptured' | 'copies',
    { readonly passed: number; readonly of: number; readonly first: { readonly median: number } }
  >;
}

interface RecordedRoutes {
  readonly startedAt: string;
  readonly routes: readonly (Route & { readonly summary: readonly Side[] })[];
}

/** Whether the answer of a search holds what its step noted for itself. The two steps without chance have one right answer. */
function right({ step, verdict, truth }: RecordedSearch): boolean {
  if (step.name === 'always-fails') return verdict.kind === 'never';
  if (step.name === 'always-passes') return verdict.kind === 'did_not_return';
  if (verdict.kind !== 'between' || verdict.last === null || truth === null) return false;
  return verdict.last.atMs <= truth.atMs && truth.atMs <= (verdict.first?.untilMs ?? verdict.endMs ?? 0);
}

/** The searches whose answer is known, and the copies against their original, from results/onset and results/cold. */
function searches(): Plugin {
  const NAME = 'virtual:searches';
  const results = join(import.meta.dirname, '..', 'results');
  const read = <T>(path: string): T => JSON.parse(readFileSync(join(results, path), 'utf8')) as T;
  return {
    name: 'midstep-searches',
    resolveId: (id) => (id === NAME ? `\0${NAME}` : null),
    load(id) {
      if (id !== `\0${NAME}`) return null;
      const all = readdirSync(join(results, 'onset'))
        .filter((file) => file.endsWith('.json'))
        .map((file) => {
          const search = read<RecordedSearch>(`onset/${file}`);
          // The first three were written before the answer had all of its fields, so only these are taken.
          const { verdict } = search;
          const where = file.startsWith('race-released') ? 'released' : file.startsWith('race-patched') ? 'patched' : 'live';
          return {
            file,
            where,
            step: search.step.name,
            headline: search.words.headline,
            trueMs: search.truth?.atMs ?? null,
            last: verdict.last,
            first: verdict.first,
            plain: verdict.control,
            right: right(search),
          };
        });
      const draw = read<RecordedSearch>('onset/draw.json');
      const failed = draw.recordings.at(-1)!;
      const count = (capture: number, state: string) =>
        draw.runs.filter((run) => run.kind === 'copy' && run.capture === capture && run.state === state).length;
      const shown = {
        at: draw.startedAt,
        endMs: failed.runMs,
        exitCode: failed.exitCode,
        trueMs: draw.truth!.atMs,
        verdict: onsetVerdict.parse(draw.verdict),
        control: { ...onsetVerdict.parse(draw.verdict).control, running: 0 },
        moments: failed.captures.map(({ ordinal, atMs, readyMs }) => ({
          ordinal,
          atMs,
          readyMs,
          passed: count(ordinal, 'passed'),
          failed: count(ordinal, 'command_failed'),
          infra: 0,
          running: 0,
        })),
      };
      const cold = ['live', 'released', 'patched'].map((where) => {
        const { summary } = read<{ races: RecordedRace[] }>(`cold/${where}.json`).races.find((race) => race.offsetUs === 3000)!;
        const side = (of: 'uncaptured' | 'copies') => ({
          passed: summary[of].passed,
          of: summary[of].of,
          firstMs: summary[of].first.median,
        });
        return { where, original: side('uncaptured'), copies: side('copies') };
      });
      const portable = readdirSync(join(results, 'portable'))
        .filter((file) => file.endsWith('.json'))
        .map((file) => ({ file, record: read<RecordedRoutes>(`portable/${file}`) }));
      const main = portable.find(({ file }) => file === 'cross-worker.json')!.record;
      const side = ({ of, good, median }: Side) => ({ of, good, runningMs: median!.running });
      const lost = portable.flatMap(({ record }) => record.routes.flatMap((route) => route.lost ?? []));
      const moved = {
        at: main.startedAt,
        routes: main.routes.map(({ from, to, summary: [other, same], apart }) => ({
          from,
          to,
          other: side(other!),
          same: side(same!),
          tried: apart.tried,
          reached: apart.reached.length,
        })),
        lost: {
          of: lost.length,
          good: lost.filter(({ copy }) => wrong(copy).length === 0).length,
          runningMs: lost.map((l) => l.copy.ms!.running),
        },
      };
      return { code: `export default ${JSON.stringify({ all, shown, cold, moved })}`, moduleType: 'js' };
    },
  };
}

/**
 * Asks for the two fonts of every page together with the script. Otherwise a browser learns of them when the page is
 * laid out, does that once with a font of the system and then again, and a slow phone needs seconds for the first.
 */
function fonts(): Plugin {
  return {
    name: 'midstep-fonts',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, { bundle = {} }) =>
        [/host-grotesk-latin-wght-normal-.*\.woff2$/, /red-hat-mono-latin-400-normal-.*\.woff2$/].map((font) => {
          const file = Object.keys(bundle).find((name) => font.test(name));
          if (file === undefined) throw new Error(`no file for ${String(font)}`);
          return {
            tag: 'link',
            attrs: { rel: 'preload', href: `/${file}`, as: 'font', type: 'font/woff2', crossorigin: true },
            injectTo: 'head',
          };
        }),
    },
  };
}

/** Each text file also as brotli and gzip, so that the controller sends a quarter of the bytes and never compresses. */
function compressed(): Plugin {
  return {
    name: 'midstep-compressed',
    apply: 'build',
    enforce: 'post',
    // After Vite has written index.html, which is the last thing to go into the bundle.
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const [name, file] of Object.entries(bundle)) {
          if (!/\.(js|css|html|svg)$/.test(name)) continue;
          const source = Buffer.from(file.type === 'chunk' ? file.code : file.source);
          const params = { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: source.length };
          this.emitFile({ type: 'asset', fileName: `${name}.br`, source: brotliCompressSync(source, { params }) });
          this.emitFile({ type: 'asset', fileName: `${name}.gz`, source: gzipSync(source, { level: 9 }) });
        }
      },
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), docs(), recording(), searches(), fonts(), compressed()],
  // The page's policy allows no data: fonts or inline scripts, so nothing is inlined.
  build: { assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  server: {
    port: 8788,
    strictPort: true,
    fs: { allow: ['..'] },
    proxy: { '/api': { target: controller, ws: true }, '/auth': controller, '/healthz': controller },
  },
});
