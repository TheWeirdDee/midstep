import type { JobDetail, ProbeResult, SessionView, StepView } from '@midstep/contract';
import { isTerminal } from '@midstep/contract/states';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { send, useAction, useLoad, useNow } from '../api.ts';
import { duration, githubUrl, reason } from '../format.ts';
import { closed, standing, usable } from '../points.ts';
import { useBlocker, useOwner, useStatus } from '../session.tsx';
import { Terminal } from './terminal.tsx';
import { Action, Confirm, Countdown, Demo, Loading, Output, Page, Problem, Standings, State, Time } from '../ui.tsx';
import { stepName } from './run.tsx';

const failurePoint = (step: StepView) => step.points.find((p) => p.role === 'failure');
const pointBefore = (step: StepView) => step.points.find((p) => p.role === 'pre');

export default function Inspect() {
  const { jobId } = useParams();
  const [query, setQuery] = useSearchParams();
  const run = useLoad<JobDetail>(`/api/jobs/${jobId}`, () => 20_000);
  // A link names the session. Without one, the page goes back to a session that is still open.
  const chosen = query.get('session') ?? run.data?.sessions.find((s) => !isTerminal('session', s.state))?.id ?? null;
  const failed = run.data?.steps.filter((s) => failurePoint(s) !== undefined) ?? [];
  const from = run.data?.sessions.find((s) => s.id === chosen)?.pointId;
  const step = failed.find((s) => failurePoint(s)?.id === from) ?? failed.find((s) => s.id === query.get('step')) ?? failed.at(-1);
  const open = (id: string) => {
    setQuery({ session: id }, { replace: true });
    run.reload();
  };
  return (
    <Page title="The failed machine" tab="Failed machine" above={<Link to={`/app/runs/${jobId}`}>{run.data?.job.name ?? 'The run'}</Link>}>
      {run.loading && <Loading what="the run" />}
      {run.error !== null && <Problem error={run.error} retry={run.reload} />}
      {run.data !== null && step !== undefined && <Original run={run.data} step={step} />}
      {run.data !== null &&
        (chosen !== null ? (
          <Session key={chosen} id={chosen} run={run.data} step={step} onOpen={open} reloadRun={run.reload} />
        ) : step === undefined ? (
          <p className="notice">No covered step of this run has a point after it, so there is no failed machine to open.</p>
        ) : (
          <section aria-labelledby="open" className="opening">
            <h2 id="open">Open a copy of it</h2>
            <p>
              A new machine starts from the point after the step, with the processes, the database and the files as they were. It has no
              network. It is deleted when you end it or when its time is up.
            </p>
            <OpenCopy run={run.data} step={step} label="Open the failed machine" onOpen={open} reload={run.reload} />
          </section>
        ))}
      {run.data !== null && step !== undefined && <Onward run={run.data} step={step} />}
      {run.data !== null && <Before run={run.data} current={chosen} />}
    </Page>
  );
}

/**
 * Where to go from here. It stays in place whatever becomes of the copy: the points outlive it, and the step can be run
 * again from the one before it. A way that is closed says why.
 */
