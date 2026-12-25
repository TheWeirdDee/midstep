/**
 * Builds the broker as one program with Node inside it. A worker runs a host service's program straight from the
 * image's files, on its own system and with no container around it, so nothing may be expected to be there but glibc.
 *
 * The SDK reads the protocol's files from a place relative to its own. The program sits where that place comes out right.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const here = import.meta.dirname;
const out = join(here, 'dist');
const program = join(out, 'app', 'dist', 'internal', process.platform === 'win32' ? 'midstep-host.exe' : 'midstep-host');
rmSync(out, { recursive: true, force: true });
mkdirSync(dirname(program), { recursive: true });

await build({
  entryPoints: [join(here, 'src', 'main.ts')],
  outfile: join(out, 'midstep-host.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  banner: { js: `const here_ = require('node:url').pathToFileURL(process.execPath).href;` },
  define: { 'import.meta.url': 'here_' },
  logLevel: 'warning',
});

const blob = join(out, 'midstep-host.blob');
writeFileSync(
  join(out, 'sea.json'),
  JSON.stringify({ main: join(out, 'midstep-host.cjs'), output: blob, disableExperimentalSEAWarning: true }),
);
execFileSync(process.execPath, ['--experimental-sea-config', join(out, 'sea.json')], { stdio: ['ignore', 'ignore', 'inherit'] });
copyFileSync(process.execPath, program);
chmodSync(program, 0o755);
await inject(program, 'NODE_SEA_BLOB', readFileSync(blob), { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' });

const sdk = join(dirname(fileURLToPath(import.meta.resolve('virtax'))), '..');
cpSync(join(sdk, 'proto'), join(out, 'app', 'proto'), { recursive: true });
copyFileSync(join(sdk, 'LICENSE'), join(out, 'app', 'LICENSE.virtax-sdk'));
console.log(`built ${program}`);
