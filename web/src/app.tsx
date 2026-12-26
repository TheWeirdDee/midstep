import { lazy, Suspense } from 'react';
import { Link, NavLink, Outlet, Route, Routes, useLocation } from 'react-router';
import Home from './pages/home.tsx';
import { StatusProvider, useStatus } from './session.tsx';
import { Guard, Loading } from './ui.tsx';

const Walkthrough = lazy(() => import('./pages/walkthrough.tsx'));
const Runs = lazy(() => import('./pages/runs.tsx'));
const Report = lazy(() => import('./pages/report.tsx'));
const Docs = lazy(() => import('./pages/docs.tsx'));
const OwnerArea = lazy(() => import('./pages/owner.tsx'));
const OwnerHome = lazy(() => import('./pages/app.tsx'));
const Run = lazy(() => import('./pages/run.tsx'));
const Inspect = lazy(() => import('./pages/inspect.tsx'));
const Replays = lazy(() => import('./pages/replays.tsx'));
const Settings = lazy(() => import('./pages/settings.tsx'));
const NotFound = lazy(() => import('./pages/not-found.tsx'));

export function App() {
  return (
    <StatusProvider>
      <Routes>
        <Route element={<Frame />}>
          <Route index element={<Home />} />
          <Route path="walkthrough" element={<Walkthrough />} />
          <Route path="runs" element={<Runs />} />
          <Route path="report" element={<Report />} />
          <Route path="docs/:page?" element={<Docs />} />
          <Route path="app" element={<OwnerArea />}>
            <Route index element={<OwnerHome />} />
            <Route path="settings" element={<Settings />} />
            <Route path="runs/:jobId" element={<Run />} />
            <Route path="runs/:jobId/inspect" element={<Inspect />} />
            <Route path="runs/:jobId/replays" element={<Replays />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </StatusProvider>
  );
}

function Frame() {
  const { pathname } = useLocation();
  return (
    <>
      <a className="skip" href="#main">
        Skip to the content
      </a>
      <header className="top">
        <Link to="/" className="brand">
          <svg viewBox="0 0 28 18" aria-hidden="true">
            <path d="M0 5h28M12 5v4q0 5 5 5h11" />
            <circle cx="12" cy="5" r="3.5" />
          </svg>
          Midstep
        </Link>
        <nav aria-label="Main">
          <NavLink to="/walkthrough">Walkthrough</NavLink>
          <NavLink to="/runs">Runs</NavLink>
          <NavLink to="/report">Report</NavLink>
          <NavLink to="/docs">Docs</NavLink>
          <NavLink to="/app">Owner</NavLink>
        </nav>
      </header>
      <Guard at={pathname}>
        <Suspense
          fallback={
            <main id="main">
              <Loading what="the page" />
            </main>
          }
        >
          <Outlet />
        </Suspense>
      </Guard>
      <Foot />
    </>
  );
}

function Foot() {
  const { data } = useStatus();
  return (
    <footer>
      <p>
        {data === null
          ? 'The controller has not said yet whether a cluster is connected.'
          : data.infrastructure.connected
            ? 'Connected to a virtax cluster.'
            : `Infrastructure not connected. ${data.infrastructure.message}`}
      </p>
      <p>
        <a href="https://github.com/TheWeirdDee/midstep">Source on GitHub</a>
        {data !== null && <> · version {data.version}</>}
      </p>
    </footer>
  );
}
