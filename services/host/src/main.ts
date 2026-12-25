import { hostServiceRuntime } from 'virtax';
import { controllerUrl, createBroker } from './broker.ts';

/** Runs on each virtax worker as the host service `midstep`. The worker gives it an address, a config file and a socket. */
const PORT = 8080;

async function main(): Promise<void> {
  const runtime = await hostServiceRuntime();
  const config = runtime.config as { controller?: unknown; namespace?: unknown } | null;
  const secret = process.env['MIDSTEP_BROKER_SECRET'];
  if (typeof config?.controller !== 'string' || typeof config.namespace !== 'string' || secret === undefined || secret.length < 32) {
    throw new Error('config needs `controller` and `namespace`, and MIDSTEP_BROKER_SECRET at least 32 characters');
  }

  const broker = createBroker({
    controller: controllerUrl(config.controller),
    namespace: config.namespace,
    secret,
    whoIs: async (address) => {
      const machine = await runtime.whoIs(address);
      return machine === undefined ? undefined : { id: machine.id, labels: machine.labels ?? {} };
    },
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  broker.listen(PORT, runtime.listen, () => console.log(`midstep broker: listening on ${runtime.listen}:${PORT}`));

  const stop = () => {
    broker.close(() => {
      runtime.close();
      process.exit(0);
    });
    broker.closeAllConnections();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(`midstep broker: ${error instanceof Error ? error.message : 'could not start'}`);
  process.exit(1);
});
