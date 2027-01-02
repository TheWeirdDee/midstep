import type { LiveCopy, LiveReplay, LiveView, ProbeResult } from '@midstep/contract';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { duration, githubUrl, reason, short } from '../format.ts';
import { Countdown, Diff, Loading, Mark, Output, Page, Problem, State, Time } from '../ui.tsx';

type Job = NonNullable<LiveView['job']>;
const OPENING: readonly LiveCopy['state'][] = ['queued', 'opening'];

/** The one part of the site that is not a recording: copies of one failed machine, for whoever wants one. */
export default function Live() {
  const { data, error, loading, reload } = useLoad<LiveView>('/api/live');
  const job = data?.job ?? null;
  return (
    <Page
      title="Open a failed machine"
      lead="A real GitHub job failed, and its machine was deleted. Start a copy of it here, as it was at that moment, and run the failed step again. This is live, and you need no account."
    >
      {loading && <Loading what="the failed job" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && job === null && (
        <div className="notice">
          <p>
            <strong>No failed machine is open here just now.</strong>
          </p>
          <p>
            <Link to="/walkthrough">The recorded walkthrough</Link> shows the same with a job that was recorded earlier. On your own server,{' '}
            <Link to="/docs/security">an owner chooses</Link> whether visitors can open one.
          </p>
        </div>
      )}
      {job !== null && (
        <>
          <Failed job={job} />
          <Machine job={job} />
          <Again job={job} />
          <section aria-labelledby="limits" className="aside">
            <header>
              <h2 id="limits">What you cannot do here</h2>
            </header>
            <p className="muted">
              There is no terminal and no free text, because this page is open to everybody. The questions are fixed commands. A copy has no
              network, lasts five minutes, and is then deleted. Visitors share two open copies. Whoever connects a repository gets a
              terminal and more time, after signing in. <Link to="/docs/security">How this is kept apart</Link>
            </p>
          </section>
        </>
      )}
    </Page>
  );
}

