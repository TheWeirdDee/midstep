import { NavLink, useParams } from 'react-router';
import { Page } from '../ui.tsx';
import NotFound from './not-found.tsx';

const files = import.meta.glob<{ title: string; html: string }>('../../../docs/*.md', { eager: true, import: 'default' });
const ORDER = [
  'mechanism',
  'onset',
  'cold-copies',
  'another-worker',
  'virtax',
  'install',
  'github-app',
  'coverage',
  'security',
  'operations',
  'reliability',
  'api',
  'benchmarks',
  'capabilities',
  'architecture',
];
const PAGES = ORDER.flatMap((name) => {
  const page = files[`../../../docs/${name}.md`];
  return page === undefined ? [] : [{ name, ...page }];
});

export default function Docs() {
  const { page: name = PAGES[0]?.name } = useParams();
  const page = PAGES.find((p) => p.name === name);
  if (page === undefined) return <NotFound />;
  return (
    <div className="docs">
      <nav aria-label="Documentation">
        <ul>
          {PAGES.map((p) => (
            <li key={p.name}>
              <NavLink to={`/docs/${p.name}`}>{p.title}</NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <Page key={page.name} title={page.title}>
        {/* Our own files, turned into HTML when the app was built. Nothing a user or a job wrote gets here. */}
        <article className="prose" dangerouslySetInnerHTML={{ __html: page.html.replace(/^<h1[\s\S]*?<\/h1>/, '') }} />
      </Page>
    </div>
  );
}
