export function duration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${String(seconds).padStart(2, '0')} s`;
}

const two = (n: number): string => String(n).padStart(2, '0');
/** All times are UTC, so that they match GitHub's logs and each other. */
export function clock(iso: string): string {
  const at = new Date(iso);
  return `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}`;
}
export function day(iso: string): string {
  const at = new Date(iso);
  return `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** For lists, where the year and the seconds are in the way. */
export function brief(iso: string): string {
  const at = new Date(iso);
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}, ${two(at.getUTCHours())}:${two(at.getUTCMinutes())}`;
}
export const spent = (from: string | null, to: string | null): string =>
  from === null || to === null ? '' : duration(Date.parse(to) - Date.parse(from));

export function countdown(until: string, now: number): string {
  const left = Math.max(0, Math.floor((Date.parse(until) - now) / 1000));
  if (left >= 3600) return `${Math.floor(left / 3600)} h ${two(Math.floor((left % 3600) / 60))} min`;
  return `${Math.floor(left / 60)}:${two(left % 60)}`;
}

export const short = (sha: string): string => (/^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 10) : sha);

/** Only a link to GitHub is made a link. What a server sends is not trusted to be one. */
export function githubUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed.href : null;
  } catch {
    return null;
  }
}

const REASONS: Record<string, string> = {
  not_instrumented: 'Not covered: this step does not use the Midstep shell.',
  match_ambiguous: 'Not matched: GitHub’s list and the steps seen in the machine do not line up one to one.',
  rolled_forward: 'removed after a later step',
  job_did_not_fail: 'removed, the job did not fail',
  step_did_not_fail: 'removed, this step did not fail',
  expired: 'removed, retention ended',
  barrier_not_confirmed: 'removed, the runner had moved on',
  made_room: 'removed to make room',
  vanished: 'no longer on the cluster',
  point_cap: 'no room for a point',
  capture_deadline: 'the capture took too long',
  mode_disabled: 'capture is off',
  mode_failure_only: 'only failures are captured',
  isolation_unverified: 'Its machine did not have the network that was asked for, so it was removed before anything ran in it.',
  quarantine_failed: 'The copied runner could not be ended, so the copy was removed.',
  provider_point_failed: 'the capture failed',
  controller_restarted: 'The controller restarted and does not know how this ended.',
  queue_timeout: 'It waited in the queue, and no machine could be started for it within the time limit.',
  job_ttl: 'The job ran past the time limit and was ended.',
  machine_lost: 'The machine of the job stopped before the job had ended, as when the server restarts.',
  repo_not_eligible: 'The repository is not set up for Midstep.',
  ran_elsewhere: 'Another runner took this job.',
  github_error: 'GitHub refused the runner registration.',
  replay_helper_failed: 'The step could not be started in the fork. A change may not have applied.',
  canceled_by_owner: 'Canceled.',
  turned_off: 'The repository is turned off here.',
  not_enrolled: 'The repository was not connected yet.',
  installation_mismatch: 'The App was installed again since the repository was connected. Check it again.',
  not_eligible: 'The repository was blocked or turned off.',
  nobody_approved: 'Nobody who connected the repository may use this installation any more.',
  untrusted_event: 'It was started in a way that is not taken, such as by a pull request.',
  untrusted_workflow: 'It belongs to another workflow file.',
  untrusted_ref: 'It ran on another branch.',
  outside_repository: 'Its commit comes from another repository.',
  sha_mismatch: 'GitHub’s record of the run names another commit.',
  processing_error: 'Midstep could not work with this event. The controller’s log says why.',
  search_timeout: 'It took longer than a search may take.',
  no_captures: 'No capture of the recorded run could be used.',
  settle_disturbed: 'The step went on while the memory of its copy was written, so that copy does not count.',
  helper_failed: 'The step could not be followed in its copy.',
  driver_stopped: 'The driver stopped before the job ended.',
};
export function reason(code: string | null): string {
  if (code === null) return '';
  if (REASONS[code] !== undefined) return REASONS[code];
  if (code.startsWith('github_')) return `GitHub gave no usable answer (${code.slice(7)}).`;
  if (code.startsWith('provider_')) return `The cluster could not do it (${code.slice(9).replaceAll('_', ' ')}).`;
  return code.replaceAll('_', ' ');
}

export const SOURCE = 'https://github.com/TheWeirdDee/midstep';
export const FILM = 'https://youtu.be/fa7IMMt1otQ';
export const REPORT = 'https://github.com/boxd-sh/virtax/issues/3355';
