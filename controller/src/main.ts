import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { commitHere } from '../../scripts/commit.ts';
import { buildServer } from './api/server.ts';
import { GitHubIdentity } from './auth/identity.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { openDatabase } from './db/open.ts';
import { systemClock } from './domain/core.ts';
import { GitHubClient } from './github/client.ts';
import { Runtime, type Log } from './runtime.ts';
import type { VirtaxPort } from './virtax/port.ts';
import { connectSdk } from './virtax/sdk.ts';
import { unavailablePort } from './virtax/unavailable.ts';

/** There are two choices here and no third: the approved cluster, or nothing. */
async function cluster(config: Config): Promise<VirtaxPort> {
  if (config.infra.state === 'locked') return unavailablePort(config.infra);
  return connectSdk(config.infra);
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  mkdirSync(dirname(config.database), { recursive: true });
  const db = openDatabase(config.database);
  const port = await cluster(config);
  const github =
    config.github.app === null
      ? null
      : GitHubClient.fromFile({ appId: config.github.app.id, privateKeyFile: config.github.app.privateKeyFile, clock: systemClock });
  const identity = config.github.oauth === null ? null : new GitHubIdentity(config.github.oauth);

  const late: { log: Log | null } = { log: null };
  const runtime = new Runtime({
    db,
    config,
    clock: systemClock,
    port,
    github,
    log: {
      info: (data, message) => late.log?.info(data, message),
      warn: (data, message) => late.log?.warn(data, message),
      error: (data, message) => late.log?.error(data, message),
    },
  });
  const app = await buildServer({ runtime, identity, commit: commitHere(), logger: { level: config.logLevel } });
  late.log = app.log;
  await app.listen({ host: config.host, port: config.port });
  runtime.start();
  app.log.info({ infrastructure: config.infra.state, origin: config.publicOrigin }, 'midstep controller is up');

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'stopping');
    // Work that does not end in time is left to the next start, which recovers it from the database.
    setTimeout(() => process.exit(1), 25_000).unref();
    void app
      .close()
      .then(() => runtime.stop())
      .then(() => port.close())
      .then(() => {
        db.close();
        process.exit(0);
      });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

main().catch((error: unknown) => {
  // A configuration mistake is explained. Anything else is named only, because its message may quote a secret.
  console.error(
    error instanceof ConfigError
      ? `configuration: ${error.message}`
      : `could not start: ${error instanceof Error ? `${error.name} ${'code' in error ? String(error.code) : ''}` : 'unknown error'}`,
  );
  process.exit(1);
});
