import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { safeEqual } from '../domain/core.ts';

/** GitHub signs the exact bytes it sent, so this takes the raw body and never a re-serialised one. */
export function verifySignature(secret: string, rawBody: Uint8Array, header: string | undefined): boolean {
  if (header === undefined || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  return safeEqual(header, `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
}

const common = {
  repository: z.object({ id: z.number().int(), full_name: z.string().max(200) }),
  installation: z.object({ id: z.number().int() }).optional(),
  sender: z.object({ id: z.number().int() }),
};

const githubTime = z.string().max(40).nullable().optional();
export const workflowJob = z.object({
  id: z.number().int(),
  run_id: z.number().int(),
  run_attempt: z.number().int().default(1),
  name: z.string().max(500),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/),
  head_branch: z.string().max(300).nullable(),
  html_url: z.string().max(500).nullable(),
  labels: z.array(z.string().max(200)).max(100),
  runner_id: z.number().int().nullable(),
  runner_name: z.string().max(200).nullable(),
  conclusion: z.string().max(40).nullable(),
  steps: z
    .array(
      z.object({
        number: z.number().int(),
        name: z.string().max(500),
        status: z.string().max(40),
        conclusion: z.string().max(40).nullable(),
        started_at: githubTime,
        completed_at: githubTime,
      }),
    )
    .max(1000)
    .default([]),
});
export type WorkflowJob = z.infer<typeof workflowJob>;

const workflowJobEvent = z.object({
  action: z.enum(['queued', 'waiting', 'in_progress', 'completed']),
  workflow_job: workflowJob,
  ...common,
});
export type WorkflowJobEvent = z.infer<typeof workflowJobEvent>;

const checkRunEvent = z.object({
  action: z.string().max(40),
  check_run: z.object({ id: z.number().int(), external_id: z.string().max(100).nullable() }),
  requested_action: z.object({ identifier: z.string().max(40) }).optional(),
  ...common,
});
export type CheckRunEvent = z.infer<typeof checkRunEvent>;

/** The App was installed, removed or suspended. GitHub sends these two to every App, whether or not it asked for them. */
const installationEvent = z.object({
  action: z.string().max(60),
  installation: z.object({ id: z.number().int() }),
  sender: z.object({ id: z.number().int() }),
});
export type InstallationEvent = z.infer<typeof installationEvent>;
const installationRepositoriesEvent = installationEvent.extend({
  repositories_removed: z.array(z.object({ id: z.number().int() })).max(10_000),
});
export type InstallationRepositoriesEvent = z.infer<typeof installationRepositoriesEvent>;

const SCHEMAS = {
  workflow_job: workflowJobEvent,
  check_run: checkRunEvent,
  installation: installationEvent,
  installation_repositories: installationRepositoriesEvent,
} as const;

export type Delivery =
  | { readonly event: 'workflow_job'; readonly payload: WorkflowJobEvent }
  | { readonly event: 'check_run'; readonly payload: CheckRunEvent }
  | { readonly event: 'installation'; readonly payload: InstallationEvent }
  | { readonly event: 'installation_repositories'; readonly payload: InstallationRepositoriesEvent };

export type Parsed = Delivery | { readonly event: 'ping' } | { readonly unsupported: string } | { readonly malformed: true };

/** Keeps only the fields listed above. What is stored is this, not the body, so nothing unexpected is kept. */
export function parseDelivery(event: string, body: unknown): Parsed {
  if (event === 'ping') return { event };
  if (!Object.hasOwn(SCHEMAS, event)) return { unsupported: event.slice(0, 40) };
  const parsed = SCHEMAS[event as keyof typeof SCHEMAS].safeParse(body);
  if (!parsed.success) return { malformed: true };
  return { event, payload: parsed.data } as Delivery;
}
