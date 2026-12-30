import { parseArgs } from 'node:util';
import { enrollRequest, repoName } from '@midstep/contract';
import { ConfigError, loadConfig } from '../config.ts';
import { openDatabase } from '../db/open.ts';
import { AppError, systemClock } from '../domain/core.ts';
import { Repos } from '../domain/repos.ts';
import { Grants } from '../auth/grants.ts';
import { GitHubClient, GitHubError } from './client.ts';

const USAGE = `usage: npm run enroll -- --repo OWNER/NAME --workflow FILE --no-secrets [--branch main] [--capture MODE] [--hours 24]

Lets one workflow on one branch of a repository use Midstep. Run it where the controller runs, with its settings.
The GitHub App has to be installed on the repository. For a repository that is enrolled already this changes the settings.
  --workflow     its path, such as .github/workflows/midstep-demo.yml
  --no-secrets   says that its jobs use no secrets. A point holds everything that a job holds
  --capture      ${enrollRequest.shape.captureMode.unwrap().options.join(', ')}`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      workflow: { type: 'string' },
      branch: { type: 'string', default: 'main' },
      capture: { type: 'string', default: 'rolling' },
      hours: { type: 'string', default: '24' },
      'no-secrets': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const input = enrollRequest.extend({ fullName: repoName }).safeParse({
    // GitHub fills this in.
    githubRepoId: 1,
    fullName: values.repo,
    trustedRef: `refs/heads/${values.branch}`,
    trustedWorkflow: values.workflow,
    captureMode: values.capture,
    retentionHours: Number(values.hours),
    confirmsNoSecrets: values['no-secrets'],
  });
  if (!input.success) {
    const wrong = input.error.issues.map((issue) => issue.path.join('.'));
    console.error(`${USAGE}\n\nMissing or not valid: ${wrong.join(', ')}`);
    return 2;
  }
  const config = loadConfig(process.env);
  if (config.github.app === null) throw new ConfigError('GITHUB_APP_ID is not set. Make the App first: npm run github-app');
  if (config.github.ownerIds.length === 0) throw new ConfigError('MIDSTEP_OWNER_GITHUB_IDS names nobody who could see the repository');
  const { id: appId, privateKeyFile } = config.github.app;
  const github = GitHubClient.fromFile({ appId, privateKeyFile, clock: systemClock });
  const { fullName, githubRepoId, installationId } = await github.find(input.data.fullName).catch((error: unknown) => {
    if (error instanceof GitHubError && error.status === 404) throw new ConfigError('the App is not installed on this repository');
    throw error;
  });
  const db = openDatabase(config.database);
  const repo = await new Repos(db, systemClock, github, new Grants(github, systemClock))
    .enrollOnServer(config.github.ownerIds, { ...input.data, fullName, githubRepoId, installationId })
    .finally(() => db.close());
  console.log(
    `${repo.full_name}, ${repo.trusted_workflow} on ${repo.trusted_ref}: ${repo.eligibility}${repo.eligibility_reason === null ? '' : ` (${repo.eligibility_reason})`}`,
  );
  return repo.eligibility === 'eligible' ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  const explained = error instanceof ConfigError || error instanceof AppError || error instanceof GitHubError;
  console.error(explained ? error.message : `failed: ${error instanceof Error ? error.name : 'unknown error'}`);
  process.exitCode = explained ? 3 : 1;
}
