import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');
const int = (fallback: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(fallback);
const optional = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim()));

const schema = z.object({
  NODE_ENV: z.enum(['production', 'development', 'test']).default('production'),
  MIDSTEP_HOST: z.string().default('127.0.0.1'),
  MIDSTEP_PORT: int(8787, 0, 65535),
  MIDSTEP_PUBLIC_ORIGIN: z.url().default('http://127.0.0.1:8787'),
  MIDSTEP_DATABASE: z.string().min(1).default('var/midstep.db'),
  MIDSTEP_WEB_DIST: z.string().default('web/dist'),
  MIDSTEP_RESULTS_DIR: z.string().default('results'),
  MIDSTEP_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  MIDSTEP_TRUST_PROXY: bool,

  LIVE_INFRA_APPROVED: bool,
  LIVE_INFRA_TARGET: optional,
  MIDSTEP_NAMESPACE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{2,30}$/)
    .default('midstep-dev'),
  VIRTAX_API: optional,
  VIRTAX_API_KEY: optional,
  MIDSTEP_RUNNER_IMAGE: optional,
  MIDSTEP_JOB_NETWORK: z.enum(['internet', 'all']).default('internet'),

  MIDSTEP_BROKER_SECRET: optional,

  GITHUB_WEBHOOK_SECRET: optional,
  GITHUB_APP_ID: optional,
  GITHUB_APP_PRIVATE_KEY_FILE: optional,
  GITHUB_OAUTH_CLIENT_ID: optional,
  GITHUB_OAUTH_CLIENT_SECRET: optional,
  MIDSTEP_OWNER_GITHUB_IDS: optional,
  MIDSTEP_GUEST_GITHUB_IDS: optional,
  MIDSTEP_LOCAL_LOGIN: bool,
  MIDSTEP_LIVE_JOB: optional,

  MIDSTEP_MAX_MACHINES: int(3, 1, 64),
  MIDSTEP_MAX_ORIGINALS: int(1, 1, 16),
  MIDSTEP_MAX_CPUS: int(6, 1, 256),
  MIDSTEP_MAX_MEMORY_MIB: int(12288, 512, 1048576),
  MIDSTEP_MAX_POINTS: int(8, 2, 1024),
  MIDSTEP_GUEST_CPUS: int(2, 1, 32),
  MIDSTEP_GUEST_MEMORY_MIB: int(4096, 256, 262144),
  MIDSTEP_JOB_TTL_MINUTES: int(30, 1, 360),
  MIDSTEP_QUEUE_TTL_MINUTES: int(30, 1, 1440),
  MIDSTEP_SESSION_TTL_MINUTES: int(10, 1, 60),
  MIDSTEP_REPLAY_TIMEOUT_SECONDS: int(120, 1, 3600),
  MIDSTEP_CAPTURE_DEADLINE_SECONDS: int(45, 1, 600),
});

/** Every variable there is, so that a test can hold `.env.example` against it. */
export const VARIABLES: readonly string[] = Object.keys(schema.shape);

export interface Config {
  readonly production: boolean;
  readonly host: string;
  readonly port: number;
  readonly publicOrigin: string;
  readonly database: string;
  readonly webDist: string;
  readonly resultsDir: string;
  readonly logLevel: string;
  readonly trustProxy: boolean;
  readonly infra: InfraConfig;
  readonly brokerSecret: string | null;
  readonly github: {
    readonly webhookSecret: string | null;
    readonly app: { id: string; privateKeyFile: string } | null;
    readonly oauth: { clientId: string; clientSecret: string } | null;
    readonly ownerIds: readonly number[];
    /** People who may use this installation for repositories of their own. */
    readonly guestIds: readonly number[];
  };
  readonly localLogin: boolean;
  /** The one failed job whose copies anybody may open, without signing in. */
  readonly liveJob: string | null;
  /** Where the machine of a job may send to. A copy may send nowhere, and there is no setting for that. */
  readonly jobNetwork: 'internet' | 'all';
  readonly limits: Limits;
}

export type InfraConfig =
  | { readonly state: 'locked'; readonly code: string; readonly message: string; readonly namespace: string }
  | {
      readonly state: 'approved';
      readonly endpoint: string;
      readonly apiKey: string;
      readonly namespace: string;
      readonly runnerImage: string | null;
    };

export interface Limits {
  readonly machines: number;
  readonly originals: number;
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly points: number;
  readonly guest: { readonly cpus: number; readonly memoryMiB: number };
  readonly jobTtlMs: number;
  readonly queueTtlMs: number;
  readonly sessionTtlMs: number;
  readonly replayTimeoutMs: number;
  readonly captureDeadlineMs: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);

