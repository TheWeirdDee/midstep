/** What a job has to say in its workflow file to run on Midstep and to be covered. */
export const RUNNER_LABELS = ['self-hosted', 'midstep'] as const;
export const STEP_SHELL = '/opt/midstep/bin/midstep-shell {0}';
/** Events that a person or the branch itself starts. Nothing here can be set off by a pull request from outside. */
export const TRUSTED_EVENTS = ['workflow_dispatch', 'push', 'schedule'] as const;
export const WORKFLOW_FOLDER = '.github/workflows/';
/** What a new file is called when nobody has chosen a name. */
export const NEW_WORKFLOW = 'midstep.yml';

/** A workflow that meets every condition. The two last lines are for the owner to replace. */
export const workflowFile = (branch: string): string => `name: Midstep
# By hand, with "Run workflow" on GitHub. \`push\` and \`schedule\` work as well; a pull request is refused.
on: workflow_dispatch
permissions:
  contents: read

jobs:
  test:
    if: github.ref == 'refs/heads/${branch}'
    runs-on: [${RUNNER_LABELS.join(', ')}]
    timeout-minutes: 15
    defaults:
      run:
        # This line opts the job in. Every step with \`run:\` is covered, and a step with \`uses:\` is not.
        shell: ${STEP_SHELL}
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - name: Test
        run: ./test.sh
`;

/** GitHub's own page for a new file, with the text filled in. Whoever opens it decides whether it is committed. */
export function newWorkflowUrl(fullName: string, branch: string, file: string): string {
  const url = new URL(`https://github.com/${fullName}/new/${branch}`);
  url.search = new URLSearchParams({ filename: `${WORKFLOW_FOLDER}${file}`, value: workflowFile(branch) }).toString();
  return url.href;
}
export const workflowUrl = (fullName: string, branch: string, path: string): string =>
  `https://github.com/${fullName}/blob/${branch}/${path}`;
