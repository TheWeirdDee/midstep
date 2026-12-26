import type { JobDetail, ProbeResult, SessionView } from '@midstep/contract';
import { isTerminal } from '@midstep/contract/states';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { countdown, duration, reason } from '../format.ts';
import { useBlocker, useOwner, useStatus } from '../session.tsx';
import { Terminal } from '../terminal.tsx';
import { Confirm, Loading, Output, Page, Problem, State, Time } from '../ui.tsx';
import { stepName } from './run.tsx';

export default function Inspect() {
  const { jobId } = useParams();
  const [query, setQuery] = useSearchParams();
  const run = useLoad<JobDetail>(`/api/jobs/${jobId}`);
  // A link names the session. Without one, the page goes back to a session that is still open.
  const chosen = query.get('session') ?? run.data?.sessions.find((s) => !isTerminal('session', s.state))?.id ?? null;
  return (
    <Page title="The failed machine" tab="Failed machine">
      <p>
        <Link to={`/app/runs/${jobId}`}>Back to the run</Link>
      </p>
      {run.loading && <Loading what="the run" />}
      {run.error !== null && <Problem error={run.error} retry={run.reload} />}
      {run.data !== null &&
        (chosen === null ? (
          <Open run={run.data} step={query.get('step')} onOpen={(id) => setQuery({ session: id }, { replace: true })} />
        ) : (
          <Session
            key={chosen}
            id={chosen}
            again={() => setQuery({ step: query.get('step') ?? '' }, { replace: true })}
            reloadRun={run.reload}
          />
        ))}
    </Page>
  );
}

function Open({ run, step: wanted, onOpen }: { run: JobDetail; step: string | null; onOpen: (id: string) => void }) {
  const { me } = useOwner();
  const { busy, error, run: act } = useAction();
  const off = useBlocker('inspect');
  const [key] = useState(() => crypto.randomUUID());
  const failed = run.steps.filter((s) => s.points.some((p) => p.role === 'failure'));
  const step = failed.find((s) => s.id === wanted) ?? failed.at(-1);
  if (step === undefined) {
    return <p className="notice">No covered step of this run has a point after it, so there is no failed machine to open.</p>;
  }
  const blocked = off ?? step.points.find((p) => p.role === 'failure')?.unusableReason ?? null;
  return (
    <>
      <p>
        Starts a copy of the machine as it was when “{stepName(step)}” failed. The copy has no network. It is deleted when you end it or
        when its time is up.
      </p>
      {blocked !== null && <p className="notice">{blocked}</p>}
      {error !== null && <Problem error={error} />}
      <button
        type="button"
        disabled={busy || blocked !== null}
        onClick={() =>
          act(async () => {
            const session = await send<SessionView>(
              me.csrfToken,
              'POST',
              `/api/jobs/${run.job.id}/steps/${step.id}/inspect`,
              undefined,
              key,
            );
            onOpen(session.id);
          })
        }
      >
        {busy ? 'Asking…' : 'Open the failed machine'}
      </button>
    </>
  );
}

const PACE: Partial<Record<SessionView['state'], number>> = { queued: 1_500, opening: 1_000, closing: 1_000, ready: 5_000 };

function Session({ id, again, reloadRun }: { id: string; again: () => void; reloadRun: () => void }) {
  const { me } = useOwner();
  const {
    data: session,
    error,
    loading,
    reload,
  } = useLoad<SessionView>(`/api/sessions/${id}`, (s) => (s === null ? 3_000 : (PACE[s.state] ?? null)));
  const { busy, error: failed, run: act } = useAction();
  const terminalOff = useBlocker('terminal');
  if (session === null) {
    return (
      <>
        {loading && <Loading what="the session" />}
        {error !== null && <Problem error={error} retry={reload} />}
      </>
    );
  }
  const over = isTerminal('session', session.state);
  return (
    <>
      {error !== null && <Problem error={error} retry={reload} />}
      <p role="status">
        <State of="session" is={session.state} />
        {session.errorCode !== null && <> {reason(session.errorCode)}</>}
        {session.state === 'queued' && <> It opens when another machine has ended.</>}
        {session.state === 'closing' && <> The copy is being deleted.</>}
      </p>
      {failed !== null && <Problem error={failed} />}
      {session.state === 'ready' && (
        <>
          <p>
            Time left: <Countdown until={session.expiresAt} />
          </p>
          <Isolation />
        </>
      )}
      {['queued', 'opening', 'ready'].includes(session.state) && (
        <Confirm
          label="End the session"
          question="Delete this copy? The point stays."
          yes="Delete the copy"
          no="Keep it open"
          busy={busy}
          onYes={() =>
            act(async () => {
              await send(me.csrfToken, 'POST', `/api/sessions/${id}/close`);
              reload();
            })
          }
        />
      )}
      {session.state === 'ready' && (
        <>
          <Probes session={session} />
          <section aria-labelledby="terminal">
            <h2 id="terminal">Terminal</h2>
            {terminalOff === null ? <Terminal sessionId={id} /> : <p className="notice">{terminalOff}</p>}
          </section>
        </>
      )}
      {over && (
        <button
          type="button"
          onClick={() => {
            reloadRun();
            again();
          }}
        >
          Open another copy
        </button>
      )}
    </>
  );
}

function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <time className="mono" dateTime={until}>
      {countdown(until, now)}
    </time>
  );
}

/** What the claim "no network" rests on, for the cluster this copy runs on. */
function Isolation() {
  const { data } = useStatus();
  const proof = data?.capabilities.find((c) => c.key === 'fork.isolation');
  if (proof === undefined) return null;
  return (
    <p className="muted">
      This copy cannot send anything out.{' '}
      {proof.status === 'live_verified' && proof.checkedAt !== null && (
        <>
          Tested on virtax <span className="mono">{proof.build}</span> at <Time iso={proof.checkedAt} date />.
        </>
      )}
    </p>
  );
}

function Probes({ session }: { session: SessionView }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction();
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const output = useRef<HTMLPreElement>(null);
  const title = session.probes.find((p) => p.key === result?.probe)?.title;
  return (
    <section aria-labelledby="look">
      <h2 id="look">Look around</h2>
      <p>Each of these runs one fixed, read-only command in the copy.</p>
      <div className="probes">
        <ul>
          {session.probes.map((probe) => (
            <li key={probe.key}>
              <button
                type="button"
                aria-pressed={result?.probe === probe.key}
                disabled={busy}
                onClick={() => {
                  setAsked(probe.key);
                  run(async () => {
                    setResult(await send<ProbeResult>(me.csrfToken, 'POST', `/api/sessions/${session.id}/probe`, { probe: probe.key }));
                    output.current?.focus();
                  });
                }}
              >
                {busy && asked === probe.key ? 'Asking…' : probe.title}
              </button>
            </li>
          ))}
        </ul>
        <div aria-live="polite">
          {error !== null && <Problem error={error} />}
          {result !== null && (
            <>
              <Output box={output} label={title ?? 'Output'}>
                {result.output === '' ? '(no output)' : result.output}
              </Output>
              <p className="muted">
                Exit {result.exitCode}, {duration(result.durationMs)}
                {result.truncated && '. The output was longer and has been cut'}
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
