import type { Capability, CapabilityStatus, Feature, StatusResponse } from '@midstep/contract';
import type { Config } from '../config.ts';
import type { Db } from '../db/open.ts';
import { ProviderError, type VirtaxPort } from '../virtax/port.ts';
import { AppError, type Clock } from './core.ts';

type FeatureKey = Feature['key'];
interface Definition {
  readonly title: string;
  readonly requiredFor: readonly FeatureKey[];
  /** What this repository's own tests and the pinned SDK types establish. Live evidence is only ever added at run time. */
  readonly baseline: Exclude<CapabilityStatus, 'live_verified'>;
  readonly detail: string;
}

export const CAPABILITIES = {
  'machine.boot': {
    title: 'Boot a runner machine from an OCI image',
    requiredFor: ['capture', 'github'],
    baseline: 'contract_tested',
    detail: 'machine.create and machine.until, exercised against the SDK fake.',
  },
  'point.ready': {
    title: 'Capture a point and wait until it is durable',
    requiredFor: ['capture', 'github'],
    baseline: 'contract_tested',
    detail: 'machine.capture and waitForReady. The step is released on ready, never on accept.',
  },
  'state.survival': {
    title: 'Process memory and Postgres survive in a fork',
    requiredFor: ['inspect', 'replay'],
    baseline: 'documented',
    detail: 'Upstream documents it. It needs a real cluster to show.',
  },
  'fork.isolation': {
    title: 'A fork can send nothing out from its first instruction',
    requiredFor: ['inspect', 'replay', 'terminal'],
    baseline: 'contract_tested',
    detail: 'egress is false in the create request itself. Packet-level proof needs a real cluster.',
  },
  'fork.role': {
    title: 'A copied runner is held at the barrier',
    requiredFor: ['inspect', 'replay', 'terminal'],
    baseline: 'contract_tested',
    detail: 'The broker identifies the caller through WhoIs. Tested with the real shim, broker and controller, and a stand-in WhoIs.',
  },
  'cleanup.owned': {
    title: 'Everything Midstep made can be found and removed',
    requiredFor: ['inspect', 'replay'],
    baseline: 'contract_tested',
    detail: 'Label ownership, dependency order and restart recovery.',
  },
  'terminal.channel': {
    title: 'Interactive terminal over the management channel',
    requiredFor: ['terminal'],
    baseline: 'compile_verified',
    detail: 'machine.connect. The ticket and origin checks are tested, the channel is not.',
  },
  'runner.shim': {
    title: 'The step shell keeps GitHub semantics',
    // Only a real job can show this and the next one, so neither may stand in the way of the first.
    requiredFor: [],
    baseline: 'contract_tested',
    detail: 'Exit codes, signals, environment and single execution, tested with real processes outside a runner.',
  },
  'github.jit': {
    title: 'Just-in-time runner registration',
    requiredFor: [],
    baseline: 'documented',
    detail: 'Needs a GitHub App the owner has approved.',
  },
  'point.pinning': {
    title: 'Pinned warm runner template',
    requiredFor: [],
    baseline: 'compile_verified',
    detail: 'point.pin and point.unpin.',
  },
  'services.docker': {
    title: 'Docker service containers inside a captured machine',
    requiredFor: [],
    baseline: 'not_tested',
    detail: 'Upstream guest kernels enable what dockerd needs. Not tried.',
  },
} as const satisfies Record<string, Definition>;
export type CapabilityKey = keyof typeof CAPABILITIES;

interface Row {
  key: string;
  status: CapabilityStatus;
  detail: string;
  build: string | null;
  checked_at: number;
}

/**
 * Decides what is switched on. Forks are off until a live run has shown, on the build the cluster runs now, that they
 * are isolated and that a copied runner is held. There is no setting that overrides this.
 */
export class Capabilities {
  readonly #db: Db;
  readonly #port: VirtaxPort;
  readonly #clock: Clock;
  readonly #config: Config;
  #build: string | null = null;
  #reachable = false;

  constructor(db: Db, port: VirtaxPort, clock: Clock, config: Config) {
    this.#db = db;
    this.#port = port;
    this.#clock = clock;
    this.#config = config;
  }

