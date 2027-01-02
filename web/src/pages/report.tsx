import type { EvidenceReport, PublicResults } from '@midstep/contract';
import { Fragment } from 'react';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { githubUrl, REPORT, SOURCE } from '../format.ts';
import { Compared, Host, Measures } from '../measures.tsx';
import { Capabilities } from '../capabilities.tsx';
import { Cold, Known, Moved, moved, rightOf, WHERE } from '../known.tsx';
import { Records } from '../records.tsx';
import { Loading, Mark, Page, Problem, Table } from '../ui.tsx';

const RESULT = { pass: ['good', 'Pass'], fail: ['bad', 'Fail'], not_run: ['off', 'Not run'] } as const;

function Checks({ report, name }: { report: EvidenceReport; name: string }) {
  if (report.checks.length === 0) {
    return (
      <p className="notice">
        <strong>Not run.</strong> {report.notMeasured}
      </p>
    );
  }
  return (
    <>
      <p>
        {report.checks.filter((c) => c.result === 'pass').length} of {report.checks.length} passed.
      </p>
      <Table name={name} head={['Check', 'Result', 'What was seen']}>
        {report.checks.map((check) => (
          <tr key={check.id}>
            <th scope="row">{check.title}</th>
            <td>
              <Mark tone={RESULT[check.result][0]}>{RESULT[check.result][1]}</Mark>
            </td>
            <td className="method">{check.detail}</td>
          </tr>
        ))}
      </Table>
    </>
  );
}

/** The files a section was drawn from, as they are in the repository. */
function Raw({ of }: { of: string }) {
  return (
    <p>
      <a href={`${SOURCE}/tree/main/results/${of}`} rel="noreferrer">
        The raw record
      </a>
    </p>
  );
}

/** A job that GitHub gave to a runner of Midstep's, and what was seen in copies of its machine. */
function RealJob({ report }: { report: EvidenceReport }) {
  const url = githubUrl(report.job?.url ?? null);
  return (
    <section aria-labelledby="real">
      <h2 id="real">A real GitHub job</h2>
      <p>
        The demo workflow of this project, run by GitHub on a virtax machine. Its last step fails on purpose.{' '}
        {url !== null && (
          <a href={url} rel="noreferrer">
            The job on GitHub
          </a>
        )}
      </p>
      <Host report={report} />
      <Checks report={report} name="Checks of the real job" />
      <h3>Its timings</h3>
      <Measures report={report} name="Timings of the real job" />
      <Raw of="github" />
    </section>
  );
}

/**
 * Searches for the moment at which a step was lost, where that moment is known. These are the project's own records, built
 * into the page, and not what this installation has measured.
 */
function Searches() {
  const [live, released, patched] = (['live', 'released', 'patched'] as const).map(rightOf);
  return (
    <section aria-labelledby="searches">
      <h2 id="searches">Searches for a moment that is known</h2>
      <p>
        Each step here notes for itself when it was decided, and the <Link to="/docs/onset">search</Link> does not see that note. Its answer
        was right {live!.right} of {live!.of} times on our server. In our lab it was right {released!.right} of {released!.of} times on
        virtax as released, and {patched!.right} of {patched!.of} with our patch. These are the project’s records of 2 January 2027, made
        with planted steps and without GitHub.
      </p>
      {(['live', 'released', 'patched'] as const).map((where) => (
        <Fragment key={where}>
          <h3>{WHERE[where]}</h3>
          <Known where={where} />
        </Fragment>
      ))}
      <Raw of="onset" />
      <h3 id="copies">Copies against the original</h3>
      <p>
        Why the lab’s answers were wrong: a copy starts with memory that is not there yet, and that alone decides a narrow race. The first
        process here starts 3 ms before the second and should always win. virtax <a href={REPORT}>confirmed</a> that this is by design, and
        now documents it. <Link to="/docs/cold-copies">The whole story</Link>
      </p>
      <Cold times />
      <Raw of="cold" />
    </section>
  );
}

/** Copies on another worker than their original. Also the project's own records, built into the page. */
function Elsewhere() {
  const { routes } = moved;
  return (
    <section aria-labelledby="elsewhere">
      <h2 id="elsewhere">On another worker</h2>
      <p>
        A step fails on one worker, and the copies are started on the other. Each has to have the same value in memory, the same process,
        the same start of the kernel and the same Postgres with the same rows, and the step has to end in it with the same exit code and the
        same output. Where a copy runs is asked of virtax. One on the wrong worker ends the test. A copy tried {routes[0]!.tried} ways out
        each time and reached {routes.every((route) => route.reached === 0) ? 'nothing' : 'something'}.{' '}
        <Link to="/docs/another-worker">How it was tested</Link>
      </p>
      <Moved />
      <p className="muted">
        In our lab, 2 January 2027: two virtual machines on one server, virtax 0.1.30 as released, the shared storage on worker A. The
        server itself and the storage were never lost. The times are medians of this lab, and say nothing about virtax on real servers.
      </p>
      <Raw of="portable" />
    </section>
  );
}

export default function Report() {
  const results = useLoad<PublicResults>('/api/public/results');
  const report = results.data?.report;
  const github = results.data?.github ?? null;
  return (
    <Page
      title="Evidence"
      lead="Written from the last recorded runs, by the commands that ran them. A run that did not happen leaves an empty table, not an estimate."
    >
      {results.loading && <Loading what="the report" />}
      {results.error !== null && <Problem error={results.error} retry={results.reload} />}
      {report !== undefined && (
        <>
          {github !== null && <RealJob report={github} />}
          {results.data?.comparison && (
            <section aria-labelledby="compared">
              <h2 id="compared">Whole jobs with and without points</h2>
              <Compared comparison={results.data.comparison} full />
              <Raw of="workflow" />
            </section>
          )}
          <section aria-labelledby="mechanism">
            <h2 id="mechanism">The mechanism, without GitHub</h2>
            <p>A driver plays the part of GitHub’s runner and gives the machine more steps, faults and limits than one job has.</p>
            <Host report={report} />
            <h3>Timings</h3>
            <Measures report={report} />
            {report.stats.length > 0 && (
              <p className="muted">
                Median and p95 are nearest-rank: each is a value that was measured. p95 is left out below 20 samples, where it would only be
                the highest one.
              </p>
            )}
            <h3>Checks</h3>
            <Checks report={report} name="Checks" />
            <Raw of="" />
          </section>
        </>
      )}
      <Searches />
      <Elsewhere />
      {results.data !== null && (
        <section aria-labelledby="records">
          <h2 id="records">Every recorded run</h2>
          <p>The tables above show some of these in full. The others are kept as they were written.</p>
          <Records records={results.data.records} />
        </section>
      )}
      <section aria-labelledby="evidence">
        <h2 id="evidence">What stands behind each part</h2>
        <p>
          Inspection and replay stay off until this installation’s own cluster has shown that they are safe there. No setting overrides
          that.
        </p>
        <Capabilities />
      </section>
    </Page>
  );
}
