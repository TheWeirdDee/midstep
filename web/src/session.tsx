import type { Feature, MeResponse, StatusResponse } from '@midstep/contract';
import { createContext, use, type ReactNode } from 'react';
import { useLoad, type Loaded } from './api.ts';

const StatusContext = createContext<Loaded<StatusResponse> | null>(null);

/** What this installation can do, asked once for the whole app and again every half minute. */
export function StatusProvider({ children }: { children: ReactNode }) {
  return <StatusContext value={useLoad<StatusResponse>('/api/status', () => 30_000)}>{children}</StatusContext>;
}

export function useStatus(): Loaded<StatusResponse> {
  const status = use(StatusContext);
  if (status === null) throw new Error('StatusProvider is missing');
  return status;
}

/** Why a feature is off, or null when it is on. While that is not known, it counts as off. */
export function useBlocker(key: Feature['key']): string | null {
  const { data } = useStatus();
  if (data === null) return 'Checking whether this is available.';
  const feature = data.features.find((f) => f.key === key);
  return feature?.enabled === true ? null : (feature?.blockers[0]?.message ?? 'This is not available.');
}

export interface Owner {
  readonly me: MeResponse;
  readonly reload: () => void;
}
export const OwnerContext = createContext<Owner | null>(null);

export function useOwner(): Owner {
  const owner = use(OwnerContext);
  if (owner === null) throw new Error('this page is only for owners');
  return owner;
}
