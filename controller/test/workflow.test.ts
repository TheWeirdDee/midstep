import { readFileSync } from 'node:fs';
import { newWorkflowUrl, workflowFile } from '@midstep/contract/workflow';
import { describe, expect, test } from 'vitest';
import { readWorkflow } from '../src/github/workflow.ts';

const read = (text: string, branch = 'main') => readWorkflow(text, { branch, jobMinutes: 30 });
const problems = (text: string, branch?: string) => read(text, branch).findings.filter((f) => f.level === 'problem');
const good = workflowFile('main');

describe('a workflow file', () => {
  test('that Midstep wrote has nothing against it, and neither has the demo', () => {
    expect(read(good)).toEqual({ findings: [], jobs: [{ name: 'test', covered: 1, steps: 2 }] });
    const demo = readFileSync('.github/workflows/midstep-demo.yml', 'utf8');
    expect(read(demo)).toEqual({ findings: [], jobs: [{ name: 'orders', covered: 2, steps: 3 }] });
  });

  test('is offered on GitHub’s own page, where its owner decides', () => {
    const url = new URL(newWorkflowUrl('owner/repo', 'release/1', 'midstep.yml'));
    expect(url.origin + url.pathname).toBe('https://github.com/owner/repo/new/release/1');
    expect(url.searchParams.get('filename')).toBe('.github/workflows/midstep.yml');
    expect(problems(url.searchParams.get('value')!, 'release/1')).toEqual([]);
  });

  test.each([
    ['jobs: [', 'not valid YAML'],
    ['name: nothing', 'has no jobs'],
    ['- a list', 'has no jobs'],
    [good.replace('[self-hosted, midstep]', 'ubuntu-latest'), 'No job asks for a Midstep runner'],
    [good.replace('[self-hosted, midstep]', 'midstep'), 'has to ask for both labels'],
    [good.replace('midstep]', 'midstep, gpu]'), 'also asks for gpu'],
    [good.replace('on: workflow_dispatch', 'on: pull_request'), 'Nothing here starts a job'],
    [good.replace('on: workflow_dispatch', 'on:\n  push:\n    branches: [dev]'), 'It only starts on dev'],
    [good.replace(/ {4}defaults:[^]*?\{0\}\n/, ''), 'No step of “test” uses the Midstep shell'],
    [good.replace('midstep-shell {0}', 'midstep-shell -x {0}'), 'has to be written as'],
    [good.replace('    steps:', '    container: node:24\n    steps:'), 'uses container, which needs Docker'],
    [good.replace('    steps:', '    services:\n      db: { image: postgres }\n    steps:'), 'uses services, which needs Docker'],
    [good.replace('./test.sh', 'curl -H "${{ secrets.KEY }}" x'), 'uses a secret'],
    [good.replace('./test.sh', "echo ${{ secrets['KEY'] }}"), 'uses a secret'],
    [good.replace('jobs:', 'env:\n  KEY: ${{ secrets.KEY }}\njobs:'), 'puts a secret in the environment'],
    [good.replace('actions/checkout@v7', 'docker://alpine'), 'needs Docker'],
  ])('that cannot work says why: %#', (text, words) => {
    expect(problems(text).map((f) => f.message)).toContainEqual(expect.stringContaining(words));
  });

  test.each([
    [good.replace('on: workflow_dispatch', 'on: [push, pull_request]'), 'a pull request starts'],
    [good.replace('          persist-credentials: false\n', '          fetch-depth: 0\n'), 'leaves GitHub’s token'],
    [good.replace('permissions:\n  contents: read\n', ''), 'does not say what its token may do'],
    [good.replace('contents: read', 'contents: write'), 'may write to the repository'],
    [good.replace('timeout-minutes: 15', 'timeout-minutes: 90'), 'after 30 minutes'],
    [good.replace('midstep]', 'midstep, linux]'), 'also asks for linux'],
    [good.replace('[self-hosted, midstep]', '${{ inputs.runner }}'), 'cannot be told from the file'],
  ])('that works, but not as somebody may expect, gets a note: %#', (text, words) => {
    const { findings } = read(text);
    expect(findings.filter((f) => f.level === 'problem')).toEqual([]);
    expect(findings.map((f) => f.message)).toContainEqual(expect.stringContaining(words));
  });

  test('says at which line', () => {
    const text = good.replace('    steps:', '    container: node:24\n    steps:');
    const [found] = problems(text);
    expect(text.split('\n')[found!.line! - 1]).toContain('container: node:24');
  });

  test('a push that names the branch among others is fine, and so is a pattern', () => {
    for (const branches of ['[dev, main]', "['**']"]) {
      expect(problems(good.replace('on: workflow_dispatch', `on:\n  push:\n    branches: ${branches}`))).toEqual([]);
    }
  });

  test('only the jobs for Midstep are looked at', () => {
    const other = '  deploy:\n    runs-on: ubuntu-latest\n    container: node:24\n    steps:\n      - run: echo ${{ secrets.KEY }}\n';
    expect(problems(good + other)).toEqual([]);
  });

  test('that repeats itself without end is refused, not unrolled', () => {
    const bomb = `a: &a [x, x, x, x, x, x, x, x, x]\n${'bcdefgh'.replace(/./g, (c) => `${c}: &${c} [${`*${String.fromCharCode(c.charCodeAt(0) - 1)}, `.repeat(9)}]\n`)}`;
    expect(problems(bomb).map((f) => f.message)).toEqual(['The file repeats itself too often to be read.']);
  });
});
