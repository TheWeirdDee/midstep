import type { EvidenceReport, PublicResults, Scene, Walkthrough as Recorded } from '@midstep/contract';
import { summarize, together } from '@midstep/contract/outcome';
import { useId, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useLoad } from '../api.ts';
import { Lifeline } from '../lifeline.tsx';
import { Diff, Loading, Output, Page, Problem, Source, Tabs } from '../ui.tsx';

/** What an owner can ask an open copy, in the order somebody would who wants to know why the step failed. */
const LOOKS: readonly { scene: Scene; name: string; says: string }[] = [
  {
    scene: 'copy.postgres',
    name: 'Rows in Postgres',
    says: 'Asked of the server process that the job started. Order 4 is the one that the check does not expect. check_runs says how often the step has run.',
  },
  {
    scene: 'copy.memory',
    name: 'A value held only in memory',
    says: 'The keeper made this value up and wrote it to no file. The hash is the one that the job printed on GitHub, and the process goes on counting in the copy.',
  },
  {
    scene: 'copy.processes',
    name: 'Running processes',
    says: 'Postgres and the keeper are still up. No program of GitHub’s runner is.',
  },
  {
    scene: 'copy.step',
    name: 'The step that failed',
    says: 'The script, where it ran, and the names of its environment variables. Never their values.',
  },
  {
    scene: 'copy.workspace',
    name: 'The workspace',
    says: 'The commit that was checked out. Files that differ from it would be listed below it.',
  },
  {
    scene: 'copy.network',
    name: 'Ways out of the copy',
    says: 'A script in the copy tried each of these. The original had fetched the commit from GitHub a moment earlier.',
  },
];

const OUTCOMES = ['copy.registration', 'copy.isolation', 'copy.packets', 'copy.apart', 'github.unchanged', 'job.cleanup'];
const PARTS = ['It fails', 'Open it', 'Run it again', 'What stayed as it was'] as const;

export default function Walkthrough() {
  const { data, error, loading, reload } = useLoad<PublicResults>('/api/public/results');
  const recorded = data?.walkthrough ?? null;
  const report = data?.github ?? null;
  return (
    <Page
      title="Inside a failed job"
      lead="What the owner saw after a real GitHub job had failed. Everything here is a recording, and nothing on this page reaches a machine."
    >
      {loading && <Loading what="the recording" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (recorded === null || report === null) && (
        <div className="notice">
          <p>
            <strong>Nothing has been recorded yet.</strong>
          </p>
          <p>
            <code>make judge-full</code> records a failed job of the demo workflow. <Link to="/docs/github-app">How to get there</Link>
          </p>
        </div>
      )}
      {recorded !== null && report !== null && <Recording recorded={recorded} report={report} runs={data?.runs ?? []} />}
    </Page>
  );
}