  /** Evidence is tied to a build. An upgraded cluster has to earn it again. */
  async refresh(): Promise<void> {
    if (!this.#port.connected) return;
    try {
      this.#build = (await this.#port.cluster()).build;
      this.#reachable = true;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      this.#reachable = false;
    }
  }

  record(key: CapabilityKey, status: CapabilityStatus, detail: string): void {
    if (status === 'live_verified' && this.#build === null) throw new Error('live evidence needs a cluster build to be tied to');
    this.#db
      .prepare(
        `INSERT INTO capabilities (key, status, detail, build, checked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET status = excluded.status, detail = excluded.detail, build = excluded.build, checked_at = excluded.checked_at`,
      )
      .run(key, status, detail, this.#build, this.#clock.now());
  }

  /** Notes, once for each build, something that an ordinary job has just shown. */
  witness(key: CapabilityKey, detail: string): void {
    if (this.#build === null || this.list().find((c) => c.key === key)?.status === 'live_verified') return;
    this.record(key, 'live_verified', detail);
  }

  list(): Capability[] {
    const rows = new Map((this.#db.prepare('SELECT * FROM capabilities').all() as Row[]).map((row) => [row.key, row]));
    return (Object.entries(CAPABILITIES) as [CapabilityKey, Definition][]).map(([key, definition]) => {
      const row = rows.get(key);
      const current = row !== undefined && (row.build === this.#build || row.status === 'failed');
      return {
        key,
        title: definition.title,
        requiredFor: [...definition.requiredFor],
        status: current ? row.status : definition.baseline,
        detail: current ? row.detail : definition.detail,
        build: current ? row.build : null,
        checkedAt: current ? new Date(row.checked_at).toISOString() : null,
      };
    });
  }

  features(): Feature[] {
    const capabilities = this.list();
    const { infra, brokerSecret, github, localLogin } = this.#config;
    const cluster =
      infra.state === 'locked'
        ? [{ code: infra.code, message: infra.message }]
        : this.#reachable
          ? []
          : [{ code: 'infra_unreachable', message: 'The approved cluster is not answering.' }];
    const unproven = (key: FeatureKey) =>
      capabilities
        .filter((c) => c.requiredFor.includes(key) && c.status !== 'live_verified')
        .map((c) => ({
          code: `unproven:${c.key}`,
          message: `Not yet shown on this cluster: ${c.title.charAt(0).toLowerCase()}${c.title.slice(1)}.`,
        }));
    const need = (ok: boolean, code: string, message: string) => (ok ? [] : [{ code, message }]);
    const blockers: Record<FeatureKey, { code: string; message: string }[]> = {
      capture: [
        ...cluster,
        ...need(brokerSecret !== null, 'broker_not_configured', 'The host broker has no shared secret.'),
        ...unproven('capture'),
      ],
      inspect: [...cluster, ...unproven('inspect')],
      replay: [...cluster, ...unproven('replay')],
      terminal: [...cluster, ...unproven('terminal')],
      github: [
        ...need(github.webhookSecret !== null, 'webhook_not_configured', 'No GitHub webhook secret is set.'),
        ...need(github.app !== null, 'github_app_not_configured', 'No GitHub App is configured.'),
        ...cluster,
        ...need(infra.state === 'locked' || infra.runnerImage !== null, 'runner_image_missing', 'MIDSTEP_RUNNER_IMAGE names no image.'),
        ...need(brokerSecret !== null, 'broker_not_configured', 'The host broker has no shared secret.'),
        ...unproven('github'),
      ],
      auth: need(github.oauth !== null || localLogin, 'auth_not_configured', 'GitHub sign-in is not configured.'),
    };
    return (Object.keys(blockers) as FeatureKey[]).map((key) => ({
      key,
      enabled: blockers[key].length === 0,
      blockers: blockers[key],
    }));
  }

  require(key: FeatureKey): void {
    const found = this.features().find((f) => f.key === key);
    if (found?.enabled === true) return;
    const first = found?.blockers[0];
    throw new AppError(503, first?.code ?? 'feature_unavailable', first?.message ?? 'This is not available.');
  }

  status(version: string, commit: string | null = null): StatusResponse {
    const { infra } = this.#config;
    const infrastructure =
      infra.state === 'locked'
        ? { connected: false, code: infra.code, message: infra.message, build: null }
        : this.#reachable
          ? { connected: true, code: 'connected', message: 'The approved cluster is answering.', build: this.#build }
          : { connected: false, code: 'infra_unreachable', message: 'The approved cluster is not answering.', build: null };
    const signIn = this.#config.github.oauth !== null ? 'github' : this.#config.localLogin ? 'local' : 'none';
    return { version, commit, infrastructure, signIn, features: this.features(), capabilities: this.list() };
  }
}

/**
 * Gives a controller what the driver found out on the same cluster, good or bad. The driver keeps a database of its own,
 * and a controller that never got to see its evidence would keep everything switched off.
 */
export function adoptEvidence(from: Db, to: Db): number {
  const rows = from.prepare(`SELECT * FROM capabilities WHERE build IS NOT NULL`).all() as Row[];
  const put = to.prepare(
    `INSERT INTO capabilities (key, status, detail, build, checked_at) VALUES (@key, @status, @detail, @build, @checked_at)
     ON CONFLICT (key) DO UPDATE SET status = excluded.status, detail = excluded.detail, build = excluded.build, checked_at = excluded.checked_at`,
  );
  to.transaction(() => rows.forEach((row) => put.run(row))).immediate();
  return rows.length;
}
