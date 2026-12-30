export type Part = 'capture' | 'inspect' | 'replay';

/** The same small picture each time, a job with its two points and its copies. The part is lit that the text is about. */
export const Lifeline = ({ part }: { part: Part }) => (
  <svg className={`lifeline ${part}`} viewBox="0 0 132 40" aria-hidden="true">
    <path className="line" d="M2 9H130" />
    <path className="again" d="M42 9V27Q42 33 48 33H66" />
    <path className="open" d="M92 9V27Q92 33 98 33H116" />
    <circle className="again" cx="70" cy="33" r="3.5" />
    <circle className="open" cx="120" cy="33" r="3.5" />
    <circle className="failed" cx="67" cy="9" r="4.5" />
    <path className="point" d="M42 3.5 47.5 9 42 14.5 36.5 9ZM92 3.5 97.5 9 92 14.5 86.5 9Z" />
  </svg>
);
