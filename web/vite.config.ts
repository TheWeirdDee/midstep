import { basename } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import react from '@vitejs/plugin-react';
import { Marked } from 'marked';
import { defineConfig, type Plugin } from 'vite';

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
      return { code: `export default ${JSON.stringify({ title, html })}`, moduleType: 'js' };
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
  plugins: [react(), docs(), compressed()],
  // The page's policy allows no data: fonts or inline scripts, so nothing is inlined.
  build: { assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  server: {
    port: 8788,
    strictPort: true,
    fs: { allow: ['..'] },
    proxy: { '/api': { target: controller, ws: true }, '/auth': controller, '/healthz': controller },
  },
});
