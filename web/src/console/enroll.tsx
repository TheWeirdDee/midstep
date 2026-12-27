import type { CaptureMode, EnrollRequest, RepoView } from '@midstep/contract';
import { useId, useState, type ReactNode } from 'react';
import { send, useAction } from '../api.ts';
import { useOwner } from '../session.tsx';
import { MODES, Problem } from '../ui.tsx';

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

export function ModeSelect({
  value,
  onChange,
  ...ids
}: {
  value: CaptureMode;
  onChange: (mode: CaptureMode) => void;
  id: string;
  'aria-describedby': string;
}) {
  return (
    <select {...ids} value={value} onChange={(event) => onChange(event.target.value as CaptureMode)}>
      {Object.entries(MODES).map(([mode, words]) => (
        <option key={mode} value={mode}>
          {words}
        </option>
      ))}
    </select>
  );
}

/** What was typed stays in the form when the server refuses it. */
export function EnrollForm({ onDone }: { onDone: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction();
  const [form, setForm] = useState({
    fullName: '',
    githubRepoId: '',
    installationId: '',
    branch: 'main',
    workflow: '',
    retentionHours: '24',
  });
  const [mode, setMode] = useState<CaptureMode>('rolling');
  const [noSecrets, setNoSecrets] = useState(false);
  const [added, setAdded] = useState<RepoView | null>(null);
  const input = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }),
    autoComplete: 'off',
    spellCheck: false,
  });
  return (
    <form
      className="enroll"
      onSubmit={(event) => {
        event.preventDefault();
        setAdded(null);
        run(async () => {
          const body: EnrollRequest = {
            fullName: form.fullName.trim(),
            githubRepoId: Number(form.githubRepoId),
            installationId: form.installationId === '' ? null : Number(form.installationId),
            trustedRef: `refs/heads/${form.branch.trim()}`,
            trustedWorkflow: `.github/workflows/${form.workflow.trim()}`,
            captureMode: mode,
            retentionHours: Number(form.retentionHours),
            confirmsNoSecrets: true,
          };
          setAdded(await send<RepoView>(me.csrfToken, 'POST', '/api/repos', body));
          setForm({ ...form, fullName: '', githubRepoId: '', installationId: '', workflow: '' });
          setNoSecrets(false);
          onDone();
        });
      }}
    >
      <Field label="Repository" hint="owner/name">
        {(ids) => <input {...ids} {...input('fullName')} required pattern="[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+" />}
      </Field>
      <Field
        label="Repository id"
        hint={
          <>
            A number: <code>gh api repos/owner/name --jq .id</code>
          </>
        }
      >
        {(ids) => <input {...ids} {...input('githubRepoId')} required inputMode="numeric" pattern="[1-9][0-9]*" />}
      </Field>
      <Field
        label="App installation id"
        hint="The number at the end of the installation’s address on GitHub. Without it the repository waits and takes no jobs."
      >
        {(ids) => <input {...ids} {...input('installationId')} inputMode="numeric" pattern="[1-9][0-9]*" />}
      </Field>
      <Field label="Branch" hint="Jobs from any other branch are refused.">
        {(ids) => <input {...ids} {...input('branch')} required pattern="[A-Za-z0-9_.\/\-]+" />}
      </Field>
      <Field label="Workflow file" hint="In .github/workflows, for example midstep-demo.yml">
        {(ids) => <input {...ids} {...input('workflow')} required pattern="[A-Za-z0-9_.\-]+\.ya?ml" />}
      </Field>
      <Field label="Capture">{(ids) => <ModeSelect {...ids} value={mode} onChange={setMode} />}</Field>
      <Field label="Keep points for" hint="Hours, 1 to 72">
        {(ids) => <input {...ids} {...input('retentionHours')} type="number" min={1} max={72} required />}
      </Field>
      <label className="check">
        <input type="checkbox" checked={noSecrets} onChange={(event) => setNoSecrets(event.target.checked)} required />
        <span>This job uses no secrets. A point keeps everything in the machine’s memory, a secret included.</span>
      </label>
      {error !== null && <Problem error={error} />}
      <button type="submit" className="first" disabled={busy}>
        {busy ? 'Adding…' : 'Add the repository'}
      </button>
      {added !== null && (
        <p role="status">
          Added {added.fullName}. {added.eligibility === 'eligible' ? 'Its jobs will be taken.' : eligibility(added)}
        </p>
      )}
    </form>
  );
}

const WHY: Record<string, string> = {
  github_app_not_configured: 'Waiting: no GitHub App is configured, so its jobs cannot be taken yet.',
  installation_missing: 'Waiting: it has no App installation id.',
  repository_mismatch: 'Blocked: GitHub has another repository under this id.',
  app_has_no_access: 'Blocked: the GitHub App has no access to it.',
};
export function eligibility(repo: RepoView): string {
  if (repo.eligibility === 'eligible') return 'Takes jobs';
  return WHY[repo.eligibilityReason ?? ''] ?? (repo.eligibility === 'pending' ? 'Waiting' : 'Blocked');
}
