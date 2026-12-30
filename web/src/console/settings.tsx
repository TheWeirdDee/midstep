import type { OverviewResponse } from '@midstep/contract';
import { Link } from 'react-router';
import { useLoad } from '../api.ts';
import { brief } from '../format.ts';
import { useOwner } from '../session.tsx';
import { Page, Problem } from '../ui.tsx';
import { Meters } from './meters.tsx';

/** Who is signed in and what they may use. Neither can be changed from a page: both are in the server's environment. */
export default function Settings() {
  const { me } = useOwner();
  const { data, error, reload } = useLoad<OverviewResponse>('/api/overview');
  const { user } = me;
  return (
    <Page title="Settings" lead="What is trusted and kept is set for each repository.">
      <p>
        <Link to="/app/repositories">Repositories</Link>
      </p>
      <section aria-labelledby="account">
        <h2 id="account">Your account</h2>
        <dl className="facts">
          <div>
            <dt>Signed in as</dt>
            <dd>{user.login}</dd>
          </div>
          <div>
            <dt>Role</dt>
            <dd>{user.role === 'owner' ? 'Owner' : 'Guest'}</dd>
          </div>
          <div>
            <dt>Session ends</dt>
            <dd>{brief(me.expiresAt)}</dd>
          </div>
        </dl>
        <p>
          {user.role === 'owner'
            ? 'An owner runs this installation. You see the repositories that you connected, the whole cluster, and may publish a run.'
            : 'A guest uses this installation for up to three repositories of their own, with one copy open at a time and half of the places for points. You see your own jobs, points and copies, and nobody else’s. Only an owner can publish a run.'}
        </p>
      </section>
      <section aria-labelledby="limits">
        <h2 id="limits">Limits</h2>
        <p>
          Set in the controller’s environment, so that no page can raise them. Copies have no network, and there is no setting for it.{' '}
          <Link to="/app/cluster">Time limits</Link>
        </p>
        {error !== null && <Problem error={error} retry={reload} />}
        {data !== null && <Meters limits={data.limits} all />}
      </section>
    </Page>
  );
}