function Failed({ job }: { job: Job }) {
  const url = githubUrl(job.runUrl);
  return (
    <section aria-labelledby="failed">
      <h2 id="failed">What failed</h2>
      <dl className="claims">
        <div>
          <dt>Repository</dt>
          <dd>
            <a href={`https://github.com/${job.repo}`} rel="noreferrer">
              {job.repo}
            </a>
            {job.headSha !== null && (
              <>
                , commit <span className="mono">{short(job.headSha)}</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Step</dt>
          <dd>
            {job.step ?? 'Not named'}, exit code {job.exitCode ?? 'not known'}
          </dd>
        </div>
        <div>
          <dt>The job ran</dt>
          <dd>
            {job.startedAt !== null && <Time iso={job.startedAt} date />}
            {job.finishedAt !== null && (
              <>
                {' '}
                to <Time iso={job.finishedAt} />
              </>
            )}
            {url !== null && (
              <>
                {'. '}
                <a href={url} rel="noreferrer">
                  The job on GitHub
                </a>
              </>
            )}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function Machine({ job }: { job: Job }) {
  const [id, setId] = useState<string | null>(null);
  const [answer, setAnswer] = useState<{ title: string; result: ProbeResult } | null>(null);
  const [took, setTook] = useState<number | null>(null);
  const pressed = useRef(0);
  const copy = useLoad<LiveCopy>(id === null ? null : `/api/live/copies/${id}`, (data) =>
    data === null || OPENING.includes(data.state) ? 300 : data.state === 'ready' ? 5000 : null,
  );
  const start = useAction();
  const ask = useAction(copy.reload);
  const state = copy.data?.state ?? null;
  const ready = state === 'ready';
  const opening = id !== null && (state === null || OPENING.includes(state));
  useEffect(() => {
    if (ready) setTook((before) => before ?? performance.now() - pressed.current);
  }, [ready]);
  const open = () =>
    start.run(async () => {
      pressed.current = performance.now();
      const { id: made } = await send<LiveCopy>('', 'POST', '/api/live/copies');
      setTook(null);
      setAnswer(null);
      setId(made);
    });
  const question = (key: string, title: string) =>
    ask.run(async () => setAnswer({ title, result: await send<ProbeResult>('', 'POST', `/api/live/copies/${id}/ask`, { probe: key }) }));
  const close = () =>
    ask.run(async () => {
      await send('', 'POST', `/api/live/copies/${id}/close`);
      copy.reload();
    });
  return (
    <section aria-labelledby="machine">
      <h2 id="machine">Look into the machine</h2>
      <p>
        The copy starts from the point that was taken after the step had failed. What was running then is running again, and not started
        anew. The state is the same, and the timing is not: a copy is slower at first, which can change how a race ends.{' '}
        <Link to="/report#copies">What we measured</Link>
      </p>
      <div className="live">
        {!ready && !opening && (
          <button type="button" className="first" disabled={start.busy} onClick={open}>
            {id === null ? 'Open the failed machine' : 'Open another copy'}
          </button>
        )}
        <p role="status">
          {(start.busy || opening) && 'Starting a copy of the machine…'}
          {ready && (
            <>
              <Mark tone="good">Open</Mark> {took !== null && `${(took / 1000).toFixed(1)} seconds after you pressed. `}
              Deleted in <Countdown until={copy.data!.expiresAt} />.
            </>
          )}
          {state !== null &&
            !ready &&
            !opening &&
            (state === 'failed' ? `No copy was opened. ${reason(copy.data!.errorCode)}` : 'That copy is deleted.')}
        </p>
        {start.error !== null && <Problem error={start.error} />}
        {copy.error !== null && <Problem error={copy.error} retry={copy.reload} />}
        {ready && (
          <div className="probes">
            <ul>
              {job.questions.map(({ key, title }) => (
                <li key={key}>
                  <button
                    type="button"
                    aria-pressed={answer?.result.probe === key}
                    disabled={ask.busy}
                    onClick={() => question(key, title)}
                  >
                    {title}
                  </button>
                </li>
              ))}
              <li>
                <button type="button" disabled={ask.busy} onClick={close}>
                  Delete this copy
                </button>
              </li>
            </ul>
            <div className="answer" aria-live="polite">
              {ask.error !== null && <Problem error={ask.error} />}
              {answer === null ? (
                <p className="muted">Choose a question. The machine answers it, not a recording.</p>
              ) : (
                <Output label={answer.title}>{answer.result.output}</Output>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function Again({ job }: { job: Job }) {
  const [id, setId] = useState<string | null>(null);
  const replay = useLoad<LiveReplay>(id === null ? null : `/api/live/replays/${id}`, (data) => (data?.done === true ? null : 500));
  const start = useAction();
  const run = (changed: boolean) => start.run(async () => setId((await send<LiveReplay>('', 'POST', '/api/live/replays', { changed })).id));
  const { data } = replay;
  const working = start.busy || (id !== null && data?.done !== true && replay.error === null);
  const ended = data?.attempts.filter((a) => a.exitCode !== null) ?? [];
  const passed = ended.filter((a) => a.exitCode === 0).length;
  return (
    <section aria-labelledby="again">
      <h2 id="again">Run the failed step again</h2>
      <p>
        Each attempt gets a new copy from the point before the step, where the step has not run yet. GitHub’s record of the job stays as it
        is.
      </p>
      <div className="live">
        <div className="actions">
          <button type="button" className="first" disabled={working} onClick={() => run(false)}>
            Run it unchanged, {job.attempts} times
          </button>
          {job.change !== null && (
            <button type="button" disabled={working} onClick={() => run(true)}>
              Run it with the fix
            </button>
          )}
        </div>
        <p role="status">
          {working && 'The step is running…'}
          {data?.done === true &&
            ended.length > 0 &&
            (passed === 0
              ? `It failed again, ${ended.length} of ${ended.length} times.`
              : passed === ended.length
                ? data.changed
                  ? 'With the fix it passed, from the very state in which it had failed.'
                  : 'It passed.'
                : `${passed} of ${ended.length} passed.`)}
          {data?.done === true && ended.length === 0 && 'No attempt ended. Try again in a minute.'}
        </p>
        {start.error !== null && <Problem error={start.error} />}
        {replay.error !== null && <Problem error={replay.error} retry={replay.reload} />}
        {data !== null && (
          <ol className="tries">
            {data.attempts.map((attempt, index) => (
              <li key={index}>
                <p>
                  <State of="attempt" is={attempt.state} />
                  {attempt.exitCode !== null && <span className="mono">exit {attempt.exitCode}</span>}
                  {attempt.launchMs !== null && <span className="muted">copy started in {duration(attempt.launchMs)}</span>}
                </p>
                {attempt.log !== null && (
                  <details open={index === 0}>
                    <summary>What the step printed</summary>
                    <Output label={`What attempt ${index + 1} printed`}>{attempt.log}</Output>
                  </details>
                )}
              </li>
            ))}
          </ol>
        )}
        {job.change !== null && (
          <details>
            <summary>
              The fix, commit <span className="mono">{short(job.change.targetSha)}</span>
            </summary>
            <Diff text={job.change.diff} label="The fix" />
          </details>
        )}
      </div>
    </section>
  );
}