function Onward({ run, step }: { run: JobDetail; step: StepView }) {
  const off = useBlocker('replay');
  const [before, after] = [pointBefore(step), failurePoint(step)];
  const now = useNow([before?.expiresAt, after?.expiresAt]);
  const base = `/app/runs/${run.job.id}`;
  const github = githubUrl(run.job.runUrl);
  const none = !usable(before, now) && !usable(after, now);
  return (
    <section aria-labelledby="onward">
      <h2 id="onward">Go on from here</h2>
      <div className="does">
        <Action to={`${base}/replays?step=${step.id}`} blocked={off ?? closed(before, now, 'There is no point before this step.')}>
          Run this step again
        </Action>
        <Link className="button" to={base}>
          Back to the run
        </Link>
        {github !== null && (
          <a className="button" href={github} rel="noreferrer">
            Run on GitHub
          </a>
        )}
      </div>
      <dl className="facts kept-points">
        {(
          [
            ['Point before the step', 'To run the step again', before],
            ['Point after the step', 'To open the failed machine', after],
          ] as const
        ).map(([title, use, p]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>
              <Standings is={standing(p, now)} />
              <span className="muted">
                {usable(p, now) && p?.expiresAt != null ? (
                  <>
                    {use}. Deleted in <Countdown until={p.expiresAt} />, at <Time iso={p.expiresAt} date />
                  </>
                ) : (
                  closed(p, now, 'The job kept none.')
                )}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      {none && (
        <p className="muted">
          Nothing can be started from this run any more. Its record stays, and a new run of the workflow makes new points.
        </p>
      )}
    </section>
  );
}

/** Copies that were opened from this run earlier. */
function Before({ run, current }: { run: JobDetail; current: string | null }) {
  const others = run.sessions.filter((session) => session.id !== current);
  if (others.length === 0) return null;
  return (
    <section aria-labelledby="earlier" className="earlier">
      <h2 id="earlier">Copies opened before</h2>
      <ul className="list">
        {others.map((session) => (
          <li key={session.id}>
            <Time iso={session.createdAt} date /> <State of="session" is={session.state} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What happened on GitHub. Nothing on this page can change it, so it stays in sight. */
function Original({ run: { job }, step }: { run: JobDetail; step: StepView }) {
  return (
    <dl className="facts original">
      <div>
        <dt>Step that failed</dt>
        <dd>
          {stepName(step)} {job.demo && <Demo />}
        </dd>
      </div>
      <div>
        <dt>In the original job</dt>
        <dd>
          <State of="step" is={step.state} />
          {step.exitCode !== null && <span className="mono">exit {step.exitCode}</span>}
          {step.durationMs !== null && <span className="mono muted">{duration(step.durationMs)}</span>}
        </dd>
      </div>
      <div>
        <dt>The original job</dt>
        <dd>
          <State of="job" is={job.state} />
          <span className="muted">Nothing here changes it</span>
        </dd>
      </div>
    </dl>
  );
}

/** Starts a copy, or says why none can be started. What the page knew may be old, so a refusal makes it ask again. */
function OpenCopy({
  run,
  step,
  label,
  onOpen,
  reload,
}: {
  run: JobDetail;
  step: StepView;
  label: string;
  onOpen: (id: string) => void;
  reload: () => void;
}) {
  const { me } = useOwner();
  const { busy, error, run: act } = useAction(reload);
  const off = useBlocker('inspect');
  const [key] = useState(() => crypto.randomUUID());
  const why = useId();
  const point = failurePoint(step);
  const now = useNow([point?.expiresAt]);
  const blocked = off ?? closed(point, now, 'There is no point after this step.');
  return (
    <>
      {error !== null && <Problem error={error} />}
      <div className="does">
        <button
          type="button"
          className="first"
          disabled={busy || blocked !== null}
          aria-describedby={why}
          onClick={() =>
            act(async () => {
              const path = `/api/jobs/${run.job.id}/steps/${step.id}/inspect`;
              onOpen((await send<SessionView>(me.csrfToken, 'POST', path, undefined, key)).id);
            })
          }
        >
          {busy ? 'Asking…' : label}
        </button>
        <span id={why} className="muted">
          {blocked ?? (
            <>
              {point?.expiresAt != null && (
                <>
                  The point is deleted in <Countdown until={point.expiresAt} />.
                </>
              )}
            </>
          )}
        </span>
      </div>
    </>
  );
}

/** From here on the page warns that the copy is about to go. */
const SOON_MS = 2 * 60_000;
const PACE: Partial<Record<SessionView['state'], number>> = { queued: 1_500, opening: 1_000, closing: 1_000, ready: 5_000 };

function Session({
  id,
  run,
  step,
  onOpen,
  reloadRun,
}: {
  id: string;
  run: JobDetail;
  step: StepView | undefined;
  onOpen: (id: string) => void;
  reloadRun: () => void;
}) {
  const { me } = useOwner();
  const {
    data: session,
    error,
    loading,
    reload,
  } = useLoad<SessionView>(`/api/sessions/${id}`, (s) => (s === null ? 3_000 : (PACE[s.state] ?? null)));
  const { busy, error: failed, run: act } = useAction(reload);
  const terminalOff = useBlocker('terminal');
  const over = session !== null && isTerminal('session', session.state);
  // The point may have ended while the copy was open, and the button below depends on it.
  useEffect(() => {
    if (over) reloadRun();
  }, [over, reloadRun]);
  const again = step !== undefined && <OpenCopy run={run} step={step} label="Open another copy" onOpen={onOpen} reload={reloadRun} />;
  if (session === null) {
    return (
      <>
        {loading && <Loading what="the session" />}
        {error !== null && <Problem error={error} retry={reload} />}
        {error?.status === 404 && again}
      </>
    );
  }
  return (
    <>
      {error !== null && <Problem error={error} retry={reload} />}
      {failed !== null && <Problem error={failed} />}
      <div className="standing">
        <p role="status">
          <State of="session" is={session.state} />
          {session.errorCode !== null && <> {reason(session.errorCode)}</>}
          {session.state === 'queued' && <> It opens when another machine has ended.</>}
          {session.state === 'closing' && <> The copy, its disk and its network are being deleted.</>}
          {over && session.errorCode === null && session.state !== 'canceled' && (
            <> The copy, its disk and its network are deleted. The points of the step are not touched by that.</>
          )}
        </p>
        {session.state === 'ready' && <TimeLeft until={session.expiresAt} />}
        {session.state === 'ready' && <Isolation />}
        {['queued', 'opening', 'ready'].includes(session.state) && (
          <Confirm
            label="Delete this copy"
            question="Delete this machine and what was done in it? The points stay."
            yes="Delete it"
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
      </div>
      {session.state === 'ready' && (
        <div className="bench">
          <Probes session={session} reload={reload} />
          <section aria-labelledby="terminal">
            <h2 id="terminal">Terminal</h2>
            {terminalOff === null ? <Terminal sessionId={id} demo={run.job.demo} gone={reload} /> : <p className="notice">{terminalOff}</p>}
          </section>
        </div>
      )}
      {over && again}
    </>
  );
}

function TimeLeft({ until }: { until: string }) {
  const end = Date.parse(until);
  const soon = useNow([new Date(end - SOON_MS).toISOString()]) >= end - SOON_MS;
  return (
    <p className={soon ? 'bad' : undefined} role={soon ? 'alert' : undefined}>
      Time left: <Countdown until={until} />
      {soon && '. Then the copy is deleted, with what was done in it.'}
    </p>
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

function Probes({ session, reload }: { session: SessionView; reload: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction(reload);
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const output = useRef<HTMLPreElement>(null);
  const title = session.probes.find((p) => p.key === result?.probe)?.title;
  const ask = useCallback(
    (probe: string, then?: () => void) =>
      run(async () => {
        setAsked(probe);
        setResult(await send<ProbeResult>(me.csrfToken, 'POST', `/api/sessions/${session.id}/probe`, { probe }));
        then?.();
      }),
    [run, me.csrfToken, session.id],
  );
  // The first question is asked without a click. Somebody who opens a failed machine wants to see what is in it.
  const first = session.probes[0]?.key;
  useEffect(() => {
    if (first !== undefined) ask(first);
  }, [first, ask]);
  return (
    <section aria-labelledby="look">
      <h2 id="look">Look around</h2>
      <p className="muted">Each of these runs one fixed, read-only command in the copy.</p>
      <div className="probes">
        <ul>
          {session.probes.map((probe) => (
            <li key={probe.key}>
              <button
                type="button"
                aria-pressed={result?.probe === probe.key}
                disabled={busy}
                onClick={() => ask(probe.key, () => output.current?.focus())}
              >
                {busy && asked === probe.key ? 'Asking…' : probe.title}
              </button>
            </li>
          ))}
        </ul>
        <div className="answer" aria-live="polite">
          {error !== null && <Problem error={error} />}
          {result === null && error === null && <Loading what="the answer" />}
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
