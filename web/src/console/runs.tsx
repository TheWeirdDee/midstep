import type { RunsResponse } from '@midstep/contract';
import { RUN_OUTCOMES, type RunOutcome } from '@midstep/contract/states';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useLoad } from '../api.ts';
import { Choice, Loading, Page, Problem } from '../ui.tsx';
import { Heads, RunLine } from './lines.tsx';

const NAMES = { all: 'All', failed: 'Failed', active: 'Running', incomplete: 'Incomplete', passed: 'Passed' } as const;
type Shown = keyof typeof NAMES;
const isOutcome = (value: string | null): value is RunOutcome => (RUN_OUTCOMES as readonly (string | null)[]).includes(value);
const SETTLE_MS = 300;

/** Every workflow run. What is searched, chosen and opened is in the address, so that it is still there on the way back. */
export default function Runs() {
  const [query, setQuery] = useSearchParams();
  const asked = query.get('outcome');
  const outcome = isOutcome(asked) ? asked : null;
  const q = query.get('q') ?? '';
  const page = Math.max(1, Math.trunc(Number(query.get('page') ?? '1')) || 1);
  const open = query.get('open');
  const { data, error, loading, reload } = useLoad<RunsResponse>(
    `/api/runs?${new URLSearchParams({ q, page: String(page), ...(outcome === null ? {} : { outcome }) }).toString()}`,
    (known) => ((known?.counts.active ?? 0) > 0 ? 3_000 : 10_000),
  );
  const change = (next: Record<string, string | null>, replace = true) =>
    setQuery(
      (before) => {
        for (const [key, value] of Object.entries(next)) {
          if (value === null || value === '') before.delete(key);
          else before.set(key, value);
        }
        return before;
      },
      { replace },
    );
  return (
    <Page
      title="Runs"
      lead="One line is one workflow run on GitHub, however many jobs it sent here. Incomplete runs say nothing about the code: they were canceled, waited too long or lost their machine."
    >
      <div className="tools">
        <Search q={q} find={(text) => change({ q: text, page: null, open: null })} />
        {data !== null && (
          <Choice<Shown>
            label="Which runs to show"
            options={(Object.keys(NAMES) as Shown[]).map((key) => ({ key, name: NAMES[key], count: data.counts[key] }))}
            chosen={outcome ?? 'all'}
            choose={(key) => change({ outcome: key === 'all' ? null : key, page: null, open: null })}
          />
        )}
      </div>
      {loading && <Loading what="the runs" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && data.runs.length === 0 && (
        <div className="notice">
          {data.counts.all > 0 || q !== '' ? (
            <p>No run fits this.</p>
          ) : (
            <>
              <p>
                <strong>No job has arrived yet.</strong>
              </p>
              <p>
                Start the workflow of a connected repository on GitHub. <Link to="/app/repositories">Repositories</Link>
              </p>
            </>
          )}
        </div>
      )}
      {data !== null && data.runs.length > 0 && (
        <>
          <Heads />
          <ul className="lines" aria-label="Runs">
            {data.runs.map((run) => (
              <RunLine key={run.key} run={run} open={open === run.key} toggle={() => change({ open: open === run.key ? null : run.key })} />
            ))}
          </ul>
          {data.pages > 1 && (
            <nav className="pager" aria-label="Pages">
              <button type="button" disabled={data.page <= 1} onClick={() => change({ page: String(data.page - 1), open: null }, false)}>
                Newer
              </button>
              <span role="status">
                Page {data.page} of {data.pages}
              </span>
              <button
                type="button"
                disabled={data.page >= data.pages}
                onClick={() => change({ page: String(data.page + 1), open: null }, false)}
              >
                Older
              </button>
            </nav>
          )}
        </>
      )}
    </Page>
  );
}

/** Looks a moment after the last key, not at every one. */
function Search({ q, find }: { q: string; find: (text: string) => void }) {
  const [text, setText] = useState(q);
  const [known, setKnown] = useState(q);
  // The address changed by other means, such as the way back.
  if (known !== q) {
    setKnown(q);
    if (text.trim() !== q) setText(q);
  }
  useEffect(() => {
    if (text.trim() === q) return undefined;
    const timer = window.setTimeout(() => find(text.trim()), SETTLE_MS);
    return () => window.clearTimeout(timer);
  });
  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        find(text.trim());
      }}
    >
      <label className="hidden" htmlFor="find">
        Search runs
      </label>
      <input
        id="find"
        type="search"
        value={text}
        maxLength={100}
        placeholder="Job, branch, commit or run number"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
      />
    </form>
  );
}
