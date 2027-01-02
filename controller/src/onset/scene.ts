import { z } from 'zod';
import type { OnsetDifferences } from '@midstep/contract/onset';
import { printable } from '../replay/inspect.ts';

const FILES_SHOWN = 40;
const OUTPUT_SHOWN = 2000;
/** As many as the helper lists before it stops. See `show` in shim/bin/midstep-track. */
const FILES_LISTED = 400;

/** What was in a machine at one moment of a step, as far as it can be compared with another moment of the same run. */
export const scene = z.strictObject({
  processes: z.array(z.strictObject({ key: z.string(), name: z.string() })),
  files: z.array(
    z.strictObject({
      path: z.string(),
      type: z.string(),
      /** Changes with every write. In a copy it is still the time of the original's last write. */
      version: z.string(),
      /** Whether it came into being after the step began. */
      born: z.boolean(),
      text: z.string().nullable(),
    }),
  ),
  output: z.strictObject({ bytes: z.number(), tail: z.string() }),
  /** The list of files is not whole: there were too many, or the disk was too large for the time that there is. */
  cut: z.boolean(),
});
export type Scene = z.infer<typeof scene>;

/** What a new machine is given by the cluster, and what Midstep itself runs the step with. Neither is the step's doing. */
const OF_THE_MACHINE: ReadonlySet<string> = new Set(['/etc/hostname', '/etc/hosts', '/etc/resolv.conf']);
const ours = (name: string): boolean => name === 'runuser' || name.startsWith('midstep-');

const plain = (base64: string): string => printable(Buffer.from(base64, 'base64').toString('utf8'));

/** Reads the answer of `midstep-track show`. Null when it is not whole. */
export function parseScene(answer: string): Scene | null {
  const records = answer.split('\0').map((record) => record.split('\t'));
  const began = records.find(([kind]) => kind === 'end')?.[1];
  if (began === undefined) return null;
  const found: Scene = { processes: [], files: [], output: { bytes: 0, tail: '' }, cut: false };
  for (const [kind, ...fields] of records) {
    if (kind === 'process') {
      const [pid = '', start = '', name = ''] = fields;
      found.processes.push({ key: `${pid}:${start}`, name: plain(name) });
    } else if (kind === 'output') {
      found.output = { bytes: Number(fields[0]), tail: plain(fields[1] ?? '') };
    } else if (kind === 'cut') {
      found.cut = true;
    } else if (kind === 'file') {
      const [type = '', size = '', written = '', born = '', text = '', path = ''] = fields;
      // A file system that does not know when a file was made says nothing here. Then it counts as new.
      const isNew = !(Number.parseFloat(born) <= Number.parseFloat(began));
      found.files.push({ path: plain(path), type, version: `${size}:${written}`, born: isNew, text: text === '' ? null : plain(text) });
    }
  }
  found.cut ||= found.files.length >= FILES_LISTED;
  return found;
}

/** Each name once, with how often it is there. */
function counted(names: readonly string[]): string[] {
  const times = new Map<string, number>();
  for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
  return [...times].map(([name, n]) => (n === 1 ? name : `${name} ×${n}`)).sort((a, b) => a.localeCompare(b, 'en'));
}

/** What changed between two moments of one run. It says what is different, and not what of it matters. */
export function differences(before: Scene, after: Scene): OnsetDifferences {
  const keys = (of: Scene) => new Set(of.processes.map(({ key }) => key));
  const [had, has] = [keys(before), keys(after)];
  const earlier = new Map(before.files.map((file) => [file.path, file]));
  const later = new Set(after.files.map(({ path }) => path));
  const files: OnsetDifferences['files'] = [];
  let machineFiles = 0;
  for (const file of after.files) {
    const old = earlier.get(file.path);
    const directory = file.type === 'd';
    // A directory also counts as written when something in it comes or goes, and that is listed by itself.
    if (old === undefined ? directory && !file.born : directory || old.version === file.version) continue;
    if (OF_THE_MACHINE.has(file.path)) {
      machineFiles += 1;
      continue;
    }
    const change = old === undefined && file.born ? 'created' : 'changed';
    files.push({ path: file.path, change, directory, before: old?.text ?? null, after: file.text });
  }
  // What is not on a list that was cut short can still be there, so nothing is said to be gone then.
  for (const file of after.cut ? [] : before.files) {
    if (later.has(file.path) || (file.type === 'd' && !file.born) || OF_THE_MACHINE.has(file.path)) continue;
    files.push({ path: file.path, change: 'removed', directory: file.type === 'd', before: file.text, after: null });
  }
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const names = (of: Scene, other: ReadonlySet<string>) =>
    counted(of.processes.filter(({ key, name }) => !other.has(key) && !ours(name)).map(({ name }) => name));
  const printed = Math.max(0, after.output.bytes - before.output.bytes);
  const output = printed === 0 ? '' : after.output.tail.slice(-Math.min(printed, OUTPUT_SHOWN));
  return {
    processes: {
      started: names(after, had),
      ended: names(before, has),
    },
    files: files.slice(0, FILES_SHOWN),
    machineFiles,
    output,
    partial: files.length > FILES_SHOWN || printed > OUTPUT_SHOWN || before.cut || after.cut,
  };
}
