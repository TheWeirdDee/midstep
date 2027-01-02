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
declare module 'virtual:searches' {
  import type { OnsetTally, OnsetVerdict, OnsetView } from '@midstep/contract';

  /** On our server, which runs virtax as released, or in the lab with and without our patch. */
  type Where = 'live' | 'released' | 'patched';
  interface Side {
    readonly passed: number;
    readonly of: number;
    /** When the first process was done, in milliseconds, in the median. */
    readonly firstMs: number;
  }
  interface Moved {
    readonly of: number;
    readonly good: number;
    readonly runningMs: number;
  }
  /** What the files in results/onset, results/cold and results/portable said when the site was built. See `searches()` in vite.config.ts. */
  const searches: {
    readonly all: readonly {
      readonly file: string;
      readonly where: Where;
      readonly step: string;
      readonly headline: string;
      readonly trueMs: number | null;
      readonly last: OnsetVerdict['last'];
      readonly first: OnsetVerdict['first'];
      readonly plain: OnsetTally;
      readonly right: boolean;
    }[];
    /** The one that the start page draws. */
    readonly shown: Pick<OnsetView, 'verdict' | 'control' | 'moments'> & {
      readonly at: string;
      readonly endMs: number;
      readonly exitCode: number | null;
      readonly trueMs: number;
    };
    readonly cold: readonly { readonly where: Where; readonly original: Side; readonly copies: Side }[];
    /** Copies on another worker than their original, from results/portable. */
    readonly moved: {
      readonly at: string;
      readonly routes: readonly {
        readonly from: string;
        readonly to: string;
        readonly other: Moved;
        readonly same: Moved;
        readonly tried: number;
        readonly reached: number;
      }[];
      /** Failures whose worker was cut off before anything was copied. */
      readonly lost: { readonly of: number; readonly good: number; readonly runningMs: readonly number[] };
    };
  };
  export default searches;
}
