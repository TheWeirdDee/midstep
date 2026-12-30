import type { Finding, SetupResponse } from '@midstep/contract';
import { RUNNER_LABELS, STEP_SHELL, TRUSTED_EVENTS } from '@midstep/contract/workflow';
import { isNode, LineCounter, parseDocument, type Document } from 'yaml';

type Report = Pick<NonNullable<SetupResponse['workflow']>, 'findings' | 'jobs'>;
type Map = Record<string, unknown>;
type Path = readonly (string | number)[];

const asMap = (value: unknown): Map | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Map) : null;
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const words = (value: unknown): string[] => asList(value).filter((item) => typeof item === 'string');
const isExpression = (value: unknown): boolean => typeof value === 'string' && value.includes('${{');
const SECRET = /\bsecrets\s*[.[]/;
/** GitHub gives these two to a runner of its own accord, so asking for them is no more than a doubt. */
const PLATFORM = ['linux', 'x64'];

/**
 * Reads a workflow file the way the controller and the runner will treat its jobs. It answers what can be known from
 * the file alone; a job is still checked against GitHub's own record when it comes.
 */
export function readWorkflow(text: string, { branch, jobMinutes }: { branch: string; jobMinutes: number }): Report {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const findings: Finding[] = [];
  const say = (level: Finding['level'], path: Path | null, message: string) =>
    void findings.push({ level, line: path === null ? null : lineOf(doc, lines, path), message });
  const broken = doc.errors[0];
  if (broken !== undefined) {
    findings.push({
      level: 'problem',
      line: lines.linePos(broken.pos[0]).line,
      message: 'This is not valid YAML, so GitHub runs none of it.',
    });
    return { findings, jobs: [] };
  }
  let file: Map | null;
  try {
    file = asMap(doc.toJS({ maxAliasCount: 50 }));
  } catch {
    say('problem', null, 'The file repeats itself too often to be read.');
    return { findings, jobs: [] };
  }
  const jobs = asMap(file?.['jobs']);
  if (file === null || jobs === null) {
    say('problem', null, 'The file has no jobs.');
    return { findings, jobs: [] };
  }

  events(file['on'], branch, say);

  const ours: { key: string; job: Map }[] = [];
  for (const [key, value] of Object.entries(jobs)) {
    const job = asMap(value);
    if (job === null) continue;
    const at = ['jobs', key, 'runs-on'];
    const runsOn = job['runs-on'];
    const labels = words(asMap(runsOn)?.['labels'] ?? runsOn).map((label) => label.toLowerCase());
    if (labels.some(isExpression)) {
      say('note', at, `The labels of “${key}” are worked out when it runs, so whether it asks for Midstep cannot be told from the file.`);
      continue;
    }
    if (!labels.includes('midstep')) continue;
    const missing = RUNNER_LABELS.filter((label) => !labels.includes(label));
    if (missing.length > 0) {
      say('problem', at, `“${key}” has to ask for both labels: runs-on: [${RUNNER_LABELS.join(', ')}].`);
      continue;
    }
    const others = labels.filter((label) => !(RUNNER_LABELS as readonly string[]).includes(label));
    if (others.length > 0) {
      const level = others.every((label) => PLATFORM.includes(label)) ? 'note' : 'problem';
      say(
        level,
        at,
        `“${key}” also asks for ${others.join(', ')}. GitHub gives a job only to a runner with every label, and Midstep’s have ${RUNNER_LABELS.join(' and ')}.`,
      );
    }
    ours.push({ key, job });
  }
  if (ours.length === 0 && !findings.some((f) => /labels/.test(f.message))) {
    say('problem', ['jobs'], `No job asks for a Midstep runner. Give one runs-on: [${RUNNER_LABELS.join(', ')}].`);
  }

  if (ours.length > 0 && SECRET.test(JSON.stringify(file['env'] ?? ''))) {
    say('problem', ['env'], 'The workflow puts a secret in the environment. A point keeps everything in the machine’s memory.');
  }
  const read = ours.map(({ key, job }) => ({ name: key, ...steps(key, job, file, say) }));
  for (const { key, job } of ours) conditions(key, job, file, jobMinutes, say);
  const order = { problem: 0, note: 1 };
  return { findings: findings.toSorted((a, b) => order[a.level] - order[b.level] || (a.line ?? 0) - (b.line ?? 0)), jobs: read };
}

type Say = (level: Finding['level'], path: Path | null, message: string) => void;

function events(on: unknown, branch: string, say: Say): void {
  const filters = asMap(on);
  const names = filters === null ? words(on) : Object.keys(filters);
  const starts = names.filter((name) => (TRUSTED_EVENTS as readonly string[]).includes(name));
  if (starts.length === 0) {
    say(
      'problem',
      ['on'],
      `Nothing here starts a job that Midstep takes. Add ${TRUSTED_EVENTS.slice(0, 2).join(', ')} or ${TRUSTED_EVENTS[2]}.`,
    );
  }
  if (names.some((name) => name.startsWith('pull_request'))) {
    say(
      'note',
      ['on'],
      'Jobs that a pull request starts are refused, so they would wait on GitHub without end. Give those another runner.',
    );
  }
  const only = words(asMap(filters?.['push'])?.['branches']);
  if (starts.join() === 'push' && only.length > 0 && !only.some((name) => name === branch || /[*?+!]/.test(name))) {
    say('problem', ['on', 'push', 'branches'], `It only starts on ${only.join(', ')}, and Midstep takes jobs of ${branch}.`);
  }
}

function steps(key: string, job: Map, file: Map, say: Say): { covered: number; steps: number } {
  const shellOf = (from: Map | null) => asMap(asMap(from?.['defaults'])?.['run'])?.['shell'];
  const usual = shellOf(job) ?? shellOf(file);
  const list = asList(job['steps']).map(asMap);
  let covered = 0;
  for (const [index, step] of list.entries()) {
    if (step === null) continue;
    const at = ['jobs', key, 'steps', index];
    const uses = step['uses'];
    if (typeof uses === 'string') {
      if (uses.startsWith('docker://')) say('problem', at, `“${uses}” needs Docker, which the runner image does not have.`);
      if (/^actions\/checkout@/.test(uses) && String(asMap(step['with'])?.['persist-credentials']) !== 'false') {
        say('note', at, 'The checkout leaves GitHub’s token in the working copy, and so in every point. Add persist-credentials: false.');
      }
    } else if (step['run'] !== undefined) {
      const shell = step['shell'] ?? usual;
      if (shell === STEP_SHELL) covered += 1;
      else if (typeof shell === 'string' && shell.includes('midstep')) say('problem', at, `The shell has to be written as ${STEP_SHELL}`);
    }
  }
  if (covered === 0) {
    say(
      'problem',
      ['jobs', key],
      `No step of “${key}” uses the Midstep shell, so nothing is captured. Under defaults, run, set shell: ${STEP_SHELL}`,
    );
  }
  return { covered, steps: list.length };
}

function conditions(key: string, job: Map, file: Map, jobMinutes: number, say: Say): void {
  const at = (name: string): Path => ['jobs', key, name];
  for (const name of ['container', 'services']) {
    if (job[name] !== undefined) say('problem', at(name), `“${key}” uses ${name}, which needs Docker. The runner image has none.`);
  }
  const text = JSON.stringify(job);
  if (SECRET.test(text)) {
    say(
      'problem',
      ['jobs', key],
      `“${key}” uses a secret. A point keeps everything in the machine’s memory, so give it to a job that Midstep does not run.`,
    );
  } else if (/\bgithub\.token\b/.test(text)) {
    say('note', ['jobs', key], `“${key}” uses the job’s own token. GitHub ends it with the job, but a point still has it.`);
  }
  const permissions = job['permissions'] ?? file['permissions'];
  if (permissions === undefined) {
    say('note', ['jobs', key], `“${key}” does not say what its token may do. With permissions: contents: read it can change nothing.`);
  } else if (permissions === 'write-all' || Object.values(asMap(permissions) ?? {}).includes('write')) {
    say(
      'note',
      job['permissions'] === undefined ? ['permissions'] : at('permissions'),
      `The token of “${key}” may write to the repository, and a point has it while the job runs.`,
    );
  }
  const minutes = job['timeout-minutes'];
  if (typeof minutes === 'number' && minutes > jobMinutes) {
    say('note', at('timeout-minutes'), `Midstep ends a job after ${jobMinutes} minutes, whatever it says here.`);
  }
}

/** The line of the thing at this path, or of the nearest thing around it. */
function lineOf(doc: Document.Parsed, lines: LineCounter, path: Path): number | null {
  for (let length = path.length; length > 0; length -= 1) {
    const node = doc.getIn(path.slice(0, length), true);
    if (isNode(node) && node.range != null) return lines.linePos(node.range[0]).line;
  }
  return null;
}
