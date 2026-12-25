// The controller and the web app's development server together. The page is at http://127.0.0.1:8788.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const env = { ...process.env, NODE_ENV: 'development', MIDSTEP_PUBLIC_ORIGIN: 'http://127.0.0.1:8788' };
const node = (...args) => spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
const children = [
  node('--env-file-if-exists=.env', '--watch', 'controller/src/main.ts'),
  node(join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'web'),
];

let stopping = false;
const stop = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
};
for (const child of children) child.on('exit', (code) => stop(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));
