import type { EvidenceReport, PublicResults } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { duration } from '../format.ts';
import { Compared } from '../measures.tsx';
import { Source, Track } from '../track.tsx';
import { Loading, Output, Page, Problem } from '../ui.tsx';

export default function Home() {
  const results = useLoad<PublicResults>('/api/public/results');
  return (
    <Page
      title="Step back into the failed job."
      tab="Step back into the failed job"
      lead="Midstep runs GitHub Actions jobs in virtax microVMs and captures the machine around every step. When a step fails, open that machine with its processes and database still running, or run the one step again in an isolated copy."
      actions={
        <>
          <Link className="button first" to="/walkthrough">
            See inside a failed job
          </Link>
          <Link className="button" to="/docs/install">
            Set it up
          </Link>
        </>
      }
    >
      <Track results={results.data} />
      {results.error !== null && <Problem error={results.error} retry={results.reload} />}

      <section aria-labelledby="real" className="aside">
        <header>
          <h2 id="real">A real GitHub job</h2>
          <p>GitHub gave the demo job of this repository to a virtax machine. This was then seen in copies of that machine.</p>
          {results.data?.github && <Source report={results.data.github} />}
        </header>
        <div>
          {results.loading && <Loading what="the recorded job" />}
          {results.data !== null &&
            (results.data.github === null ? (
              <p className="notice">
                <strong>Not recorded.</strong> No job from GitHub has been looked at on this installation yet.
              </p>
            ) : (
              <RealJob report={results.data.github} />
            ))}
        </div>
      </section>

      <section aria-labelledby="change" className="aside">
        <header>
          <h2 id="change">What changes in a workflow</h2>
          <p>
            The runner label and the shell. After that, every <code>run:</code> step of the job is covered, and the timeline names the steps
            that are not.
          </p>
        </header>
        <Output className="diff" label="Change to a workflow file">
          <span className="dim">{' jobs:\n   test:\n'}</span>
          <del>{'-    runs-on: ubuntu-latest\n'}</del>
          <ins>
            {'+    runs-on: [self-hosted, midstep]\n+    defaults:\n+      run:\n+        shell: /opt/midstep/bin/midstep-shell {0}\n'}
          </ins>
          <span className="dim">{'     steps:\n'}</span>
        </Output>
      </section>

      <section aria-labelledby="cost" className="aside">
        <header>
          <h2 id="cost">What a point costs</h2>
          <p>A step waits until its point is ready, so capture adds time to the job.</p>
          <p>
            <Link to="/report">Every timing, and how it was measured</Link>
          </p>
        </header>
        <div>
          {results.data?.comparison ? (
            <Compared comparison={results.data.comparison} />
          ) : (
            results.data !== null && (
              <p className="notice">
                <strong>Not measured.</strong> Nobody has compared jobs with and without points on this installation yet.
              </p>
            )
          )}
        </div>
      </section>

      <section aria-labelledby="limits" className="aside">
        <header>
          <h2 id="limits">Limits</h2>
          <p>
            What Midstep does not do. <Link to="/docs/coverage">All of what is covered and what is not</Link>
          </p>
        </header>
        <ul className="list">
          <li>
            Linux x86-64 <code>run:</code> steps only. Actions, container jobs and service containers are not covered.
          </li>
          <li>
            Only a workflow and branch that the owner has enrolled by hand, and only jobs that need no secrets. Pull requests never run.
          </li>
          <li>A step that needs the network cannot be run again, because copies have none.</li>
          <li>A replay is one step, not the workflow. When it passes with your change, still run the full workflow.</li>
          <li>Points are deleted after the retention time, 24 hours unless the owner sets another.</li>
          <li>
            A point holds everything the job’s machine held. Only the owner can open one, and none is ever published.{' '}
            <Link to="/docs/security">Security</Link>
          </li>
        </ul>
      </section>
    </Page>
  );
}

/** The checks that carry the claim at the top of the page. The report has the rest. */
const SAID = ['inspect.memory', 'inspect.postgres', 'job.replay', 'job.patch', 'copy.isolation', 'github.unchanged'];
const TIMES = [
  ['capture_ready_ms', 'until a point is ready'],
  ['inspect_launch_ms', 'until the failed machine is open again'],
  ['replay_launch_ms', 'until a copy starts to run the step again'],
] as const;

function RealJob({ report }: { report: EvidenceReport }) {
  const passed = report.checks.filter((check) => check.result === 'pass');
  return (
    <>
      <dl className="figures">
        {TIMES.map(([metric, words]) => {
          const stat = report.stats.find((s) => s.metric === metric);
          return stat?.median == null ? null : (
            <div key={metric}>
              <dt>{words}</dt>
              <dd>
                {duration(stat.median)}
                <span className="muted">median of {stat.n}</span>
              </dd>
            </div>
          );
        })}
      </dl>
      <dl className="claims">
        {passed
          .filter((check) => SAID.includes(check.id))
          .map((check) => (
            <div key={check.id}>
              <dt>{check.title}</dt>
              <dd>{check.detail}</dd>
            </div>
          ))}
      </dl>
      <p>
        <Link to="/report">
          {passed.length} of {report.checks.length} checks of this job passed
        </Link>
      </p>
    </>
  );
}
