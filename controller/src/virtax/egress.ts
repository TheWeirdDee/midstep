import type { Egress, Rule } from 'virtax';
import type { BootSpec, Reach } from './port.ts';

/**
 * Everything that is not the public internet. virtax goes through the rules in order and lets out what none of them
 * names. Its own name server and its host services come before the rules, so a job still has those.
 */
const CLOSED: readonly Rule[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  // With the metadata address of every large cloud in it.
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/3',
].map((to): Rule => ({ action: 'deny', to }));
/** So that nobody can send mail in the name of the server's address. */
const NO_MAIL: Rule = { action: 'deny', to: '0.0.0.0/0', protocol: 'tcp', ports: [25] };

export const EGRESS: Readonly<Record<BootSpec['egress'], Egress>> = { all: true, internet: [...CLOSED, NO_MAIL], none: false };

/** One port and a range of only that port are the same. */
const plain = ({ action, to, protocol, ports }: Rule): string =>
  JSON.stringify([
    action,
    to,
    protocol ?? '',
    (ports ?? []).map((port) => (typeof port === 'number' ? [port, port] : [port.from, port.to])),
  ]);

/** What the cluster says that it does with a net. Rules that are not exactly ours are called `other`, and refused. */
export function reachOf(egress: Egress): Reach {
  if (typeof egress === 'boolean') return egress ? 'all' : 'none';
  const ours = EGRESS.internet as readonly Rule[];
  return egress.length === ours.length && egress.every((rule, at) => plain(rule) === plain(ours[at]!)) ? 'internet' : 'other';
}
