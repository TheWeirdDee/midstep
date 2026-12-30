declare module 'virtual:recording' {
  import type { EvidenceReport, PublicRun, Stat, Walkthrough } from '@midstep/contract';

  /** One of the two runs of the driver: how it ended, when, and with which commit of Midstep. */
  interface DriverRun {
    readonly at: string;
    readonly sha: string;
    readonly passed: number;
    readonly total: number;
  }
  /** What the files in results/ said when the site was built. See `recording()` in vite.config.ts. */
  const recording: {
    readonly url: string;
    readonly sha: string;
    readonly at: string;
    readonly host: NonNullable<EvidenceReport['host']>;
    readonly checks: EvidenceReport['checks'];
    readonly stats: readonly Stat[];
    readonly steps: PublicRun['steps'];
    readonly replays: PublicRun['replays'];
    readonly scenes: Walkthrough['scenes'];
    readonly stock: DriverRun;
    readonly broker: DriverRun;
    readonly comparison: {
      readonly url: string;
      readonly at: string;
      /** To the disk of the server during one job, the median of the captured jobs and of the others. */
      readonly writtenMiB: { readonly on: number; readonly off: number };
      readonly stats: readonly Stat[];
    };
  };
  export default recording;
}
