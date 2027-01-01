import type { ProbeResult } from '@midstep/contract';
import type { Limits } from '../config.ts';
import type { Db } from '../db/open.ts';
import type { Capabilities } from '../domain/capabilities.ts';
import { AppError, audit, measure, newId, notFound, randomToken, sha256, transition, VISITOR, type Clock } from '../domain/core.ts';
import type { PointRow, SessionRow } from '../domain/rows.ts';
import type { Ledger } from '../queue/ledger.ts';
import type { Shares } from '../queue/shares.ts';
import { unusable, type Retention } from '../retention/retention.ts';
import { providerCode, type VirtaxPort } from '../virtax/port.ts';
import { GUEST, type Forks } from './forks.ts';

/**
 * What an owner may look at. Each is a fixed command that is part of the runner image, so a request chooses one from
 * this list and contributes no text of its own.
 */
export const PROBES = {
  processes: 'Running processes and how long each has been up',
  step: 'The step: command, working directory, names of environment variables',
  workspace: 'Workspace status',
  sockets: 'Listening sockets and addresses',
} as const;
/** Two more that only mean something in a machine of the demo workflow, which starts what they ask about. */
export const DEMO_PROBES = {
  orders: 'Rows in Postgres, and since when it has been up',
  nonce: 'A value held only in memory',
} as const;
export type ProbeKey = keyof typeof PROBES | keyof typeof DEMO_PROBES;
const isProbe = (value: string): value is ProbeKey => Object.hasOwn(PROBES, value) || Object.hasOwn(DEMO_PROBES, value);

interface Deps {
  db: Db;
  port: VirtaxPort;
  forks: Forks;
  ledger: Ledger;
  shares: Shares;
  retention: Retention;
  capabilities: Capabilities;
  clock: Clock;
  limits: Limits;
}
/** A question to an open copy: one of the probes in the runner image, or a fixed command of ours. */
export type Question = { readonly title: string } & ({ readonly probe: ProbeKey } | { readonly command: readonly string[] });

const OPEN_MS = 60_000;
/** Visitors share two places, so a copy that one of them has walked away from goes sooner. */
const VISIT_MS = 5 * 60_000;
const TICKET_MS = 30_000;

