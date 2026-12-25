import { Link } from 'react-router';
import { Page } from '../ui.tsx';

export default function NotFound() {
  return (
    <Page title="There is no such page">
      <p>
        <Link to="/">Go to the start</Link>
      </p>
    </Page>
  );
}
