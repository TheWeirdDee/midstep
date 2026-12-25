// `make check`: everything that can be checked without a cluster and without a browser. It stops at the first failure.
import { spawnSync } from 'node:child_process';

const STEPS = [
  ['secret scan', 'npm run --silent secret-scan'],
  ['format', 'npm run --silent format:check'],
  ['lint', 'npm run --silent lint'],
  ['types', 'npm run --silent typecheck'],
  ['build', 'npm run --silent build'],
  ['tests', 'npm test --silent'],
];

for (const [name, command] of STEPS) {
  console.log(`\n── ${name}`);
  const started = Date.now();
  const { status } = spawnSync(command, { shell: true, stdio: 'inherit' });
  if (status !== 0) {
    console.error(`\n${name} failed`);
    process.exit(1);
  }
  console.log(`   ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
console.log('\nAll checks passed. None of them used a cluster: that is what `make judge` is for.');
