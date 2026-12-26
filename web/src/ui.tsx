import type { AttemptState, JobState, PointView, SessionState, StepState } from '@midstep/contract';
import { Component, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import type { ApiError } from './api.ts';
import { clock, countdown, day } from './format.ts';

/** Every page has one title. It takes focus after a navigation, so a screen reader and the keyboard start there. */
export function Page({ title, tab, lead, children }: { title: string; tab?: string; lead?: ReactNode; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${tab ?? title} · Midstep`;
  }, [tab, title]);
  useEffect(() => {
    // Not on the first page of a visit, where the browser's own start is right.
    if (window.history.state !== null && (window.history.state as { idx?: number }).idx) heading.current?.focus();
  }, []);
  return (
    <main id="main">
      <header className="title">
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {lead !== undefined && <p className="lead">{lead}</p>}
      </header>
      {children}
    </main>
  );
}

export function Time({ iso, date = false }: { iso: string; date?: boolean }) {
  return (
    <time className="mono" dateTime={iso}>
      {date ? `${day(iso)} ${clock(iso)} UTC` : clock(iso)}
    </time>
  );
}

export function Countdown({ until }: { until: string }) {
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

export const Loading = ({ what }: { what: string }) => (
  <p className="muted" role="status">
    Loading {what}…
  </p>
);

export function Problem({ error, retry }: { error: ApiError; retry?: () => void }) {
  return (
    <div className="notice bad" role="alert">
      <p>{error.message}</p>
      {error.status === 401 && (
        <p>
          <a href="/app">Go to sign-in</a>
        </p>
      )}
      {error.correlationId !== null && error.status >= 500 && (
        <p className="muted">
          In the controller’s log: <span className="mono">{error.correlationId}</span>
        </p>
      )}
      {retry !== undefined && error.status !== 401 && error.status !== 404 && (
        <button type="button" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

/**
 * A page that breaks must not take the rest of the site along. The likeliest cause is a new version on the server: the
 * part of the old one that this page still asks for is gone, and loading it again helps.
 */
export class Guard extends Component<{ at: string; children: ReactNode }, { brokeAt: string | null }> {
  override state: { brokeAt: string | null } = { brokeAt: null };
  override componentDidCatch() {
    this.setState({ brokeAt: this.props.at });
  }
  override render() {
    // Another page of the site gets its own chance.
    if (this.state.brokeAt !== this.props.at) return this.props.children;
    return (
      <Page
        title="This page could not be shown"
        lead="Midstep may have been updated since you opened it. Loading the page again usually helps."
      >
        <p className="ways">
          <button type="button" onClick={() => window.location.reload()}>
            Load it again
          </button>
          <a href="/">Start page</a>
        </p>
      </Page>
    );
  }
}

/**
 * For a box whose content may be wider or higher than the box. It is a stop for the keyboard only while there is
 * something to scroll to; otherwise it can still be given the focus, but Tab passes by.
 */
export function useScroll<T extends HTMLElement>(given?: RefObject<T | null>): { ref: RefObject<T | null>; tabIndex: 0 | -1 } {
  const own = useRef<T>(null);
  const ref = given ?? own;
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const box = ref.current;
    if (box === null) return undefined;
    const measure = () => setScrolls(box.scrollWidth > box.clientWidth || box.scrollHeight > box.clientHeight);
    // The box changes with the window. What is in it changes while a program still writes, and when the font has arrived.
    const size = new ResizeObserver(measure);
    const content = new MutationObserver(measure);
    size.observe(box);
    content.observe(box, { childList: true, characterData: true, subtree: true });
    document.fonts.addEventListener('loadingdone', measure);
    return () => {
      size.disconnect();
      content.disconnect();
      document.fonts.removeEventListener('loadingdone', measure);
    };
  }, [ref]);
  return { ref, tabIndex: scrolls ? 0 : -1 };
}

/** Text as a program wrote it. */
export function Output({
  label,
  className,
  box,
  children,
}: {
  label: string;
  className?: string;
  box?: RefObject<HTMLPreElement | null>;
  children: ReactNode;
}) {
  return (
    <pre role="group" aria-label={label} className={className} {...useScroll(box)}>
      {children}
    </pre>
  );
}

/** A button that asks once more in its own place before it does something that cannot be taken back. */
export function Confirm({
  label,
  question,
  yes,
  no,
  busy,
  onYes,
}: {
  label: string;
  question: string;
  yes: string;
  no: string;
  busy: boolean;
  onYes: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLSpanElement>(null);
  const asked = useRef(false);
  // The button that had the focus is gone. It goes to the question, not to the answer that does it, and back afterwards.
  useEffect(() => {
    if (asking) group.current?.focus();
    else if (asked.current) first.current?.focus();
    asked.current = asking;
  }, [asking]);
  if (!asking) {
    return (
      <button ref={first} type="button" disabled={busy} onClick={() => setAsking(true)}>
        {busy ? 'Working…' : label}
      </button>
    );
  }
  return (
    <span ref={group} className="confirm" role="group" aria-label={question} tabIndex={-1}>
      <span>{question}</span>
      <button
        type="button"
        onClick={() => {
          setAsking(false);
          onYes();
        }}
      >
        {yes}
      </button>
      <button type="button" className="quiet" onClick={() => setAsking(false)}>
        {no}
      </button>
    </span>
  );
}

/** Which part of a list is shown. The numbers say what each choice would leave. */
export function Choice<K extends string>({
  label,
  options,
  chosen,
  choose,
}: {
  label: string;
  options: readonly { key: K; name: string; count: number }[];
  chosen: K;
  choose: (key: K) => void;
}) {
  return (
    <div className="choice" role="group" aria-label={label}>
      {options.map(({ key, name, count }) => (
        <button key={key} type="button" aria-pressed={key === chosen} onClick={() => choose(key)}>
          {name} ({count})
        </button>
      ))}
    </div>
  );
}

/** A way forward that says why when it is closed. */
export function Action({ to, blocked, children }: { to: string; blocked: string | null; children: ReactNode }) {
  const id = useId();
  if (blocked === null) {
    return (
      <Link className="button" to={to}>
        {children}
      </Link>
    );
  }
  return (
    <span className="blocked">
      <button type="button" disabled aria-describedby={id}>
        {children}
      </button>
      <span id={id} className="muted">
        {blocked}
      </span>
    </span>
  );
}

/** A table that is wider than a phone scrolls inside its own box, which the keyboard can reach. */
export function Table({ name, head, children }: { name: string; head: readonly string[]; children: ReactNode }) {
  return (
    <div className="scroll" role="region" aria-label={name} {...useScroll<HTMLDivElement>()}>
      <table>
        <thead>
          <tr>
            {head.map((title) => (
              <th key={title} scope="col">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

type Tone = 'plain' | 'bad' | 'busy' | 'off';
/** A state is a shape and a word. The colour only repeats what they say. */
export function Mark({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`mark ${tone}`}>{children}</span>;
}

const JOB: Record<JobState, [Tone, string]> = {
  queued: ['busy', 'Queued'],
  provisioning: ['busy', 'Starting a machine'],
  running: ['busy', 'Running'],
  finishing: ['busy', 'Finishing'],
  passed: ['plain', 'Passed'],
  failed: ['bad', 'Failed'],
  canceled: ['off', 'Canceled'],
  expired: ['off', 'Expired in the queue'],
  infra_error: ['bad', 'Infrastructure error'],
};
const STEP: Record<StepState, [Tone, string]> = {
  blocked: ['busy', 'Waiting for its point'],
  running: ['busy', 'Running'],
  passed: ['plain', 'Passed'],
  failed: ['bad', 'Failed'],
  canceled: ['off', 'Canceled'],
  unknown: ['off', 'Not known'],
};
const ATTEMPT: Record<AttemptState, [Tone, string]> = {
  queued: ['busy', 'Queued'],
  launching: ['busy', 'Starting'],
  running: ['busy', 'Running'],
  passed: ['plain', 'Passed'],
  command_failed: ['bad', 'Failed'],
  timed_out: ['bad', 'Timed out'],
  infra_failed: ['off', 'Could not be run'],
  canceled: ['off', 'Canceled'],
};
const SESSION: Record<SessionState, [Tone, string]> = {
  queued: ['busy', 'Waiting for room'],
  opening: ['busy', 'Opening'],
  ready: ['plain', 'Open'],
  closing: ['busy', 'Closing'],
  closed: ['off', 'Ended'],
  expired: ['off', 'Expired'],
  canceled: ['off', 'Canceled'],
  failed: ['bad', 'Failed'],
};
const POINT: Record<PointView['state'], [Tone, string]> = {
  requested: ['busy', 'Capturing'],
  capturing: ['busy', 'Capturing'],
  ready: ['plain', 'Ready'],
  failed: ['bad', 'Failed'],
  evicted: ['off', 'Removed'],
  deleting: ['off', 'Removed'],
  deleted: ['off', 'Removed'],
};
const WORDS = { job: JOB, step: STEP, attempt: ATTEMPT, session: SESSION, point: POINT };
type Words = typeof WORDS;
export function State<K extends keyof Words>({ of, is }: { of: K; is: keyof Words[K] }) {
  const [tone, word] = WORDS[of][is] as [Tone, string];
  return <Mark tone={tone}>{word}</Mark>;
}

export const MODES = {
  'full-history': 'Every step: keep all points',
  rolling: 'Rolling: keep the newest point, and both points of the failed step',
  'failure-only': 'Failure only: one point, after a step fails. It cannot be replayed',
  disabled: 'Off: capture nothing',
} as const;