/** An API key, session secret or HMAC key shorter than this is a mistake, not a choice. */
const MIN_SECRET = 32;

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Names only. A bad value may be a secret pasted into the wrong variable.
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))].join(', ');
    throw new ConfigError(`these variables are not valid: ${names}`);
  }
  const e = parsed.data;
  for (const name of ['MIDSTEP_BROKER_SECRET', 'GITHUB_WEBHOOK_SECRET'] as const) {
    const value = e[name];
    if (value !== undefined && value.length < MIN_SECRET) throw new ConfigError(`${name} must be at least ${MIN_SECRET} characters`);
  }
  const origin = new URL(e.MIDSTEP_PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' && !isLoopback(origin.hostname)) {
    throw new ConfigError('MIDSTEP_PUBLIC_ORIGIN must be https unless it is a loopback address');
  }
  if (e.MIDSTEP_LOCAL_LOGIN && !(isLoopback(e.MIDSTEP_HOST) && isLoopback(origin.hostname) && !e.MIDSTEP_TRUST_PROXY)) {
    throw new ConfigError('MIDSTEP_LOCAL_LOGIN only works when both the bind address and the public origin are loopback, with no proxy');
  }
  if ((e.GITHUB_OAUTH_CLIENT_ID === undefined) !== (e.GITHUB_OAUTH_CLIENT_SECRET === undefined)) {
    throw new ConfigError('GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET go together');
  }
  if ((e.GITHUB_APP_ID === undefined) !== (e.GITHUB_APP_PRIVATE_KEY_FILE === undefined)) {
    throw new ConfigError('GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE go together');
  }
  // The SDK knows two forms and would look anything else up as a name in DNS.
  if (e.VIRTAX_API !== undefined && !/^(https:\/\/)?[A-Za-z0-9.-]+$/.test(e.VIRTAX_API)) {
    throw new ConfigError('VIRTAX_API is an address such as 10.0.0.5, or https:// and a name. The port is always the same and is left out');
  }
  const people = (name: 'MIDSTEP_OWNER_GITHUB_IDS' | 'MIDSTEP_GUEST_GITHUB_IDS') =>
    (e[name] ?? '')
      .split(',')
      .filter((part) => part.trim() !== '')
      .map((part) => {
        if (!/^\s*\d+\s*$/.test(part)) throw new ConfigError(`${name} is a comma-separated list of numeric user ids`);
        return Number(part);
      });
  const ownerIds = people('MIDSTEP_OWNER_GITHUB_IDS');
  if (e.GITHUB_OAUTH_CLIENT_ID !== undefined && ownerIds.length === 0) {
    throw new ConfigError('sign-in is configured but MIDSTEP_OWNER_GITHUB_IDS names nobody who may use it');
  }
  return {
    production: e.NODE_ENV === 'production',
    host: e.MIDSTEP_HOST,
    port: e.MIDSTEP_PORT,
    publicOrigin: origin.origin,
    database: e.MIDSTEP_DATABASE,
    webDist: e.MIDSTEP_WEB_DIST,
    resultsDir: e.MIDSTEP_RESULTS_DIR,
    logLevel: e.MIDSTEP_LOG_LEVEL,
    trustProxy: e.MIDSTEP_TRUST_PROXY,
    infra: infrastructure(e),
    brokerSecret: e.MIDSTEP_BROKER_SECRET ?? null,
    github: {
      webhookSecret: e.GITHUB_WEBHOOK_SECRET ?? null,
      app:
        e.GITHUB_APP_ID !== undefined && e.GITHUB_APP_PRIVATE_KEY_FILE !== undefined
          ? { id: e.GITHUB_APP_ID, privateKeyFile: e.GITHUB_APP_PRIVATE_KEY_FILE }
          : null,
      oauth:
        e.GITHUB_OAUTH_CLIENT_ID !== undefined && e.GITHUB_OAUTH_CLIENT_SECRET !== undefined
          ? { clientId: e.GITHUB_OAUTH_CLIENT_ID, clientSecret: e.GITHUB_OAUTH_CLIENT_SECRET }
          : null,
      ownerIds,
      guestIds: people('MIDSTEP_GUEST_GITHUB_IDS'),
    },
    localLogin: e.MIDSTEP_LOCAL_LOGIN,
    liveJob: e.MIDSTEP_LIVE_JOB ?? null,
    jobNetwork: e.MIDSTEP_JOB_NETWORK,
    limits: {
      machines: e.MIDSTEP_MAX_MACHINES,
      originals: e.MIDSTEP_MAX_ORIGINALS,
      cpus: e.MIDSTEP_MAX_CPUS,
      memoryMiB: e.MIDSTEP_MAX_MEMORY_MIB,
      points: e.MIDSTEP_MAX_POINTS,
      guest: { cpus: e.MIDSTEP_GUEST_CPUS, memoryMiB: e.MIDSTEP_GUEST_MEMORY_MIB },
      jobTtlMs: e.MIDSTEP_JOB_TTL_MINUTES * 60_000,
      queueTtlMs: e.MIDSTEP_QUEUE_TTL_MINUTES * 60_000,
      sessionTtlMs: e.MIDSTEP_SESSION_TTL_MINUTES * 60_000,
      replayTimeoutMs: e.MIDSTEP_REPLAY_TIMEOUT_SECONDS * 1000,
      captureDeadlineMs: e.MIDSTEP_CAPTURE_DEADLINE_SECONDS * 1000,
    },
  };
}

/**
 * The infrastructure lock. Finding credentials in the environment is not permission to use them: the owner has to
 * approve, and has to name the endpoint they approved, so an approval for one cluster cannot reach another.
 */
function infrastructure(e: z.infer<typeof schema>): InfraConfig {
  const locked = (code: string, message: string): InfraConfig => ({ state: 'locked', code, message, namespace: e.MIDSTEP_NAMESPACE });
  if (!e.LIVE_INFRA_APPROVED) return locked('infra_not_approved', 'No virtax cluster has been approved for this installation.');
  if (e.VIRTAX_API === undefined || e.VIRTAX_API_KEY === undefined) {
    return locked('infra_not_configured', 'A cluster was approved, but its address or API key is not set.');
  }
  if (e.LIVE_INFRA_TARGET !== e.VIRTAX_API) {
    return locked('infra_target_mismatch', 'The approved cluster is not the one this installation points at.');
  }
  return {
    state: 'approved',
    endpoint: e.VIRTAX_API,
    apiKey: e.VIRTAX_API_KEY,
    namespace: e.MIDSTEP_NAMESPACE,
    runnerImage: e.MIDSTEP_RUNNER_IMAGE ?? null,
  };
}
