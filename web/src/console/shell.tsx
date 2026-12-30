import '../styles/console.css';
import type { MeResponse } from '@midstep/contract';
import { useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { OwnerContext, useOwner, useStatus } from '../session.tsx';
import { Brand, Loading, Mark, Output, Page, Part, Problem } from '../ui.tsx';

const HOUR = 3_600_000;

/** Everything below /app. Nothing in it is asked for until somebody is signed in. */
export default function Shell() {
  const {
    data: me,
    error,
    loading,
    reload,
  } = useLoad<MeResponse>('/api/me', (known) =>
    known === null ? 5_000 : Math.min(HOUR, Math.max(1_000, Date.parse(known.expiresAt) - Date.now() + 500)),
  );
  // What is still known of a session that has ended is no session.
  const ended = error?.status === 401;
  const owner = useMemo(() => (me === null || ended ? null : { me, reload }), [me, ended, reload]);
  if (owner === null) {
    return (
      <div className="gate">
        <Brand to="/" />
        {loading ? (
          <Page title="Console">
            <Loading what="your session" />
          </Page>
        ) : error === null || ended ? (
          <SignIn />
        ) : (
          <Page title="Console">
            <Problem error={error} retry={reload} />
          </Page>
        )}
      </div>
    );
  }
  return (
    <OwnerContext value={owner}>
      <div className="console">
        <Side />
        <Part>
          <Outlet />
        </Part>
      </div>
    </OwnerContext>
  );
}

const SIGN_IN_ERRORS: Record<string, string> = {
  not_approved:
    'That GitHub account has not been approved for this installation. Its operator can add it. With a server of your own you need nobody’s approval.',
  sign_in_expired: 'That sign-in expired or was started in another browser. Try again.',
  sign_in_canceled: 'Sign-in was not finished.',
  github_sign_in_failed: 'GitHub did not confirm the sign-in. Try again.',
};

function SignIn() {
  const { data: status, error, loading, reload } = useStatus();
  const [query] = useSearchParams();
  const code = query.get('sign-in');
  return (
    <Page title="Sign in" lead="Runs, points and copies can only be seen by people whom the operator of this installation has approved.">
      {code !== null && (
        <p className="notice bad" role="alert">
          {SIGN_IN_ERRORS[code] ?? 'Sign-in did not work. Try again.'}
        </p>
      )}
      {loading && <Loading what="how to sign in" />}
      {status === null && error !== null && <Problem error={error} retry={reload} />}
      {status?.signIn === 'github' && (
        <>
          <a className="button first" href="/auth/github/start">
            Sign in with GitHub
          </a>
          <p className="muted">
            GitHub is asked who you are, and which repositories you administer that have the App. Midstep does not keep the access that
            GitHub gives it for that.
          </p>
        </>
      )}
      {status?.signIn === 'local' && (
        <>
          <p>This installation runs on its owner’s computer. Make a link there that signs you in once:</p>
          <Output label="Command">npm run owner-link</Output>
        </>
      )}
      {status?.signIn === 'none' && (
        <div className="notice">
          <p>
            <strong>Nobody can sign in yet.</strong> No sign-in method is configured for this installation.
          </p>
          <p>
            <a href="/docs/install">How to turn one on</a>
          </p>
        </div>
      )}
      <p>
        <Link to="/walkthrough">See a recorded job without signing in</Link>
      </p>
    </Page>
  );
}

const PAGES = [
  ['/app', 'Overview'],
  ['/app/runs', 'Runs'],
  ['/app/repositories', 'Repositories'],
  ['/app/points', 'Points'],
  ['/app/cluster', 'Cluster'],
  ['/app/evidence', 'Evidence'],
  ['/app/settings', 'Settings'],
] as const;

function Side() {
  const { me, reload } = useOwner();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { busy, error, run } = useAction();
  // On a phone the menu is open for one page only: whoever goes to another one wants to see that.
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === pathname;
  const button = useRef<HTMLButtonElement>(null);
  const here = PAGES.findLast(([to]) => pathname === to || pathname.startsWith(`${to}/`))?.[1];
  return (
    <aside
      className="side"
      aria-label="Console"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        setOpenAt(null);
        button.current?.focus();
      }}
    >
      <div className="head">
        <Brand to="/app" />
        <span className="here" aria-hidden="true">
          {here}
        </span>
        <button
          ref={button}
          type="button"
          className="menu"
          aria-expanded={open}
          aria-controls="console-menu"
          onClick={() => setOpenAt(open ? null : pathname)}
        >
          Menu
        </button>
      </div>
      <div id="console-menu" className={open ? 'open' : undefined}>
        <nav aria-label="Console">
          {PAGES.map(([to, name]) => (
            <NavLink key={to} to={to} end={to === '/app'}>
              {name}
            </NavLink>
          ))}
        </nav>
        <div className="foot">
          <Connection />
          <Link to="/">Public site</Link>
          <span className="who" title="Signed in">
            {me.user.login}
          </span>
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await send(me.csrfToken, 'POST', '/api/logout');
                reload();
                await navigate('/app');
              })
            }
          >
            Sign out
          </button>
          {error !== null && <span role="alert">{error.message}</span>}
          <span className="muted">All times are UTC.</span>
        </div>
      </div>
    </aside>
  );
}

/** Whether the machines are within reach right now. */
function Connection() {
  const { data } = useStatus();
  return (
    <div className="cluster" role="status">
      {data === null ? (
        <Mark tone="busy">Asking the cluster</Mark>
      ) : data.infrastructure.connected ? (
        <>
          <Mark tone="good">Cluster connected</Mark>
          {data.infrastructure.build !== null && <span className="mono">{data.infrastructure.build}</span>}
        </>
      ) : (
        <Mark tone="bad">Cluster not connected</Mark>
      )}
    </div>
  );
}
