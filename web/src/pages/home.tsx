import type { PublicResults } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { Host, Measures } from '../measures.tsx';
import { Siding, Timetable } from '../timetable.tsx';
import { Loading, Page, Problem } from '../ui.tsx';

const TITLES = { before: 'Before', ran: 'Runs', exit: 'Exit', after: 'After' };

export default function Home() {
  const results = useLoad<PublicResults>('/api/public/results');
  return (
    <Page
      title="Step back into the failed job."
      tab="Step back into the failed job"
      lead="Midstep runs GitHub Actions jobs in virtax microVMs. It captures the machine just before a step and again when the step fails. You can open the failed machine with its processes and database still running, or run that one step again in an isolated copy."
    >
      <p className="ways">
        <Link className="button" to="/docs/install">
          Set it up
        </Link>
        <Link to="/runs">See recorded runs</Link>
      </p>

      <section aria-labelledby="demo">
        <h2 id="demo">What happens to a job</h2>
        <p>This is the demo workflow in the repository. Its last step fails on purpose.</p>
        <Timetable
          label="The steps of the demo job"
          titles={TITLES}
          stops={[
            { key: 'setup', kind: 'through', name: 'Set up job', note: 'Not covered. GitHub’s runner does this itself.' },
            {
              key: 'checkout',
              kind: 'through',
              name: 'actions/checkout',
              note: 'Not covered. Steps that use an action run without a point.',
            },
            {
              key: 'postgres',
              kind: 'covered',
              name: 'Start Postgres and the keeper',
              note: 'The keeper is a process that holds a random value in memory and nowhere else.',
              before: 'Point',
              ran: 'After the point is ready',
              exit: <span className="mono">0</span>,
              after: 'None. The next point replaces the first one.',
            },
            {
              key: 'orders',
              kind: 'failed',
              name: 'Check the orders',
              note: 'One made-up order is a refund, and the check does not expect refunds.',
              before: 'Point',
              ran: 'After the point is ready',
              exit: <span className="mono bad">1</span>,
              after: 'Point, before GitHub hears of the failure',
              sidings: (
                <>
                  <Siding>
                    <h3>Open the failed machine</h3>
                    <p>
                      Starts from the point after the step. The same Postgres is still up, the keeper still has its value, and the files are
                      as the step left them.
                    </p>
                  </Siding>
                  <Siding>
                    <h3>Run the step again</h3>
                    <p>
                      Starts from the point before the step, in a new copy for each attempt, up to 20 times. You can add a small source
                      change from the same branch.
                    </p>
                  </Siding>
                </>
              ),
            },
          ]}
        />
        <p className="muted">
          A copy has no network at all. It never becomes the original runner, and it cannot report to GitHub as the job.{' '}
          <Link to="/docs/mechanism">How that is enforced</Link>
        </p>
      </section>

      <section aria-labelledby="change">
        <h2 id="change">What changes in a workflow</h2>
        <p>
          Two things: the runner label and the shell. After that, every <code>run:</code> step of the job is covered, and the timeline names
          the steps that are not.
        </p>
        <pre className="diff" tabIndex={0} aria-label="Change to a workflow file">
          <span>{' jobs:\n   test:\n'}</span>
          <del>{'-    runs-on: ubuntu-latest\n'}</del>
          <ins>
            {'+    runs-on: [self-hosted, midstep]\n+    defaults:\n+      run:\n+        shell: /opt/midstep/bin/midstep-shell {0}\n'}
          </ins>
          <span>{'     steps:\n'}</span>
        </pre>
      </section>

      <section aria-labelledby="cost">
        <h2 id="cost">What a point costs</h2>
        <p>
          A step waits until its point is ready, so capture adds time to the job. These are the timings of the last recorded run.{' '}
          <Link to="/report">Full report</Link>
        </p>
        {results.loading && <Loading what="the last recorded run" />}
        {results.error !== null && <Problem error={results.error} retry={results.reload} />}
        {results.data !== null && (
          <>
            <Host report={results.data.report} />
            <Measures
              report={results.data.report}
              only={['capture_ready_ms', 'step_wall_ms:rolling', 'step_wall_ms:disabled', 'inspect_launch_ms', 'replay_launch_ms']}
            />
          </>
        )}
      </section>

      <section aria-labelledby="limits">
        <h2 id="limits">Limits</h2>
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
