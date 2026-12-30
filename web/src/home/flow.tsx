import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { SOURCE } from '../format.ts';

interface Step {
  readonly title: string;
  readonly lane: 0 | 1 | 2;
  readonly look?: 'point' | 'copied';
  readonly happens: string;
  readonly holds: string;
  readonly otherwise: string;
  readonly code: readonly string[];
  readonly doc: readonly [string, string];
}
const LANES = ['GitHub and its runner', 'Controller and host broker', 'Machines and points on virtax'] as const;

/** Read from the code and docs/mechanism.md, and named after the files that do it. */
const STEPS: readonly Step[] = [
  {
    title: 'The step asks to start',
    lane: 0,
    happens:
      'GitHub’s runner starts the step with Midstep’s shell instead of bash. The shell puts the script, its environment and its directory aside, and asks for permission.',
    holds: 'From here on the shell runs nothing until it has an answer.',
    otherwise:
      'If there is no answer, the step runs in the end without a point. A shell that may have been copied by then first checks that its machine still has the same host name and address, which a copy never has.',
    code: ['shim/bin/midstep-shell'],
    doc: ['mechanism#one-step-from-start-to-end', 'One step, from start to end'],
  },
  {
    title: 'Which machine is asking?',
    lane: 1,
    happens:
      'The host broker runs on the server, outside the machine. It asks the virtax worker which machine has the address that the question came from.',
    holds: 'A machine cannot name itself, so neither a job nor a copy can speak for another one.',
    otherwise:
      'If the worker does not know the machine, the answer is hold. If the worker cannot be asked, there is no answer, and the shell goes on waiting.',
    code: ['services/host/src/broker.ts'],
    doc: ['mechanism#why-a-host-broker-and-not-virtaxs-hooks', 'Why a host broker, and not virtax’s hooks'],
  },
  {
    title: 'Point before',
    lane: 2,
    look: 'point',
    happens:
      'The controller has the machine captured with its memory, processors, devices and disks, and waits until virtax says that the point is ready.',
    holds: 'That a capture was accepted is not enough, because it can still fail. The step waits for one that can be used.',
    otherwise: 'If the capture fails or takes too long, the step runs without a point, and the timeline says so.',
    code: ['controller/src/checkpoint/checkpoints.ts'],
    doc: ['mechanism#which-points-are-kept', 'Which points are kept'],
  },
  {
    title: 'The step runs, once',
    lane: 0,
    happens: 'The broker answers that the shell may go on. The shell runs the script with the same options as shell: bash.',
    holds: 'Only the original gets this answer, and its shell starts the script in one place, after the wait.',
    otherwise: 'If an answer is lost, the shell asks again. Asking twice cannot start the script twice.',
    code: ['shim/bin/midstep-shell', 'controller/src/checkpoint/checkpoints.ts'],
    doc: ['coverage', 'What is covered'],
  },
  {
    title: 'Point after',
    lane: 2,
    look: 'point',
    happens:
      'The script ended with an error. Before GitHub hears of it, the shell asks once more, and the machine is captured as the step left it.',
    holds: 'The two points of a failed step are never given up to make room for another one.',
    otherwise: 'If the run is being canceled there is no second point, because GitHub leaves the step no time for one.',
    code: ['controller/src/checkpoint/checkpoints.ts'],
    doc: ['mechanism#which-points-are-kept', 'Which points are kept'],
  },
  {
    title: 'GitHub gets the exit code',
    lane: 0,
    happens: 'The shell returns the script’s own exit code. The job ends as it would have, and its machine is deleted.',
    holds: 'A capture never changes the result of a step, and nothing that happens later changes this one.',
    otherwise: 'If the machine is lost before the job has ended, the job is shown with an infrastructure error, not as a failed step.',
    code: ['shim/bin/midstep-shell'],
    doc: ['reliability', 'What happens when something fails'],
  },
  {
    title: 'A copy with no network',
    lane: 2,
    look: 'copied',
    happens:
      'When an owner asks, virtax starts a new machine from one of the points. The request that creates it already denies every way out.',
    holds: 'A copy never runs with a way out, not even at first. It has its own network and its own copies of the disks.',
    otherwise:
      'The new machine is read back and compared with what was asked for. If anything differs, it is removed before a command runs in it.',
    code: ['controller/src/replay/forks.ts'],
    doc: ['security#what-stops-a-copy-from-getting-out', 'What stops a copy from getting out'],
  },
  {
    title: 'The copy is told to hold',
    lane: 1,
    look: 'copied',
    happens:
      'The copy wakes up in the middle of the question from step 1 or 5, and believes that it is the original. The broker sees another machine.',
    holds: 'A copy never gets permission to go on, so the original’s session with GitHub is never continued.',
    otherwise: 'If the broker is silent, the shell in the copy finds that its host name and address have changed, and stays where it is.',
    code: ['services/host/src/broker.ts', 'shim/bin/midstep-shell'],
    doc: ['mechanism#why-a-copy-does-not-run-the-job-a-second-time', 'Why a copy does not run the job a second time'],
  },
  {
    title: 'Inspect it, or replay the step',
    lane: 2,
    look: 'copied',
    happens:
      'The controller ends every program of the copied runner. Then it works in the copy through virtax’s management channel, which needs no network there: questions and a terminal, or the recorded script, once.',
    holds: 'A copy is for one inspection or one attempt. It has an owner and a time limit, and is deleted at the end.',
    otherwise:
      'If a program of the runner is still alive, the copy is removed. The controller looks once a minute for what a crash has left behind, and deletes it.',
    code: ['shim/bin/midstep-quarantine', 'controller/src/replay/inspect.ts', 'controller/src/replay/replays.ts'],
    doc: ['mechanism#running-a-step-again', 'Running a step again'],
  },
];