export class Inspections {
  readonly #d: Deps;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(deps: Deps) {
    this.#d = deps;
  }

  request(input: { jobId: string; stepId: string; actor: string; key: string }): string {
    const { db, clock, capabilities, shares, limits } = this.#d;
    capabilities.require('inspect');
    return db
      .transaction((): string => {
        const before = db
          .prepare(
            `SELECT s.id, s.job_id, p.step_id FROM inspection_sessions s JOIN points p ON p.id = s.point_id
             WHERE s.actor_id = ? AND s.idempotency_key = ?`,
          )
          .get(input.actor, input.key) as { id: string; job_id: string; step_id: string } | undefined;
        if (before !== undefined) {
          const same = before.job_id === input.jobId && before.step_id === input.stepId;
          if (!same) throw new AppError(409, 'idempotency_mismatch', 'This key was already used for a different copy.');
          return before.id;
        }
        const point = db
          .prepare(`SELECT * FROM points WHERE step_id = ? AND job_id = ? AND role = 'failure'`)
          .get(input.stepId, input.jobId) as PointRow | undefined;
        if (point === undefined) throw new AppError(409, 'no_failure_point', 'This step has no failure point to inspect.');
        const blocked = unusable(point, clock.now());
        if (blocked !== null) throw new AppError(409, blocked.code, blocked.message);
        const { repo_id: repo } = db.prepare('SELECT repo_id FROM jobs WHERE id = ?').get(input.jobId) as { repo_id: string };
        const another = db
          .prepare(`SELECT 1 FROM inspection_sessions WHERE actor_id = ? AND state IN ('queued', 'opening', 'ready')`)
          .get(input.actor);
        if (another !== undefined && shares.ofGuests(repo)) {
          throw new AppError(409, 'one_copy', 'A guest can have one copy open at a time. Delete the other one first.');
        }
        const now = clock.now();
        const id = newId('ses');
        db.prepare(
          `INSERT INTO inspection_sessions (id, job_id, point_id, actor_id, idempotency_key, state, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
        ).run(id, input.jobId, point.id, input.actor, input.key, now, now + limits.sessionTtlMs);
        audit(db, clock, { actor: input.actor, action: 'inspect.open', target: id, outcome: 'allowed' });
        return id;
      })
      .immediate();
  }

  /** A copy waits for room as long as it may be open. Its own time starts when it opens. */
  startQueued(): void {
    const { db, ledger, shares, clock, limits } = this.#d;
    const waiting = db
      .prepare(
        `SELECT s.*, j.repo_id FROM inspection_sessions s JOIN jobs j ON j.id = s.job_id WHERE s.state = 'queued' ORDER BY s.created_at`,
      )
      .all() as (SessionRow & { repo_id: string })[];
    for (const session of shares.inTurn(waiting)) {
      if (!ledger.reserve(session.id, 'inspection', limits.sessionTtlMs + OPEN_MS + 60_000).admitted) break;
      transition(db, 'session', session.id, 'opening', { expires_at: clock.now() + OPEN_MS + this.#ttl(session) });
      const abort = new AbortController();
      const done = this.#open(session, abort).finally(() => this.#running.delete(session.id));
      this.#running.set(session.id, { abort, done });
    }
  }

  async #open(session: SessionRow, abort: AbortController): Promise<void> {
    const { db, clock, retention, forks } = this.#d;
    const began = clock.monotonic();
    try {
      const point = retention.lease(session.point_id, session.id, OPEN_MS * 2);
      const { machine } = await forks.open(session.id, point, AbortSignal.any([abort.signal, AbortSignal.timeout(OPEN_MS)]));
      if (this.#get(session.id).state !== 'opening') return;
      transition(db, 'session', session.id, 'ready', { machine_id: machine, expires_at: clock.now() + this.#ttl(session) });
      measure(db, clock, { metric: 'inspect_launch_ms', subject: session.id, value: Math.round(clock.monotonic() - began) });
    } catch (error) {
      const code = error instanceof AppError ? error.code : providerCode(error);
      measure(db, clock, { metric: 'inspect_launch_ms', subject: session.id, failure: code });
      if (this.#get(session.id).state === 'opening') this.#close(session.id, 'failed', code);
    } finally {
      retention.unlease(session.id);
      if (this.#get(session.id).state !== 'ready') forks.close(session.id);
    }
  }

  close(sessionId: string, actor: string): void {
    const session = this.#get(sessionId);
    if (session.state === 'queued') {
      transition(this.#d.db, 'session', sessionId, 'canceled', { finished_at: this.#d.clock.now() });
    } else if (session.state === 'opening' || session.state === 'ready') {
      this.#close(sessionId, 'closed', null);
    }
    audit(this.#d.db, this.#d.clock, { actor, action: 'inspect.close', target: sessionId, outcome: 'allowed' });
  }

  /** Ends what ran out of time, and settles a closing session once its machine is really gone. */
  settle(isGone: (holder: string) => boolean): void {
    const { db, clock } = this.#d;
    const now = clock.now();
    for (const s of db
      .prepare(`SELECT * FROM inspection_sessions WHERE state IN ('queued', 'opening', 'ready', 'closing')`)
      .all() as SessionRow[]) {
      if (s.state === 'closing') {
        if (isGone(s.id)) transition(db, 'session', s.id, s.closing_as ?? 'closed', { finished_at: now });
      } else if (s.expires_at <= now) {
        if (s.state === 'queued') transition(db, 'session', s.id, 'expired', { finished_at: now });
        else this.#close(s.id, 'expired', null);
      }
    }
  }

  recover(): void {
    for (const s of this.#d.db.prepare(`SELECT * FROM inspection_sessions WHERE state = 'opening'`).all() as SessionRow[]) {
      this.#close(s.id, 'failed', 'controller_restarted');
    }
  }

  isOpen(sessionId: string): boolean {
    const session = this.#get(sessionId);
    return session.state === 'ready' && session.expires_at > this.#d.clock.now();
  }

  isActive(sessionId: string): boolean {
    return this.#running.has(sessionId);
  }

  async idle(): Promise<void> {
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  abortAll(): void {
    for (const { abort } of this.#running.values()) abort.abort();
  }

  #ttl(session: SessionRow): number {
    const { sessionTtlMs } = this.#d.limits;
    return session.actor_id === VISITOR ? Math.min(VISIT_MS, sessionTtlMs) : sessionTtlMs;
  }

  async probe(sessionId: string, probe: string, actor: string): Promise<ProbeResult> {
    this.#ready(sessionId);
    if (!isProbe(probe)) throw new AppError(400, 'unknown_probe', 'That is not something this session can show.');
    return this.ask(sessionId, probe, { title: '', probe }, actor);
  }

  async ask(sessionId: string, key: string, question: Question, actor: string): Promise<ProbeResult> {
    const { db, clock, port } = this.#d;
    const session = this.#ready(sessionId);
    const began = clock.monotonic();
    const result = await port.exec(session.machine_id, 'probe' in question ? [GUEST.probe, question.probe] : question.command, {
      timeoutMs: 15_000,
      user: 'probe' in question ? 'root' : 'runner',
      maxOutputBytes: 32 * 1024,
    });
    audit(db, clock, { actor, action: 'inspect.probe', target: sessionId, outcome: 'allowed', detail: key });
    return {
      probe: key,
      exitCode: result.code,
      output: printable(new TextDecoder().decode(result.stdout)),
      truncated: result.truncated,
      durationMs: Math.round(clock.monotonic() - began),
    };
  }

  /** A ticket opens one terminal, once, within half a minute, for the person it was given to. */
  issueTicket(sessionId: string, userId: string): { ticket: string; expiresAt: number } {
    const { db, clock, capabilities } = this.#d;
    capabilities.require('terminal');
    this.#ready(sessionId);
    const ticket = randomToken();
    const expiresAt = clock.now() + TICKET_MS;
    db.prepare('INSERT INTO terminal_tickets (ticket_hash, session_id, user_id, expires_at) VALUES (?, ?, ?, ?)').run(
      sha256(ticket),
      sessionId,
      userId,
      expiresAt,
    );
    audit(db, clock, { actor: userId, action: 'terminal.ticket', target: sessionId, outcome: 'allowed' });
    return { ticket, expiresAt };
  }

  redeemTicket(ticket: string, sessionId: string, userId: string): SessionRow & { machine_id: string } {
    const { db, clock, capabilities } = this.#d;
    capabilities.require('terminal');
    const used = db
      .prepare(
        `UPDATE terminal_tickets SET used_at = ? WHERE ticket_hash = ? AND session_id = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .run(clock.now(), sha256(ticket), sessionId, userId, clock.now());
    if (used.changes !== 1) throw new AppError(403, 'ticket_refused', 'This terminal ticket is not valid.');
    return this.#ready(sessionId);
  }

  #ready(id: string): SessionRow & { machine_id: string } {
    const session = this.#get(id);
    if (session.state !== 'ready' || session.machine_id === null || session.expires_at <= this.#d.clock.now()) {
      throw new AppError(409, 'session_not_ready', 'This session is not open.');
    }
    return { ...session, machine_id: session.machine_id };
  }

  #close(id: string, as: 'closed' | 'expired' | 'failed', code: string | null): void {
    transition(this.#d.db, 'session', id, 'closing', { closing_as: as, error_code: code });
    this.#running.get(id)?.abort.abort();
    this.#d.retention.unlease(id);
    this.#d.forks.close(id);
  }

  #get(id: string): SessionRow {
    const row = this.#d.db.prepare('SELECT * FROM inspection_sessions WHERE id = ?').get(id) as SessionRow | undefined;
    if (row === undefined) throw notFound('The session');
    return row;
  }
}

/** Output comes from inside a captured job. Control characters go, so it cannot drive the reader's terminal. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}
