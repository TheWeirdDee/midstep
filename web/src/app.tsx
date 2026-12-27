import { lazy } from 'react';
import { Link, NavLink, Outlet, Route, Routes } from 'react-router';
import { SOURCE } from './format.ts';
import Home from './pages/home.tsx';
import { StatusProvider, useStatus } from './session.tsx';
import { Brand, Part } from './ui.tsx';

const Walkthrough = lazy(() => import('./pages/walkthrough.tsx'));
const Recordings = lazy(() => import('./pages/recordings.tsx'));
const Report = lazy(() => import('./pages/report.tsx'));
const Docs = lazy(() => import('./pages/docs.tsx'));
const NotFound = lazy(() => import('./pages/not-found.tsx'));
const Console = lazy(() => import('./console/shell.tsx'));
const Overview = lazy(() => import('./console/overview.tsx'));
const Runs = lazy(() => import('./console/runs.tsx'));
const Run = lazy(() => import('./console/run.tsx'));
const Inspect = lazy(() => import('./console/inspect.tsx'));
const Replays = lazy(() => import('./console/replays.tsx'));
const Points = lazy(() => import('./console/points.tsx'));
const Cluster = lazy(() => import('./console/cluster.tsx'));
const Evidence = lazy(() => import('./console/evidence.tsx'));
const Settings = lazy(() => import('./console/settings.tsx'));

/** Two places: a site for everybody, which shows recordings, and a console for the owner, which reaches machines. */
export function App() {
  return (
    <StatusProvider>
      <a className="skip" href="#main">
        Skip to the content
      </a>
      <Routes>
        <Route
          path="app"
          element={
            <Part>
              <Console />
            </Part>
          }
        >
          <Route index element={<Overview />} />
          <Route path="runs" element={<Runs />} />
          <Route path="runs/:jobId" element={<Run />} />
          <Route path="runs/:jobId/inspect" element={<Inspect />} />
          <Route path="runs/:jobId/replays" element={<Replays />} />
          <Route path="points" element={<Points />} />
          <Route path="cluster" element={<Cluster />} />
          <Route path="evidence" element={<Evidence />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route element={<Site />}>
          <Route index element={<Home />} />
          <Route path="walkthrough" element={<Walkthrough />} />
          <Route path="runs" element={<Recordings />} />
          <Route path="report" element={<Report />} />
          <Route path="docs/:page?" element={<Docs />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </StatusProvider>
  );
}

function Site() {
  return (
    <div className="site">
      <header className="top">
        <Brand to="/" />
        <nav aria-label="Main">
          <NavLink to="/walkthrough">Walkthrough</NavLink>
          <NavLink to="/runs">Runs</NavLink>
          <NavLink to="/report">Report</NavLink>
          <NavLink to="/docs">Docs</NavLink>
        </nav>
        <Link className="button" to="/app">
          Console
        </Link>
      </header>
      <Part>
        <Outlet />
      </Part>
      <Foot />
    </div>
  );
}

/** What on this site is live: nothing but this. */
function Foot() {
  const { data } = useStatus();
  return (
    <footer>
      <p>
        {data === null
          ? 'The controller has not said yet whether a cluster is connected.'
          : data.infrastructure.connected
            ? 'This server is connected to a virtax cluster.'
            : `Infrastructure not connected. ${data.infrastructure.message}`}{' '}
        What the pages show is recorded.
      </p>
      <p>
        <a href={SOURCE}>Source on GitHub</a>
        {data !== null && (
          <>
            {' '}
            · version {data.version}
            {data.commit !== null && (
              <>
                , commit <span className="mono">{data.commit.slice(0, 10)}</span>
              </>
            )}
          </>
        )}
      </p>
    </footer>
  );
}