/**
 * How a job is captured without running twice. The whole of it is there at first. Choosing a step says what has to hold
 * there. Each step is followed by its explanation in the document, which a wide screen then draws below all of them.
 */
export function Flow() {
  const [at, setAt] = useState<number | null>(null);
  const id = useId();
  const list = useRef<HTMLOListElement>(null);
  /** Which control had the focus, because the one that was pressed goes away with its explanation. */
  const pressed = useRef<'next' | 'back' | 'step' | null>(null);
  useEffect(() => {
    const what = pressed.current;
    pressed.current = null;
    if (what === null) return;
    const inside = list.current?.querySelector<HTMLElement>(`.about button.${what}:not(:disabled)`);
    (inside ?? list.current?.querySelectorAll<HTMLElement>('.node')[at ?? 0])?.focus();
  }, [at]);
  const go = (to: number | null, by: 'next' | 'back' | 'step') => {
    pressed.current = by;
    setAt(to);
  };
  return (
    <div className="flow">
      <ol ref={list} className={at === null ? 'all' : 'one'} aria-label="From a step to a copy of its machine">
        {STEPS.map((step, n) => (
          <li key={step.title}>
            <div className={['cell', `c${n + 1}`, `lane${step.lane}`, step.look ?? '', n === at ? 'now' : ''].join(' ')}>
              <i className="edge" aria-hidden="true" />
              <button
                type="button"
                className="node"
                aria-expanded={n === at}
                aria-controls={n === at ? id : undefined}
                onClick={() => setAt(n === at ? null : n)}
                onKeyDown={(event) => {
                  const to = { ArrowRight: n + 1, ArrowLeft: n - 1 }[event.key];
                  if (to === undefined || STEPS[to] === undefined) return;
                  event.preventDefault();
                  go(at === null ? null : to, 'step');
                  if (at === null) list.current?.querySelectorAll<HTMLElement>('.node')[to]?.focus();
                }}
              >
                <span className="n" aria-hidden="true">
                  {n + 1}
                </span>
                <span>{step.title}</span>
                <span className="where">{LANES[step.lane]}</span>
              </button>
            </div>
            {n === at && <About id={id} n={n} step={step} go={go} />}
          </li>
        ))}
        {LANES.map((name, lane) => (
          <li key={name} className={`band lane${lane}`} aria-hidden="true">
            <span>{name}</span>
          </li>
        ))}
        <li className="note waits" aria-hidden="true">
          waits until the point is ready
        </li>
        <li className="note over" aria-hidden="true">
          The job has ended on GitHub. Nothing here goes back to it.
        </li>
        <li className="note channel" aria-hidden="true">
          management channel
        </li>
        <li className="note closed" aria-hidden="true">
          No way out to any network
        </li>
      </ol>
      {at === null && (
        <div className="about whole">
          <p>
            Solid lines are the original job, and dashed ones are copies. Choose a step to see what has to hold there, and what happens when
            it does not.
          </p>
          <div className="ways">
            <button type="button" className="next" onClick={() => go(0, 'next')}>
              Go through it step by step
            </button>
          </div>
        </div>
      )}
      <p className="hidden" role="status">
        {at === null ? '' : `Step ${at + 1} of ${STEPS.length}: ${STEPS[at]!.title}`}
      </p>
    </div>
  );
}

function About({ id, n, step, go }: { id: string; n: number; step: Step; go: (to: number | null, by: 'next' | 'back' | 'step') => void }) {
  const [page, name] = step.doc;
  return (
    <div className="about" id={id}>
      <div className="ways">
        <button type="button" className="back" disabled={n === 0} onClick={() => go(n - 1, 'back')}>
          Back
        </button>
        <button type="button" className="next" disabled={n === STEPS.length - 1} onClick={() => go(n + 1, 'next')}>
          Next
        </button>
        <button type="button" className="quiet" onClick={() => go(null, 'step')}>
          Show full flow
        </button>
      </div>
      <div className="says">
        <h3>
          <span className="muted">
            {n + 1} of {STEPS.length}
          </span>{' '}
          {step.title}
        </h3>
        <p>{step.happens}</p>
      </div>
      <dl>
        <div>
          <dt>What has to hold</dt>
          <dd>{step.holds}</dd>
        </div>
        <div>
          <dt>If something goes wrong</dt>
          <dd>{step.otherwise}</dd>
        </div>
        <div>
          <dt>Where to read it</dt>
          <dd>
            <ul>
              {step.code.map((file) => (
                <li key={file}>
                  <a className="mono" href={`${SOURCE}/blob/main/${file}`} rel="noreferrer">
                    {file.split('/').map((part, n) => (n === 0 ? part : [<wbr key={part} />, `/${part}`]))}
                  </a>
                </li>
              ))}
              <li>
                <Link to={`/docs/${page}`}>{name}</Link>
              </li>
            </ul>
          </dd>
        </div>
      </dl>
    </div>
  );
}
