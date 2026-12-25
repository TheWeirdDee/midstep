import type { MeResponse } from '@midstep/contract';
import { useMemo } from 'react';
import { NavLink, Outlet, useNavigate, useSearchParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { OwnerContext, useStatus } from '../session.tsx';
import { Loading, Page, Problem } from '../ui.tsx';

const HOUR = 3_600_000;

/** Everything below /app. Nothing in it is asked for until somebody is signed in. */
export default function OwnerArea() {
  const {
    data: me,
    error,
    loading,
    reload,
  } = useLoad<MeResponse>('/api/me', (known) =>
    known === null ? 5_000 : Math.min(HOUR, Math.max(1_000, Date.parse(known.expiresAt) - Date.now() + 500)),
  );
  const owner = useMemo(() => (me === null ? null : { me, reload }), [me, reload]);
  if (loading) {
    return (
      <Page title="Runs" tab="Owner">
        <Loading what="your session" />
      </Page>
    );
  }
  if (error?.status === 401 || (owner === null && error === null)) return <SignIn />;
  if (owner === null) {
    return (
      <Page title="Runs" tab="Owner">
        <Problem error={error!} retry={reload} />
      </Page>
    );
  }
  return (
    <OwnerContext value={owner}>
      <OwnerBar />
      <Outlet />
    </OwnerContext>
  );
}

const SIGN_IN_ERRORS: Record<string, string> = {
  not_an_owner: 'That GitHub account is not an owner of this installation.',
  sign_in_expired: 'That sign-in expired or was started in another browser. Try again.',
  sign_in_canceled: 'Sign-in was not finished.',
  github_sign_in_failed: 'GitHub did not confirm the sign-in. Try again.',
};

function SignIn() {
  const { data: status, error, loading, reload } = useStatus();
  const [query] = useSearchParams();
  const code = query.get('sign-in');
  return (
    <Page title="Sign in" lead="Runs, points and copies can only be seen by the owners of this installation.">
      {code !== null && (
        <p className="notice bad" role="alert">
          {SIGN_IN_ERRORS[code] ?? 'Sign-in did not work. Try again.'}
        </p>
      )}
      {loading && <Loading what="how to sign in" />}
      {status === null && error !== null && <Problem error={error} retry={reload} />}
      {status?.signIn === 'github' && (
        <>
          <p>
            <a className="button" href="/auth/github/start">
              Sign in with GitHub
            </a>
          </p>
          <p className="muted">GitHub is only asked who you are. Midstep asks for no access to your repositories here.</p>
        </>
      )}
      {status?.signIn === 'local' && (
        <>
          <p>This installation runs on its owner’s computer. Make a link there that signs you in once:</p>
          <pre tabIndex={0} aria-label="Command">
            npm run owner-link
          </pre>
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
    </Page>
  );
}

function OwnerBar() {
  const navigate = useNavigate();
  const { busy, error, run } = useAction();
  return (
    <OwnerContext.Consumer>
      {(owner) =>
        owner === null ? null : (
          <nav className="owner" aria-label="Owner">
            <NavLink to="/app" end>
              Runs
            </NavLink>
            <NavLink to="/app/settings">Settings</NavLink>
            <span className="who">{owner.me.user.login}</span>
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await send(owner.me.csrfToken, 'POST', '/api/logout');
                  owner.reload();
                  await navigate('/app');
                })
              }
            >
              Sign out
            </button>
            {error !== null && <span role="alert">{error.message}</span>}
          </nav>
        )
      }
    </OwnerContext.Consumer>
  );
}
