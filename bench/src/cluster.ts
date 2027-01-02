import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from '../../controller/src/config.ts';
import { openDatabase, type Db } from '../../controller/src/db/open.ts';
import type { VirtaxPort } from '../../controller/src/virtax/port.ts';
import { connectSdk } from '../../controller/src/virtax/sdk.ts';
import type { Recorded } from './report.ts';

export const DRIVER_DB = 'var/driver.db';

/** Something has to be there first. Told in its own words and with an exit code of its own. */
export class Missing extends Error {}
export class Usage extends Error {}

/** The driver works in a namespace and a database of its own, apart from a controller on the same cluster. */
export const forDriver = (config: Config): Config => ({
  ...config,
  database: DRIVER_DB,
  infra: { ...config.infra, namespace: `${config.infra.namespace.slice(0, 24)}-driver` },
});

/** So does a search without GitHub. It can go on while a controller of the same installation runs. */
export const forOnset = (config: Config): Config => ({
  ...config,
  database: 'var/onset.db',
  infra: { ...config.infra, namespace: `${config.infra.namespace.slice(0, 25)}-onset` },
});

/** And so does the comparison of copies with their original. */
export const forCold = (config: Config): Config => ({
  ...config,
  database: 'var/cold.db',
  infra: { ...config.infra, namespace: `${config.infra.namespace.slice(0, 26)}-cold` },
});

/** And so does the test of copies on another worker. */
export const forPortable = (config: Config): Config => ({
  ...config,
  database: 'var/portable.db',
  infra: { ...config.infra, namespace: `${config.infra.namespace.slice(0, 26)}-port` },
});

/** The approval of the owner comes before the first connection, for every command that makes something. */
export async function cluster(config: Config): Promise<VirtaxPort> {
  const { infra } = config;
  if (infra.state === 'locked') {
    throw new Missing(
      [
        infra.message,
        '',
        'Needed, in the environment or in .env:',
        '  LIVE_INFRA_APPROVED=true      the owner of the cluster agrees that machines are made on it',
        '  LIVE_INFRA_TARGET=ADDRESS     the cluster that was agreed on, the same as VIRTAX_API',
        '  VIRTAX_API=ADDRESS            its API, such as 10.0.0.5 (without a port)',
        '  VIRTAX_API_KEY=KEY            an operator key; it is not printed or stored',
        '',
        'Nothing was contacted and nothing was made.',
      ].join('\n'),
    );
  }
  return connectSdk(infra);
}

export function database(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  return openDatabase(path);
}

export async function host(port: VirtaxPort): Promise<Recorded['host']> {
  const info = await port.cluster();
  const answers: number[] = [];
  for (let i = 0; i < 9; i += 1) {
    const asked = performance.now();
    await port.cluster();
    answers.push(performance.now() - asked);
  }
  const said = process.env['MIDSTEP_HOST_VIRTUALIZATION'];
  return {
    virtaxBuild: info.build,
    sdkVersion: info.sdkVersion,
    architecture: [...new Set(info.nodes.flatMap((node) => node.architecture ?? []))].join(', ') || 'unknown',
    workers: info.nodes.filter((node) => node.worker).length,
    virtualization: said === 'nested' || said === 'bare-metal' ? said : 'unknown',
    apiMs: Math.round(answers.sort((a, b) => a - b)[4]! * 10) / 10,
  };
}
