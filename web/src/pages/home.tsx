import { atSeconds, completedOf } from '@midstep/contract/moment';
import { startTransition, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import workflow from '../../../.github/workflows/midstep-demo.yml?raw';
import { Pairs } from '../charts.tsx';
import { brief, FILM, REPORT, SOURCE } from '../format.ts';
import { Flow } from '../home/flow.tsx';
import { Moments } from '../home/moments.tsx';
import { Specimen } from '../home/specimen.tsx';
import { Cold, cold, Moved, moved, rightOf, shown as search } from '../known.tsx';
import { Picture, Tried } from '../searched.tsx';
import { useStatus } from '../session.tsx';
import { bad, check, compared, median, orders, packets, passed, recording, stat } from '../recording.ts';
import { Copy, Output, Source, Table, useTitle } from '../ui.tsx';
import '../styles/home.css';

const { stock, broker, comparison, checks } = recording;
const whole = (n: number) => n.toLocaleString('en-GB');
const day = (iso: string) => brief(iso).replace(/,.*/, '');

/** Whether this visit has shown the page before. */
let shown = false;

/**
 * Whether to draw what is below the first screen. On a slow phone that takes as long as everything before it, so on the
 * first page of a visit it comes right after the first paint. Who comes for one place on the page, or comes back to the
 * page, gets all of it at once, because the browser has to scroll there.
 */
function useRest(): boolean {
  const { hash } = useLocation();
  const [rest, setRest] = useState(shown);
  useEffect(() => {
    shown = true;
    let timer = 0;
    // A frame is drawn after this callback, and the timer comes after that.
    const frame = requestAnimationFrame(() => (timer = window.setTimeout(() => startTransition(() => setRest(true)))));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, []);
  return rest || hash !== '';
}

/** Every part answers one question, in the order in which somebody asks who has not heard of Midstep. */
export default function Home() {
  const heading = useTitle('Debug the failure, not the entire pipeline');
  const rest = useRest();
  // Offered from the first paint on. It goes away only where the server says that no machine is open.
  const live = useStatus().data?.live !== false;
  return (
    <main id="main" className="home">
      <header className="hero">
        <div className="wrap">
          <div className="says">
            <h1 ref={heading} tabIndex={-1}>
              <span>Debug the failure.</span> <span>Not the entire pipeline.</span>
            </h1>
            <p className="lead">
              Midstep preserves the runtime state of supported GitHub Actions shell steps on virtax. Inspect the failed environment, test a
              source fix, and replay just the failing step in an isolated copy. If the step is flaky, find the moment at which the run was
              lost.
            </p>
            <div className="actions">
              {live && (
                <Link className="button first" to="/live">
                  Open a failed machine, live
                </Link>
              )}
              <Link className={live ? 'button' : 'button first'} to="/walkthrough">
                Explore a recorded run
              </Link>
            </div>
            <p className="muted">
              <a href={FILM}>Watch the film, 3 minutes</a> · <a href={SOURCE}>Open source</a> · <Link to="/#virtax">Built on virtax</Link>,
              and <Link to="/#finding">we measured where its copies differ</Link>
            </p>
          </div>
          <Specimen />
        </div>
      </header>

      {rest && <Rest />}
    </main>
  );
}

function Rest() {
  return (
    <>
      <Problem />
      <Lost />
      <Finding />
      <Why />

      <section aria-labelledby="workflow" className="wrap">
        <h2 id="workflow">From failed test to reproducible experiment.</h2>
        <Moments />
      </section>

      <Flaky />
      <Elsewhere />

      <section aria-labelledby="how-it-works" className="deep">
        <div className="wrap">
          <header className="head">
            <h2 id="how-it-works">A CI runner cannot be allowed to wake up twice.</h2>
            <p>
              A copy of a machine’s memory is a copy of the runner in it, with its session on GitHub. If it went on, one job would run in
              two places. So the step is captured while it asks for permission, and only the original is ever given it.
            </p>
          </header>
          <Flow />
          <div className="invariants">
            <div>
              <h3>The original runs its step once</h3>
              <p>
                GitHub gets the exit code of that one run. In the recorded job the database had counted one, and GitHub’s record was the
                same afterwards.
              </p>
            </div>
            <div>
              <h3>A copied runner never goes on</h3>
              <p>
                A copy starts with every way out denied, and the broker tells it to hold. At most the one step that you asked for runs in
                it, without the runner. In the recorded run the copies sent {packets} packets, and none got past the server.
              </p>
            </div>
            <div>
              <h3>Looking and trying are kept apart</h3>
              <p>
                An inspection and each attempt get a copy of their own, with an owner, a time limit and a clean-up. They share nothing they
                can write to.
              </p>
            </div>
          </div>
          <p className="muted">
            Why not a cache, or a snapshot of the files? Those bring back what was on the disk. The running Postgres server, its connections
            and a value that a process kept in memory would be gone. This was seen in tests and recorded runs. It is not a proof.{' '}
            <Link to="/docs/mechanism">All of the mechanism</Link>
          </p>
        </div>
      </section>

      <Proof />
      <Add />
      <Scope />

      <section aria-labelledby="last" className="wrap last">
        <h2 id="last">See what a failed job leaves behind.</h2>
        <div className="actions">
          <Link className="button first" to="/walkthrough">
            Explore a recorded run
          </Link>
          <a className="button" href={SOURCE}>
            View source
          </a>
        </div>
      </section>
    </>
  );
}

const FLAKY = 'https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html';
const HOSTED = 'https://docs.github.com/en/actions/how-tos/manage-runners/github-hosted-runners/use-github-hosted-runners';
const INSTEAD = [
  ['You read the log.', 'It says what failed. It does not say why.'],
  ['You run the test on your computer.', 'It passes. Your computer is not that machine.'],
  ['You print more, push, and wait for the whole job again.', 'A new machine, built from nothing, to ask one question.'],
  ['This time it passes.', 'The bug did not go away. The chance to look at it did.'],
  ['You press “Re-run” until it is green, and merge.', 'The bug ships. It will be back.'],
] as const;

/** What a failed test costs without Midstep. */
function Problem() {
  return (
    <section aria-labelledby="problem" className="wrap problem">
      <header className="head">
        <h2 id="problem">
          <span>The test failed.</span> <span>The machine that knew why is gone.</span>
        </h2>
        <p>
          The row that was wrong. The process that hung. The value that was only ever in memory. GitHub{' '}
          <a href={HOSTED}>removes its machine</a> when the job ends, and all of that goes with it. You are left with a log, and a log has
          only what somebody thought of printing before anything was wrong.
        </p>
      </header>
      <div className="instead">
        <ol aria-label="What is done instead">
          {INSTEAD.map(([what, then]) => (
            <li key={what}>
              <strong>{what}</strong> {then}
            </li>
          ))}
        </ol>
        <div>
          <dl>
            <div>
              <dt>of the changes from pass to fail in Google’s CI involved a flaky test</dt>
              <dd>84%</dd>
            </div>
            <div>
              <dt>of Google’s tests were flaky to some degree</dt>
              <dd>~16%</dd>
            </div>
          </dl>
          <blockquote cite={FLAKY}>“It is quite common to ignore legitimate failures in flaky tests.”</blockquote>
          <p className="muted">
            <a href={FLAKY}>Google Testing Blog</a>, May 2016
          </p>
        </div>
      </div>
      <p className="turn">
        A re-run is another machine. So is your laptop. A cache brings back files, and a core dump one process. To know why, you need{' '}
        <strong>that machine, at that moment, as often as you like.</strong>
      </p>
    </section>
  );
}

/** What was found in virtax, with the original, the copy and the changed copy side by side. */
function Finding() {
  const [live, , patched] = cold;
  const [before, after] = [rightOf('released'), rightOf('patched')];
  return (
    <section aria-labelledby="finding" className="wrap aside finding">
      <header>
        <h2 id="finding">A copy keeps the state, and not the timing. We measured it.</h2>
        <p>
          A race between two processes was won {live!.original.passed} of {live!.original.of} times in the original machine, and{' '}
          {live!.copies.passed} of {live!.copies.of} times in copies of it. virtax fetches a copy’s memory when something first touches it,
          and that takes long enough to change who wins. The failure looks real.
        </p>
        <p>
          <a href={REPORT}>virtax confirmed it</a>: this is by design, because it makes a start take milliseconds.{' '}
          <a href="https://docs.virtax.dev/concepts/points">Its documentation</a> now says that a race or a timeout can come out differently
          in a copy.
        </p>
        <p>
          As an experiment we changed virtax so that the memory is there before the copy runs. In our lab, copies then won{' '}
          {patched!.copies.passed} of {patched!.copies.of}. Searches for the known moment of a flaky failure went from {before.right} of{' '}
          {before.of} right to {after.right} of {after.of}.
        </p>
        <p>
          <Link to="/docs/cold-copies">The whole story</Link> · <a href={`${SOURCE}/tree/main/patches/virtax-settle`}>The patch</a> ·{' '}
          <Link to="/report#copies">The evidence</Link>
        </p>
      </header>
      <div>
        <Cold times />
        <p className="muted">
          The patch is ours and not a part of virtax, and it has a price. In the lab, making a copy took 2.4 s with it instead of 15 ms, and
          each copy needed 168 MiB that copies otherwise share. It is for virtax 0.1.30 and has run only in our lab, a virtual machine
          inside our server. This site runs virtax as released. Shown for this race on nested virtual machines, and not measured on bare
          metal.
        </p>
        <p className="muted">
          <code>npm run cold-copies</code> checks it on your own cluster.
        </p>
      </div>
    </section>
  );
}

const NEEDS = [
  [
    'Keep a running machine as it is at one moment',
    'Points, which hold the disk and the memory while the machine goes on',
    'The database and the processes are gone with the runner',
  ],
  [
    'Run a step again from that moment, many times',
    'Machines from a point, each with disks and a network of its own',
    'Every attempt builds the environment anew, and may not get the same one',
  ],
  [
    'Tell the original from its copies',
    'Host services, which ask the worker and not the machine who is calling',
    'A copied runner goes on, and the step runs twice',
  ],
  [
    'Keep a copy from reaching anybody',
    'Egress rules that are part of the request that makes the machine',
    'A copy can act before a rule is in place',
  ],
  [
    'Look into a machine that has no network',
    'A management channel for commands and terminals',
    'The copy needs a way in, and then has a way out',
  ],
  ['Open a failure when its worker is gone', 'Points in storage that all workers share', 'The state is on one worker, and is lost with it'],
] as const;

function Why() {
  return (
    <section aria-labelledby="virtax" className="wrap">
      <header className="head">
        <h2 id="virtax">Why virtax?</h2>
        <p>
          A cache brings back files. Midstep has to bring back a machine that was running, as often as it is asked, and make sure that no
          copy acts as if it were the original. Take virtax away, and what remains is a list of job names.
        </p>
      </header>
      <Table name="What Midstep needs virtax for" head={['Midstep has to', 'virtax has', 'Without it']}>
        {NEEDS.map(([need, has, without]) => (
          <tr key={need}>
            <th scope="row">{need}</th>
            <td>{has}</td>
            <td className="no">{without}</td>
          </tr>
        ))}
      </Table>
      <p>
        <Link to="/docs/virtax">How Midstep uses virtax, call by call</Link>
      </p>
    </section>
  );
}

/** The point is kept apart from the worker that it was taken on. */
function Elsewhere() {
  const { lost, routes } = moved;
  const [good, of] = [routes.reduce((n, r) => n + r.other.good, 0), routes.reduce((n, r) => n + r.other.of, 0)];
  return (
    <section aria-labelledby="elsewhere" className="wrap aside elsewhere">
      <header>
        <h2 id="elsewhere">The worker died too? Open the machine on another one.</h2>
        <p>
          virtax keeps a point in storage that its workers share. So we let a step fail on one worker and told virtax to start each copy on
          the other. {good} of {of} copies had the same value in memory, the same processes and the same Postgres, not restarted. The step
          failed in them with the same exit code and the same output.
        </p>
        <p>
          Then we killed the virtual machine of the worker where a step had just failed, before anything was copied. The failed machine
          opened on the other worker {lost.good} of {lost.of} times.
        </p>
        <p>
          <Link to="/docs/another-worker">How it was tested</Link> · <Link to="/report#elsewhere">The evidence</Link>
        </p>
      </header>
      <div>
        <Moved />
        <p className="muted">
          In our lab, with virtax 0.1.30 as released. Both workers were virtual machines on one server, and the shared storage was on worker
          A, which stayed. So this is the loss of a worker, and not of a server. This site has one worker.
        </p>
        <p className="muted">
          <code>npm run judge-portable</code> does it on your own cluster. A copy on the wrong worker ends the test.
        </p>
      </div>
    </section>
  );
}

/** A search for the moment at which a run was lost, as it was recorded. */
function Flaky() {
  const { last, first } = search.verdict!;
  return (
    <section aria-labelledby="flaky" className="wrap flaky">
      <header className="head">
        <h2 id="flaky">When did the flaky test go wrong?</h2>
        <p>
          A flaky step is often lost long before it fails. Midstep captures it again and again while it runs, until a run fails. Then it
          starts copies of those moments and lets each run to its end. While some still pass, nothing was lost yet.
        </p>
      </header>
      <Picture search={search} endMs={search.endMs} exitCode={search.exitCode} />
      <p>
        This run failed at {atSeconds(search.endMs)}. From {atSeconds(last!.atMs)}, {last!.passed} of {completedOf(last!)} copies still
        passed. From {atSeconds(first!.atMs)}, {first!.passed} of {completedOf(first!)} did. The step had noted for itself that it was
        decided at {atSeconds(search.trueMs)}, which the search is not told.
      </p>
      <details>
        <summary>Every moment that was tried</summary>
        <Tried search={search} endMs={search.endMs} exitCode={search.exitCode} />
      </details>
      <p className="muted">
        Recorded on our server on {day(search.at)}, with a step that we made for this and no GitHub job. An owner starts a search in the
        console. It says when, and lists what changed then. It does not say why.{' '}
        <Link to="/docs/onset">How it works, and what it cannot say</Link> · <Link to="/report#searches">Every search</Link>
      </p>
    </section>
  );
}

function Lost() {
  return (
    <section aria-labelledby="lost" className="wrap">
      <h2 id="lost">
        <span>The logs survive.</span> <span>The environment doesn’t.</span>
      </h2>
      <div className="lives">
        <div className="life">
          <h3>A typical ephemeral runner</h3>
          <ol>
            <li>Set up</li>
            <li>Seed the database</li>
            <li className="failed">The test fails</li>
            <li className="end">Runner removed</li>
          </ol>
          <div className="left">
            <p className="muted">What is left</p>
            <ul>
              <li>The log</li>
            </ul>
            <p>To look closer, run it all again from the beginning.</p>
          </div>
        </div>
        <div className="life">
          <h3>The same job with Midstep</h3>
          <ol>
            <li>Set up</li>
            <li>Seed the database</li>
            <li className="point">Point</li>
            <li className="failed">The test fails</li>
            <li className="point">Point</li>
            <li className="end">Runner removed</li>
          </ol>
          <div className="left">
            <p className="muted">What is left</p>
            <ul>
              <li>The log</li>
              <li className="copied">The machine as it failed, to look into</li>
              <li className="copied">The machine before the test, to run that step again</li>
            </ul>
          </div>
        </div>
      </div>
      <p className="muted">
        The first is the usual life of a runner that is made for one job and removed afterwards. Not every CI product works like that. The
        points are kept for 24 hours unless the owner sets another time.
      </p>

      <div className="story">
        <header>
          <h3>One refund, still there</h3>
          <p>
            The recorded job failed because of order {bad.id}. Its log has that one line, and says nothing of the other {orders.length - 1}{' '}
            orders or of what was running. After the job’s machine was deleted, the database in a copy of it still had all {orders.length}.
          </p>
          <Source report={{ generatedAt: recording.at, gitSha: recording.sha, job: { url: recording.url } as never }} />
        </header>
        <div>
          <p className="muted">What GitHub kept</p>
          <Output label="What the failed step printed on GitHub">{recording.scenes['log.failed']?.trimEnd()}</Output>
        </div>
        <div>
          <p className="muted">What the copy still had</p>
          <Table name="Orders in the copy" head={['Order', 'Kind', 'Cents']}>
            {orders.map((order) => (
              <tr key={order.id} className={order === bad ? 'bad' : undefined}>
                <td className="num">{order.id}</td>
                <td>{order.kind}</td>
                <td className="num">{order.cents}</td>
              </tr>
            ))}
          </Table>
        </div>
      </div>
    </section>
  );
}

const TIMES = [
  ['capture_ready_ms', 'until a point is ready'],
  ['inspect_launch_ms', 'until a copy is open to look into'],
  ['replay_launch_ms', 'until a copy starts to run the step again'],
] as const;
/** The checks that carry what this page says. The report has the rest. */
const SAID = ['inspect.memory', 'inspect.postgres', 'job.replay', 'copy.isolation', 'github.unchanged'] as const;

function Proof() {
  const raw = (path: string) => `${SOURCE}/blob/main/results/${path}`;
  const { host } = recording;
  return (
    <section aria-labelledby="proof" className="wrap">
      <header className="head">
        <h2 id="proof">Measured on a real virtax cluster.</h2>
        <p>
          The demo job of this repository, run by GitHub Actions. It fails on purpose, so an attempt that ends with exit code 1 is the bug
          found again, not a fault of Midstep.
        </p>
      </header>
      <Source report={{ generatedAt: recording.at, gitSha: recording.sha, job: { url: recording.url } as never }} />
      <dl className="figures">
        {TIMES.map(([metric, words]) => (
          <div key={metric}>
            <dt>{words}</dt>
            <dd>
              {median(metric)}
              <span className="muted">median of {stat(metric).n}</span>
            </dd>
          </div>
        ))}
        <div>
          <dt>packets of the copies that got past the server</dt>
          <dd>
            0<span className="muted">of {packets} seen</span>
          </dd>
        </div>
      </dl>
      <dl className="claims">
        {SAID.map((id) => (
          <div key={id}>
            <dt>{check(id).title}</dt>
            <dd>{check(id).detail}</dd>
          </div>
        ))}
      </dl>

      <div className="aside">
        <header>
          <h3>Three records, kept apart</h3>
          <p>
            Only the first has GitHub in it. The other two give the machine more faults and limits than one job has. The automated tests use
            a stand-in for the cluster, and are not counted here.
          </p>
          <p>
            <Link to="/report">Every check and every number</Link>
          </p>
        </header>
        <Table name="Records" head={['What ran', 'Checks passed', 'Recorded', 'With commit', 'Files']}>
          {[
            { what: 'A real job of GitHub Actions', passed, total: checks.length, at: recording.at, sha: recording.sha, path: 'github' },
            { what: 'The driver, on a stock image', ...stock, path: '' },
            { what: 'The driver, through the host broker', ...broker, path: 'broker' },
          ].map((row) => (
            <tr key={row.path}>
              <th scope="row">{row.what}</th>
              <td className="num">
                {row.passed} of {row.total}
              </td>
              <td className="num">{day(row.at)}</td>
              <td className="num">{row.sha.slice(0, 7)}</td>
              <td className="num">
                <a href={raw(`${row.path}/README.md`.replace(/^\//, ''))}>report</a>{' '}
                <a href={raw(`${row.path}/summary.json`.replace(/^\//, ''))}>json</a>
              </td>
            </tr>
          ))}
        </Table>
      </div>

      <div className="aside">
        <header>
          <h3>What it costs the job</h3>
          <p>
            GitHub ran the same job {comparison.stats[0]?.n} times with points and as often without, in turns. With points it took{' '}
            {whole(compared('compare_job_extra_ms'))} ms longer in the median, for a job of {whole(compared('compare_job_ms:off'))} ms.
          </p>
          <p>
            It also wrote more to the server’s disk: {whole(comparison.writtenMiB.on)} MiB during a job, and{' '}
            {whole(comparison.writtenMiB.off)} MiB without points.
          </p>
          <p>
            <a href={comparison.url}>The run on GitHub</a> · <a href={raw('workflow/README.md')}>Every job of it</a>
          </p>
        </header>
        <Pairs stats={comparison.stats} />
      </div>
      <p className="muted">
        All of this is from one server with {host.workers} virtax worker,{' '}
        {host.virtualization === 'nested' ? 'itself a virtual machine' : host.virtualization}, {host.architecture}, build{' '}
        <span className="mono">{host.virtaxBuild}</span>. Two workers were only tried <Link to="/#elsewhere">in our lab</Link>. Bare metal,
        other machines and code from strangers have not been tried. The medians of 3 are from three captures and three copies of that one
        job.
      </p>
    </section>
  );
}

const EXCERPT = workflow.slice(workflow.indexOf('jobs:')).trimEnd();
/** What makes a job one of Midstep's: the runner that it asks for, and the shell of its steps. */
const OURS = /^\s+(runs-on:|defaults:|run:$|shell:)/;

function Add() {
  return (
    <section aria-labelledby="add" className="wrap aside">
      <header>
        <h2 id="add">Add Midstep to a supported GitHub Actions job.</h2>
        <p>The marked lines are what a job needs. The rest is the demo job of this repository, as it is.</p>
        <ol className="needs">
          <li>
            A Linux server with virtax, and Midstep’s controller and host broker on it. <Link to="/docs/install">Install</Link>
          </li>
          <li>
            A GitHub App of your own. It registers a runner for each job and removes it. <Link to="/docs/github-app">Connect GitHub</Link>
          </li>
          <li>
            Your repository, connected in the console. It reads your workflow file and says what is missing. The job may use no secrets.{' '}
            <Link to="/docs/coverage">What is covered</Link>
          </li>
        </ol>
        <p>
          To look around first, <code>npm ci && npm run build && npm start</code> serves this site with its recordings. It needs no cluster
          and no account.
        </p>
      </header>
      <div className="yaml">
        <div className="bar">
          <a className="mono" href={`${SOURCE}/blob/main/.github/workflows/midstep-demo.yml`}>
            .github/workflows/midstep-demo.yml
          </a>
          <Copy text={`${EXCERPT}\n`} />
        </div>
        <Output label="The job in the workflow file">
          {EXCERPT.split('\n').map((line, n) => {
            const ours = OURS.test(line) && !line.includes('./');
            return ours ? <mark key={n}>{`${line}\n`}</mark> : <span key={n}>{`${line}\n`}</span>;
          })}
        </Output>
      </div>
    </section>
  );
}

const ENFORCED = [
  ['No way out', 'The request that creates a copy denies all egress, and the machine is read back before it is used.'],
  ['No permission', 'Who is asking is decided by the virtax worker, and a copy is told to hold.'],
  ['No runner', 'Every program of the copied runner is ended before anybody gets in.'],
  [
    'By name only',
    'Whoever runs the server names who may sign in, and each sees their own repositories. Without signing in you see recordings, and the one failed machine that is open to everybody, if there is one.',
  ],
  ['An end', 'Copies, points and queues have limits and a time to live. The controller looks for leftovers once a minute.'],
] as const;
const SUPPORTED = [
  ['Steps', 'run: with the Midstep shell', 'uses: actions, and run: with another shell. They run, without points'],
  ['Jobs', 'Linux x86-64, on a runner of Midstep’s', 'Container jobs, service containers, Windows, macOS, arm64'],
  ['Started by', 'Hand, push or schedule, on the connected branch', 'Pull requests'],
  ['Secrets', 'Jobs that need none', 'Jobs with secrets'],
  [
    'Replay',
    'A step that needs no network, with or without a change to the source',
    'Changes to dependencies, migrations, build files or workflows',
  ],
] as const;

function Scope() {
  return (
    <section aria-labelledby="scope" className="wrap">
      <h2 id="scope">
        <span>Inspect the environment.</span> <span>Don’t revive the original runner.</span>
      </h2>
      <div className="scope">
        <div>
          <h3>What keeps a copy a copy</h3>
          <dl className="claims">
            {ENFORCED.map(([title, words]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{words}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="boundary">
          <h3>Where that ends</h3>
          <ul className="list">
            <li>A point holds all that the job’s machine held. Treat it as a secret.</li>
            <li>Whoever runs the server can read everything on it, and so has to be trusted.</li>
            <li>A copy can still reach the host broker, which answers hold, and virtax’s own name server.</li>
            <li>A fault in the hypervisor is outside what Midstep can catch. Use it for your own code, not for code from strangers.</li>
          </ul>
          <p>
            <Link to="/docs/security">Security</Link>
          </p>
        </div>
      </div>
      <Table name="What is supported" head={['', 'Supported', 'Not supported']}>
        {SUPPORTED.map(([what, yes, no]) => (
          <tr key={what}>
            <th scope="row">{what}</th>
            <td>{yes}</td>
            <td className="no">{no}</td>
          </tr>
        ))}
      </Table>
      <p>
        <Link to="/docs/coverage">All of what is covered and what is not</Link>
      </p>
    </section>
  );
}
