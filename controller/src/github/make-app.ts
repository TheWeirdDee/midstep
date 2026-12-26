import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { startAppSetup } from './app-setup.ts';

const USAGE = `usage: npm run github-app -- --origin https://ADDRESS [--name NAME] [--env FILE] [--key FILE]

Makes a GitHub App for a controller that is reachable at ADDRESS. You agree to it on GitHub, in your browser.
Its settings go into --env (.env), and its private key into --key (github-app.pem).`;

/** GitHub's own limit for the page that follows. */
const MINUTES = 60;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      origin: { type: 'string', default: process.env['MIDSTEP_PUBLIC_ORIGIN'] ?? '' },
      name: { type: 'string', default: 'Midstep' },
      env: { type: 'string', default: '.env' },
      key: { type: 'string', default: 'github-app.pem' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const origin = URL.parse(values.origin);
  if (origin?.protocol !== 'https:' || origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
    console.error(`${USAGE}\n\n--origin must be the https address of the controller, without a path.`);
    return 2;
  }
  const setup = await startAppSetup({ origin: origin.origin, name: values.name, envFile: values.env, keyFile: relative('.', values.key) });
  console.log(`Open this page on this computer. Nothing is made until you agree on GitHub.\n\n  ${setup.url}\n`);
  const late = setTimeout(() => {
    console.error(`Nobody finished within ${MINUTES} minutes. Nothing was stored.`);
    process.exit(1);
  }, MINUTES * 60_000);
  try {
    const app = await setup.done;
    console.log(`The App "${app.slug}" is made. Its settings are in ${values.env}, its key in ${values.key}.`);
    console.log(`Install it on the one repository you want to use:\n\n  ${app.installUrl}\n`);
    return 0;
  } finally {
    clearTimeout(late);
    setup.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
