import type { AttemptState, CaptureMode, EvidenceReport, JobState, PointView, SessionState, StepState } from '@midstep/contract';
import { Component, Suspense, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useLocation } from 'react-router';
import type { ApiError } from './api.ts';
import { brief, clock, countdown, day, githubUrl, short } from './format.ts';
import type { Standing } from './points.ts';

export const Brand = ({ to }: { to: string }) => (
  <Link to={to} className="brand">
    <svg viewBox="0 0 28 18" aria-hidden="true">
      <path d="M0 5h28M12 5v4q0 5 5 5h11" />
      <circle cx="12" cy="5" r="3.5" />
    </svg>
    Midstep
  </Link>
);

/** Every page has one title. It takes focus after a navigation, so a screen reader and the keyboard start there. */
export function useTitle(tab: string): RefObject<HTMLHeadingElement | null> {
  const heading = useRef<HTMLHeadingElement>(null);
  const { hash, key } = useLocation();
  useEffect(() => {
    document.title = `${tab} · Midstep`;
  }, [tab]);
  useEffect(() => {
    // Not on the first page of a visit, where the browser's own start is right.
    if (window.history.state !== null && (window.history.state as { idx?: number }).idx) heading.current?.focus();
  }, []);
  // The browser goes to a place on a page only when it loads the page itself. Here the page is drawn later, or is there already.
  useEffect(() => {
    if (hash !== '') document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView();
  }, [hash, key]);
  return heading;
}