function Recording({ recorded, report, runs }: { recorded: Recorded; report: EvidenceReport; runs: PublicResults['runs'] }) {
  const [query, setQuery] = useSearchParams();
  const panel = useId();
  const asked = Number(query.get('part') ?? '1') - 1;
  const at = PARTS[asked] === undefined ? 0 : asked;
  const choose = (index: number) => setQuery(index === 0 ? {} : { part: String(index + 1) }, { replace: true });
  const { scenes } = recorded;
  const run = runs.find((r) => r.runUrl === recorded.job.url);
  const replays = (patched: boolean) => {
    const batches = run?.replays.filter((r) => r.patched === patched) ?? [];
    return batches.length === 0 ? null : summarize(together(batches.map((b) => b.counts)));
  };
  const next = PARTS[at + 1];
  return (
    <>
      <Source report={report} />
      <div className="parts">
        <Tabs label="Parts of the recording" names={PARTS} at={at} choose={choose} panel={panel} />
      </div>
      <div className="part" role="tabpanel" id={panel} aria-labelledby={`${panel}-${at}`} tabIndex={-1}>
        {at === 0 && (
          <>
            <Lifeline part="capture" />
            <h2>The job fails on GitHub</h2>
            <div className="beside">
              <Shown scenes={scenes} scene="log.start" label="What the first step printed on GitHub">
                The first step starts Postgres and a process that keeps a random value in memory. It prints the hash of that value, so that
                a copy can be compared with the original later.
              </Shown>
              <Shown scenes={scenes} scene="log.failed" label="What the failed step printed on GitHub">
                The second step checks the orders and fails. On a runner that GitHub hosts, this log is all that would be left.
              </Shown>
            </div>
          </>
        )}
        {at === 1 && <Machine scenes={scenes} />}
        {at === 2 && (
          <>
            <Lifeline part="replay" />
            <h2>The step runs again</h2>
            <p>Every attempt starts a new copy from the point before the step, where the step has not run yet.</p>
            <div className="beside">
              <Shown scenes={scenes} scene="replay.unchanged" label="What the step printed when it ran again, unchanged">
                Unchanged, it fails the same way. {replays(false)}
              </Shown>
              <Shown scenes={scenes} scene="replay.changed" label="What the step printed with the change">
                With a change to one file, which allows a refund to be negative. {replays(true)}
              </Shown>
            </div>
            {scenes['replay.change'] !== undefined && <Diff text={scenes['replay.change']} label="The change that was tried" />}
            <p>This tested one step. The next thing to do is still to push the change and run the full workflow.</p>
          </>
        )}
        {at === 3 && (
          <>
            <h2>What none of this touched</h2>
            <dl className="claims">
              {report.checks
                .filter((check) => OUTCOMES.includes(check.id))
                .map((check) => (
                  <div key={check.id}>
                    <dt>{check.title}</dt>
                    <dd>
                      {check.result === 'pass' ? '' : check.result === 'fail' ? 'Failed: ' : 'Not run: '}
                      {check.detail}
                    </dd>
                  </div>
                ))}
            </dl>
            <p>
              <Link to="/report">All {report.checks.length} checks of this job, and its timings</Link>
            </p>
          </>
        )}
      </div>
      {next !== undefined && (
        <div className="onward">
          <button type="button" onClick={() => choose(at + 1)}>
            Next: {next.charAt(0).toLowerCase() + next.slice(1)}
          </button>
        </div>
      )}
      <section aria-labelledby="live" className="aside">
        <header>
          <h2 id="live">This is a recording</h2>
        </header>
        <p className="muted">
          A copy holds everything that the job’s machine held, so only whoever connected the repository can start one, after signing in.
          There is no public terminal. An owner can open one failed machine to everybody: <Link to="/live">see whether there is one</Link>.{' '}
          <Link to="/docs/install">Set up your own</Link> to do this with your own job.
        </p>
      </section>
    </>
  );
}

function Shown({ scenes, scene, label, children }: { scenes: Recorded['scenes']; scene: Scene; label: string; children?: ReactNode }) {
  const text = scenes[scene];
  return (
    <div>
      {children !== undefined && <p>{children}</p>}
      {text === undefined ? <p className="notice">This part was not recorded.</p> : <Output label={label}>{text}</Output>}
    </div>
  );
}

/** The same questions as in an open copy, with the answers it gave then. */
function Machine({ scenes }: { scenes: Recorded['scenes'] }) {
  const [chosen, setChosen] = useState(LOOKS[0]!);
  return (
    <>
      <Lifeline part="inspect" />
      <h2>The failed machine is opened</h2>
      <p>The original machine is gone. This is a copy of it, started from the point after the failed step. Choose what to look at.</p>
      <div className="probes">
        <ul>
          {LOOKS.map((look) => (
            <li key={look.scene}>
              <button type="button" aria-pressed={look === chosen} onClick={() => setChosen(look)}>
                {look.name}
              </button>
            </li>
          ))}
        </ul>
        <div className="answer" aria-live="polite">
          <Shown key={chosen.scene} scenes={scenes} scene={chosen.scene} label={chosen.name}>
            {chosen.says}
          </Shown>
        </div>
      </div>
    </>
  );
}
