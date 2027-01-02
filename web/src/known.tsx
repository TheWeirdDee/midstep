import { atSeconds, completedOf } from '@midstep/contract/moment';
import searches from 'virtual:searches';
import { SOURCE } from './format.ts';
import { Mark, Table } from './ui.tsx';

/** The searches whose answer is known, and the copies against their original. Every number comes from results/. */
export const { all, cold, moved, shown } = searches;
export const WHERE = {
  live: 'Our server, virtax as released',
  released: 'Our lab, virtax as released',
  patched: 'Our lab, with our patch',
} as const;
export const rightOf = (where: keyof typeof WHERE) => {
  const of = all.filter((search) => search.where === where);
  return { right: of.filter((search) => search.right).length, of: of.length };
};
const millis = (ms: number) => `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
const file = (path: string) => `${SOURCE}/blob/main/results/${path}`;

/** The same race in a machine that nothing was captured of, and in copies of one. */
export function Cold({ times = false }: { times?: boolean }) {
  return (
    <Table
      name="The same race in the original and in copies"
      head={['Passed in', 'Original', 'Copies', ...(times ? ['Took, original', 'Took, copies'] : [])]}
    >
      {cold.map(({ where, original, copies }) => (
        <tr key={where}>
          <th scope="row">
            <a href={file(`cold/${where}.json`)}>{WHERE[where]}</a>
          </th>
          <td className="num">
            {original.passed} of {original.of}
          </td>
          <td>
            <Mark tone={copies.passed === original.passed ? 'good' : 'bad'}>
              {copies.passed} of {copies.of}
            </Mark>
          </td>
          {times && (
            <>
              <td className="num">{millis(original.firstMs)}</td>
              <td className="num">{millis(copies.firstMs)}</td>
            </>
          )}
        </tr>
      ))}
    </Table>
  );
}

const worker = (name: string) => name.replace(/^worker-/, '').toUpperCase();
const took = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** A machine that failed on one worker, opened on another one. */
export function Moved() {
  const mark = ({ good, of }: { good: number; of: number }) => (
    <Mark tone={good === of ? 'good' : 'bad'}>
      {good} of {of}
    </Mark>
  );
  const { lost } = moved;
  return (
    <Table
      name="Failed machines on another worker"
      head={['It failed on', 'Opened on', 'Like the original', 'Running after', 'On the same worker']}
    >
      {moved.routes.map(({ from, to, other, same }) => (
        <tr key={from}>
          <th scope="row">Worker {worker(from)}</th>
          <td>Worker {worker(to)}</td>
          <td>{mark(other)}</td>
          <td className="num">{took(other.runningMs)}</td>
          <td className="num">{took(same.runningMs)}</td>
        </tr>
      ))}
      <tr>
        <th scope="row">Worker B, then its VM was killed</th>
        <td>Worker A</td>
        <td>{mark(lost)}</td>
        <td className="num">{took(lost.runningMs.toSorted((a, b) => a - b)[lost.runningMs.length >> 1]!)}</td>
        <td className="num">Gone</td>
      </tr>
    </Table>
  );
}

/** Every search of one place, the wrong ones too. */
export function Known({ where }: { where: keyof typeof WHERE }) {
  return (
    <Table name={`Searches: ${WHERE[where]}`} head={['Step', 'Answer', 'Noted by the step', 'Right?', 'Passed before', 'Passed after']}>
      {all
        .filter((search) => search.where === where)
        .map((search) => (
          <tr key={search.file}>
            <th scope="row">
              <a className="mono" href={file(`onset/${search.file}`)}>
                {search.file.replace('.json', '')}
              </a>
            </th>
            <td>{search.headline}</td>
            <td className="num">{search.trueMs === null ? '–' : atSeconds(search.trueMs)}</td>
            <td>
              <Mark tone={search.right ? 'good' : 'bad'}>{search.right ? 'Yes' : 'No'}</Mark>
            </td>
            {[search.last, search.first].map((side, n) => (
              <td key={n} className="num">
                {side === null ? '–' : `${side.passed} of ${completedOf(side)}`}
              </td>
            ))}
          </tr>
        ))}
    </Table>
  );
}
