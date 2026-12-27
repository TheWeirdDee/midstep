import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type Config } from '../../controller/src/config.ts';
import { openDatabase } from '../../controller/src/db/open.ts';
import { systemClock } from '../../controller/src/domain/core.ts';
import type { RepoRow } from '../../controller/src/domain/rows.ts';
import { GitHubClient, GitHubError } from '../../controller/src/github/client.ts';
import { refOf } from '../../controller/src/queue/jobs.ts';
import { connectSdk } from '../../controller/src/virtax/sdk.ts';
import { compare, markdown, readJob, type Comparison } from './compare.ts';
import { commitHere } from '../../scripts/commit.ts';
import { processors, sampleHost, type Sample } from './samples.ts';

const USAGE = `usage: npm run compare -- COMMAND [options]

Compares whole GitHub jobs with and without points. Run both on the server that runs virtax and the controller.

  sample          writes down once a second what the server uses, until Ctrl+C
  report          reads a finished run of the "Midstep comparison" workflow and writes results/workflow

  --run ID        the run: the number in its address on GitHub

The samples are kept in samples.ndjson, next to the controller's database.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    run: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

const samplesFile = (config: Config): string => join(dirname(config.database), 'samples.ndjson');

function sample(): void {
  const file = samplesFile(loadConfig(process.env));
  const take = () => appendFileSync(file, `${JSON.stringify(sampleHost())}\n`);
  take();
  setInterval(take, 1000);
  console.log(`Writing to ${file}. Ctrl+C stops it.`);
}

async function report(): Promise<void> {
  const runId = Number(values.run);
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new ConfigError('--run needs the number of the run');
  const config = loadConfig(process.env);
  const { app } = config.github;
  if (app === null) throw new ConfigError('No GitHub App is configured (docs/github-app.md).');
  if (config.infra.state === 'locked') throw new ConfigError(config.infra.message);
  const samples = readFileSync(samplesFile(config), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Sample);
  const github = GitHubClient.fromFile({ appId: app.id, privateKeyFile: app.privateKeyFile, clock: systemClock });
  const db = openDatabase(config.database);
  const port = await connectSdk(config.infra);
  try {
    const repo = db.prepare('SELECT * FROM repos WHERE id IN (SELECT repo_id FROM jobs WHERE github_run_id = ?)').get(runId) as
      RepoRow | undefined;
    if (repo === undefined) throw new ConfigError('this controller ran no job of that run');
    const ref = refOf(repo);
    const run = await github.run(ref, runId);
    const listed = await github.runJobs(ref, runId);
    if (listed.some(({ status }) => status !== 'completed')) throw new ConfigError('the run has not ended yet');
    const jobs = [];
    for (const { job } of listed) {
      // A job that never got a runner has no log. It is counted as one that failed.
      const log = await github.jobLog(ref, job.id).catch((error: unknown) => {
        if (error instanceof GitHubError && error.status === 404) return '';
        throw error;
      });
      const read = readJob(job, log, db, samples);
      if (read !== null) jobs.push(read);
    }
    jobs.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '', 'en'));
    const { build, sdkVersion } = await port.cluster();
    const said = process.env['MIDSTEP_HOST_VIRTUALIZATION'];
    const comparison: Comparison = {
      schema: 'midstep.comparison.v1',
      generatedAt: new Date().toISOString(),
      run: { url: `https://github.com/${repo.full_name}/actions/runs/${runId}`, sha: run.headSha },
      gitSha: commitHere(),
      host: { virtaxBuild: build, sdkVersion, virtualization: said ?? 'unknown', processors: processors() },
      stats: compare(jobs),
      jobs,
    };
    const out = 'results/workflow';
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'summary.json'), `${JSON.stringify(comparison, null, 2)}\n`);
    writeFileSync(join(out, 'README.md'), markdown(comparison));
    console.log(`${jobs.length} jobs. Written: ${out}/summary.json, ${out}/README.md`);
  } finally {
    db.close();
    await port.close();
  }
}

const command = { sample, report }[positionals[0] ?? ''];
if (values.help || command === undefined || positionals.length !== 1) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
try {
  await command();
} catch (error) {
  const explained = error instanceof ConfigError;
  console.error(
    explained
      ? error.message
      : `failed: ${error instanceof Error ? `${error.name} ${'code' in error ? String(error.code) : ''}` : 'unknown error'}`,
  );
  process.exitCode = explained ? 3 : 1;
}
