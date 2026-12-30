import type { CaptureMode, Finding, RepoView } from '@midstep/contract';
import { newWorkflowUrl, WORKFLOW_FOLDER, workflowFile } from '@midstep/contract/workflow';
import { useId, type ReactNode } from 'react';
import { Copy, Mark, MODES, Output } from '../ui.tsx';

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: (ids: { id: string; 'aria-describedby': string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, 'aria-describedby': `${id}-hint` })}
      <span id={`${id}-hint`} className="muted">
        {hint}
      </span>
    </div>
  );
}

/** What is captured, and for how long it is kept. The same for a new repository and for one that is connected. */
export function Keeping({
  mode,
  setMode,
  hours,
  setHours,
}: {
  mode: CaptureMode;
  setMode: (mode: CaptureMode) => void;
  hours: string;
  setHours: (hours: string) => void;
}) {
  return (
    <>
      <Field label="Capture" hint="For jobs that start from now on.">
        {(ids) => (
          <select {...ids} value={mode} onChange={(event) => setMode(event.target.value as CaptureMode)}>
            {Object.entries(MODES).map(([key, words]) => (
              <option key={key} value={key}>
                {words}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label="Keep points for" hint="Hours, 1 to 72, from the end of the job.">
        {(ids) => (
          <input {...ids} type="number" min={1} max={72} required value={hours} onChange={(event) => setHours(event.target.value)} />
        )}
      </Field>
    </>
  );
}

export const branchOf = (repo: Pick<RepoView, 'trustedRef'>): string => repo.trustedRef.replace(/^refs\/heads\//, '');
export const fileOf = (repo: Pick<RepoView, 'trustedWorkflow'>): string => repo.trustedWorkflow.slice(WORKFLOW_FOLDER.length);
export const BRANCH = '[A-Za-z0-9_.\\/\\-]{1,200}';
export const FILE = '[A-Za-z0-9_.\\-]{1,100}\\.ya?ml';

const WHY: Record<string, string> = {
  github_app_not_configured: 'This installation has no GitHub App, so no job can be taken yet.',
  installation_missing: 'It has no App installation.',
  repository_mismatch: 'GitHub has another repository under this name.',
  app_has_no_access: 'The GitHub App has no access to it.',
  app_removed: 'The GitHub App was removed from it.',
  app_suspended: 'The GitHub App was suspended.',
  turned_off: 'You turned it off. Its jobs are refused, and what was recorded stays.',
};
/** Whether jobs of this repository are taken now, and if not, why. */
export const why = (repo: RepoView): string => (repo.eligibility === 'eligible' ? '' : (WHY[repo.eligibilityReason ?? ''] ?? ''));
export function Standing({ repo }: { repo: RepoView }) {
  if (repo.eligibility === 'eligible') return <Mark tone="good">Takes jobs</Mark>;
  if (repo.eligibilityReason === 'turned_off') return <Mark tone="off">Turned off</Mark>;
  return repo.eligibility === 'pending' ? <Mark tone="busy">Waiting</Mark> : <Mark tone="bad">Blocked</Mark>;
}

export function Findings({ items, line }: { items: readonly Finding[]; line?: (n: number) => string }) {
  return (
    <ul className="findings">
      {items.map((item, index) => (
        <li key={index}>
          <Mark tone={item.level === 'problem' ? 'bad' : 'plain'}>{item.level === 'problem' ? 'To fix' : 'Note'}</Mark>
          <span>
            {item.message}{' '}
            {item.line !== null && line !== undefined && (
              <a href={line(item.line)} rel="noreferrer">
                Line {item.line}
              </a>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A workflow file to start from. GitHub's page is only filled in: committing it is up to whoever opens it. */
export function NewWorkflow({ fullName, branch, file }: { fullName: string; branch: string; file: string }) {
  const text = workflowFile(branch);
  return (
    <div className="yaml">
      <div className="bar">
        <span className="mono">
          {WORKFLOW_FOLDER}
          {file}
        </span>
        <Copy text={text} />
      </div>
      <Output label="The workflow file">{text}</Output>
      <p className="does">
        <a className="button" href={newWorkflowUrl(fullName, branch, file)} target="_blank" rel="noreferrer">
          Open it as a new file on GitHub
        </a>
        <span className="muted">
          Put your own test command in the last line. Nothing changes in the repository until you commit the file there.
        </span>
      </p>
    </div>
  );
}
