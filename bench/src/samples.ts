import { readdirSync, readFileSync, statfsSync } from 'node:fs';
import { cpus } from 'node:os';

/** What the server had used at one moment. The first two only ever go up, so a difference is what was used in between. */
export interface Sample {
  readonly at: number;
  readonly cpuMs: number;
  readonly writtenMiB: number;
  readonly memoryMiB: number;
  readonly diskMiB: number;
}
export interface Used {
  readonly cpuMs: number;
  readonly writtenMiB: number;
  /** The most that was in use at once, over what was in use at the start. */
  readonly memoryPeakMiB: number;
  readonly diskPeakMiB: number;
}

const MIB = 1024 * 1024;
/** The kernel counts processor time in hundredths of a second and disk traffic in blocks of 512 bytes, on every machine. */
const TICK_MS = 10;
const SECTOR = 512;

/** Processor time that something used, over all processors: everything but idle and waiting for a disk. */
export function cpuMs(stat: string): number {
  const [user = 0, nice = 0, system = 0, , , irq = 0, softirq = 0] = /^cpu +(.+)$/m.exec(stat)?.[1]?.split(' ').map(Number) ?? [];
  // Time given to virtual machines is already in the first one.
  return (user + nice + system + irq + softirq) * TICK_MS;
}

export function writtenMiB(diskstats: string, devices: ReadonlySet<string>): number {
  let sectors = 0;
  for (const line of diskstats.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (devices.has(fields[2] ?? '')) sectors += Number(fields[9]);
  }
  return Math.round((sectors * SECTOR) / MIB);
}

export function memoryMiB(meminfo: string): number {
  const kib = (name: string) => Number(new RegExp(`^${name}: +(\\d+) kB$`, 'm').exec(meminfo)?.[1]);
  return Math.round((kib('MemTotal') - kib('MemAvailable')) / 1024);
}

/** Reads this server, which has to be the one that runs virtax. `path` is on the disk that virtax keeps its data on. */
export function sampleHost(path: string): Sample {
  const read = (file: string) => readFileSync(file, 'utf8');
  // Only real disks. What a loop device or a volume writes ends up on one of these and would be counted twice.
  const devices = new Set(readdirSync('/sys/block').filter((name) => /^(vd|sd|xvd|nvme)/.test(name)));
  const { blocks, bfree, bsize } = statfsSync(path);
  return {
    at: Date.now(),
    cpuMs: cpuMs(read('/proc/stat')),
    writtenMiB: writtenMiB(read('/proc/diskstats'), devices),
    memoryMiB: memoryMiB(read('/proc/meminfo')),
    diskMiB: Math.round(((blocks - bfree) * bsize) / MIB),
  };
}

export const processors = (): number => cpus().length;

/** What was used between two moments, or null if the samples do not cover them. */
export function usedBetween(samples: readonly Sample[], from: number, to: number): Used | null {
  const first = samples.findLast((s) => s.at <= from);
  const last = samples.find((s) => s.at >= to);
  if (first === undefined || last === undefined) return null;
  const during = samples.filter((s) => s.at >= first.at && s.at <= last.at);
  const peak = (key: 'memoryMiB' | 'diskMiB') => Math.max(...during.map((s) => s[key])) - first[key];
  return {
    cpuMs: last.cpuMs - first.cpuMs,
    writtenMiB: last.writtenMiB - first.writtenMiB,
    memoryPeakMiB: peak('memoryMiB'),
    diskPeakMiB: peak('diskMiB'),
  };
}
