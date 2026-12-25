import { ProviderError, type VirtaxPort } from './port.ts';

export interface Unavailable {
  readonly code: string;
  readonly message: string;
}

/**
 * Stands in when there is no approved cluster. Every call fails with the same typed error, so nothing upstream can
 * mistake it for a machine that merely has not started yet.
 */
export function unavailablePort(why: Unavailable): VirtaxPort {
  const refuse = (): Promise<never> => Promise.reject(new ProviderError('unavailable', why.code, why.message));
  return {
    connected: false,
    cluster: refuse,
    inventory: refuse,
    findByOperation: refuse,
    createNetwork: refuse,
    importImage: refuse,
    copyDisk: refuse,
    bootMachine: refuse,
    startFork: refuse,
    machine: refuse,
    untilRunning: refuse,
    capture: refuse,
    untilPointReady: refuse,
    point: refuse,
    setPinned: refuse,
    exec: refuse,
    writeFile: refuse,
    openTerminal: refuse,
    remove: refuse,
    close: () => Promise.resolve(),
  };
}