export function Page({
  title,
  tab,
  lead,
  above,
  actions,
  children,
}: {
  title: string;
  tab?: string;
  lead?: ReactNode;
  /** The way back, or what kind of page this is. */
  above?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = useTitle(tab ?? title);
  return (
    <main id="main">
      <header className="title">
        {above !== undefined && <div className="above">{above}</div>}
        <h1 ref={heading} tabIndex={-1}>
          {title}
        </h1>
        {lead !== undefined && <p className="lead">{lead}</p>}
        {actions !== undefined && <div className="actions">{actions}</div>}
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

/** Something written down earlier, as opposed to something that is there now. */
export const Recorded = ({ children }: { children?: ReactNode }) => (
  <span className="recorded">
    <span>Recording</span>
    {children}
  </span>
);

/** Which job a recording was made of. */
export function Source({ report }: { report: Pick<EvidenceReport, 'generatedAt' | 'gitSha' | 'job'> }) {
  const url = githubUrl(report.job?.url ?? null);
  return (
    <p className="source">
      <Recorded>{brief(report.generatedAt)} UTC</Recorded>
      {report.gitSha !== null && (
        <span>
          commit <span className="mono">{short(report.gitSha)}</span>
        </span>
      )}
      {url !== null && (
        <a href={url} rel="noreferrer">
          The job on GitHub
        </a>
      )}
    </p>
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
class Guard extends Component<{ at: string; children: ReactNode }, { brokeAt: string | null }> {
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

/** A part of the app that is loaded when it is first needed, and that cannot take the rest along when it breaks. */
export function Part({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <Guard at={pathname}>
      <Suspense
        fallback={
          <Page title="Midstep" tab="Loading">
            <Loading what="the page" />
          </Page>
        }
      >
        {children}
      </Suspense>
    </Guard>
  );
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

/** Copies a text, and says whether that worked. */
export function Copy({ text }: { text: string }) {
  const [said, setSaid] = useState('');
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => setSaid('Copied'),
      () => setSaid('The browser did not allow it. Select the text instead.'),
    );
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaid(''), 4000);
  };
  return (
    <>
      <span role="status">{said}</span>
      <button type="button" onClick={copy}>
        Copy
      </button>
    </>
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
          {name} <span className="n">{count}</span>
        </button>
      ))}
    </div>
  );
}

/** One of several views of the same thing. The arrow keys go from one to the next. */
export function Tabs({
  label,
  names,
  at,
  choose,
  panel,
}: {
  label: string;
  names: readonly string[];
  at: number;
  choose: (index: number) => void;
  /** The id of what they switch. */
  panel: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const last = names.length - 1;
  const byKey = (event: KeyboardEvent) => {
    const to = { ArrowRight: Math.min(at + 1, last), ArrowLeft: Math.max(at - 1, 0), Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    choose(to);
    list.current?.querySelectorAll('button')[to]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} ref={list}>
      {names.map((name, index) => (
        <button
          key={name}
          type="button"
          role="tab"
          id={`${panel}-${index}`}
          aria-selected={index === at}
          aria-controls={panel}
          tabIndex={index === at ? 0 : -1}
          onClick={() => choose(index)}
          onKeyDown={byKey}
        >
          <span aria-hidden="true">{index + 1}</span>
          {name}
        </button>
      ))}
    </div>
  );
}

/** A way forward that says why when it is closed. */
export function Action({
  to,
  blocked,
  first = false,
  children,
}: {
  to: string;
  blocked: string | null;
  /** The one thing that most people came for. */
  first?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  if (blocked === null) {
    return (
      <Link className={first ? 'button first' : 'button'} to={to}>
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

/** Shares of one whole, side by side. The words next to it say the same. */
export function Split({ parts }: { parts: readonly { tone: Tone; n: number }[] }) {
  return (
    <span className="split" aria-hidden="true">
      {parts.flatMap(({ tone, n }) => Array.from({ length: n }, (_, i) => <i key={`${tone}${i}`} className={tone} />))}
    </span>
  );
}

type Tone = 'plain' | 'good' | 'bad' | 'busy' | 'off';
/** A state is a shape and a word. The colour only repeats what they say. */
export function Mark({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`mark ${tone}`}>{children}</span>;
}

const JOB: Record<JobState, [Tone, string]> = {
  queued: ['busy', 'Queued'],
  provisioning: ['busy', 'Starting a machine'],
  running: ['busy', 'Running'],
  finishing: ['busy', 'Finishing'],
  passed: ['good', 'Passed'],
  failed: ['bad', 'Failed'],
  canceled: ['off', 'Canceled'],
  expired: ['off', 'Expired in the queue'],
  infra_error: ['bad', 'Infrastructure error'],
};
const STEP: Record<StepState, [Tone, string]> = {
  blocked: ['busy', 'Waiting for its point'],
  running: ['busy', 'Running'],
  passed: ['good', 'Passed'],
  failed: ['bad', 'Failed'],
  canceled: ['off', 'Canceled'],
  unknown: ['off', 'Not known'],
};
const ATTEMPT: Record<AttemptState, [Tone, string]> = {
  queued: ['busy', 'Queued'],
  launching: ['busy', 'Starting'],
  running: ['busy', 'Running'],
  passed: ['good', 'Passed'],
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
const STANDING: Record<Standing, [Tone, string]> = {
  ready: ['plain', 'Ready'],
  capturing: ['busy', 'Capturing'],
  failed: ['bad', 'Capture failed'],
  expired: ['off', 'Expired'],
  removed: ['off', 'Removed'],
  none: ['off', 'Not captured'],
};
/** What a point is good for now, which is more than the state it is stored with. */
export const Standings = ({ is }: { is: Standing }) => <Mark tone={STANDING[is][0]}>{STANDING[is][1]}</Mark>;

/** On everything that comes from the demo workflow, whose failure is meant. */
export const Demo = () => (
  <span className="tag" title="From the demo, which fails on purpose">
    Demo
  </span>
);

/** The same words for many jobs at once, in the order in which somebody wants to know. */
export const JOB_ORDER = [
  'failed',
  'infra_error',
  'expired',
  'canceled',
  'running',
  'finishing',
  'provisioning',
  'queued',
  'passed',
] as const satisfies readonly JobState[];
export const jobTone = (state: JobState): Tone => JOB[state][0];
export const jobWord = (state: JobState): string => JOB[state][1];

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

const SHORT_MODES = { 'full-history': 'Every step', rolling: 'Rolling', 'failure-only': 'Failure only', disabled: 'Off' } as const;
/** What a job really captured. The mode is only a wish while no step of the job uses the Midstep shell. */
export function captured(mode: CaptureMode, steps: number, ended: boolean): string {
  return ended && steps === 0 ? 'Not used' : SHORT_MODES[mode];
}

/** A source change, line by line. */
export function Diff({ text, label = 'The source change' }: { text: string; label?: string }) {
  return (
    <Output label={label} className="diff">
      {text
        .trimEnd()
        .split('\n')
        .map((line, index) => {
          const words = `${line}\n`;
          if (/^(diff|index|---|\+\+\+|@@|new file|deleted file)/.test(line)) {
            return (
              <span key={index} className="dim">
                {words}
              </span>
            );
          }
          if (line.startsWith('+')) return <ins key={index}>{words}</ins>;
          if (line.startsWith('-')) return <del key={index}>{words}</del>;
          return <span key={index}>{words}</span>;
        })}
    </Output>
  );
}
