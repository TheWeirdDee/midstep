import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { FILM, SOURCE } from './format.ts';
import { useStatus } from './session.tsx';
import { Brand, Part } from './ui.tsx';

/** What everybody can see. Nothing in it is live but the page Live and the last line of the footer. */
export function Site() {
  return (
    <div className="site">
      <Top />
      <Part>
        <Outlet />
      </Part>
      <Foot />
    </div>
  );
}

/** On a phone the links are behind a button. They are the same links, so there is one list of them. */
function Top() {
  /** The place on the site at which it was opened, so it is closed again anywhere else. */
  const [openAt, setOpenAt] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLElement>(null);
  const { key } = useLocation();
  const live = useStatus().data?.live !== false;
  const open = openAt === key;
  useEffect(() => {
    if (!open) return undefined;
    const byKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpenAt(null);
      button.current?.focus();
    };
    const elsewhere = (event: Event) => {
      if (!(event.target instanceof Node && bar.current?.contains(event.target) === true)) setOpenAt(null);
    };
    document.addEventListener('keydown', byKey);
    document.addEventListener('pointerdown', elsewhere);
    document.addEventListener('focusin', elsewhere);
    return () => {
      document.removeEventListener('keydown', byKey);
      document.removeEventListener('pointerdown', elsewhere);
      document.removeEventListener('focusin', elsewhere);
    };
  }, [open]);
  return (
    <header className="top" ref={bar}>
      <div className="wrap">
        <Brand to="/" />
        <button
          ref={button}
          type="button"
          className="more"
          aria-expanded={open}
          aria-controls="links"
          onClick={() => setOpenAt(open ? null : key)}
        >
          Menu
        </button>
        <nav aria-label="Main" id="links" className={open ? 'open' : undefined}>
          {live && (
            <NavLink className="try" to="/live">
              Try it live
            </NavLink>
          )}
          <Link to="/#virtax">Why virtax</Link>
          <Link to="/#how-it-works">How it works</Link>
          <NavLink to="/report">Evidence</NavLink>
          <NavLink to="/docs">Docs</NavLink>
          <a className="apart" href={SOURCE}>
            GitHub
          </a>
          <Link className="button" to="/app">
            Open console
          </Link>
        </nav>
      </div>
    </header>
  );
}

function Foot() {
  const { data } = useStatus();
  return (
    <footer>
      <div className="wrap">
        <div className="who">
          <Brand to="/" />
          <p>
            Open source under the <a href={`${SOURCE}/blob/main/LICENSE`}>Apache License 2.0</a>. Built on{' '}
            <a href="https://docs.virtax.dev">virtax</a>.
          </p>
        </div>
        <nav aria-label="All pages">
          <ul>
            <li>
              <Link to="/walkthrough">Recorded walkthrough</Link>
            </li>
            <li>
              <Link to="/live">Open a failed machine</Link>
            </li>
            <li>
              <Link to="/runs">Recorded runs</Link>
            </li>
            <li>
              <Link to="/report">Evidence</Link>
            </li>
          </ul>
          <ul>
            <li>
              <Link to="/docs/mechanism">How it works</Link>
            </li>
            <li>
              <Link to="/docs/install">Install</Link>
            </li>
            <li>
              <Link to="/docs/security">Security</Link>
            </li>
          </ul>
          <ul>
            <li>
              <a href={SOURCE}>Source on GitHub</a>
            </li>
            <li>
              <a href={FILM}>The film</a>
            </li>
            <li>
              <Link to="/app">Console</Link>
            </li>
          </ul>
        </nav>
        <p className="now">
          {data === null
            ? 'The controller has not said yet whether a cluster is connected.'
            : data.infrastructure.connected
              ? 'This server is connected to a virtax cluster.'
              : `Infrastructure not connected. ${data.infrastructure.message}`}{' '}
          {data?.live === true ? <Link to="/live">One failed machine</Link> : 'Nothing'} can be opened here without signing in. All other
          pages show recordings.
          {data !== null && (
            <>
              {' '}
              Version {data.version}
              {data.commit !== null && (
                <>
                  , commit <span className="mono">{data.commit.slice(0, 10)}</span>
                </>
              )}
              .
            </>
          )}
        </p>
      </div>
    </footer>
  );
}
