import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import Home from './pages/home.tsx';
import { StatusProvider } from './session.tsx';
import { Site } from './site.tsx';
import { Part } from './ui.tsx';

const Walkthrough = lazy(() => import('./pages/walkthrough.tsx'));
const Live = lazy(() => import('./pages/live.tsx'));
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
const Moment = lazy(() => import('./console/moment.tsx'));
const Repositories = lazy(() => import('./console/repositories.tsx'));
const Connect = lazy(() => import('./console/connect.tsx'));
const Repository = lazy(() => import('./console/repository.tsx'));
const Points = lazy(() => import('./console/points.tsx'));
const Cluster = lazy(() => import('./console/cluster.tsx'));
const Evidence = lazy(() => import('./console/evidence.tsx'));
const Settings = lazy(() => import('./console/settings.tsx'));

/** Two places: a site for everybody, which shows recordings and the one machine an owner has opened, and a console for whoever is approved, which reaches machines. */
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
          <Route path="runs/:jobId/moment" element={<Moment />} />
          <Route path="repositories" element={<Repositories />} />
          <Route path="repositories/connect" element={<Connect />} />
          <Route path="repositories/:id" element={<Repository />} />
          <Route path="points" element={<Points />} />
          <Route path="cluster" element={<Cluster />} />
          <Route path="evidence" element={<Evidence />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route element={<Site />}>
          <Route index element={<Home />} />
          <Route path="walkthrough" element={<Walkthrough />} />
          <Route path="live" element={<Live />} />
          <Route path="runs" element={<Recordings />} />
          <Route path="report" element={<Report />} />
          <Route path="docs/:page?" element={<Docs />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </StatusProvider>
  );
}
