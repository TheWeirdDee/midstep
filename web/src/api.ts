import type { ErrorBody } from '@midstep/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isStale, nextEnd } from './points.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly correlationId: string | null;
  readonly retryable: boolean;
  constructor(status: number, code: string, message: string, correlationId: string | null, retryable: boolean) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.correlationId = correlationId;
    this.retryable = retryable;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'offline', 'The controller is not answering.', null, true);
  }
  if (response.status === 204) return undefined as T;
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && body !== null) return body as T;
  const error = (body as Partial<ErrorBody> | null)?.error;
  throw new ApiError(
    response.status,
    error?.code ?? 'bad_answer',
    error?.message ?? 'The controller gave an answer that could not be read.',
    error?.correlationId ?? null,
    error?.retryable ?? true,
  );
}

export const get = <T>(path: string, signal?: AbortSignal): Promise<T> => request<T>(path, signal ? { signal } : {});

/** A change. The key makes a repeated click, or a retry after a lost answer, count once. */
export function send<T>(
  csrf: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  key: string = crypto.randomUUID(),
): Promise<T> {
  return request<T>(path, {
    method,
    headers: {
      'x-midstep-csrf': csrf,
      'idempotency-key': key,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export interface Loaded<T> {
  readonly data: T | null;
  readonly error: ApiError | null;
  readonly loading: boolean;
  readonly reload: () => void;
}

const toApiError = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError(0, 'unexpected', 'Something went wrong on this page.', null, true);

/**
 * Loads `path` and loads it again every `every(data)` milliseconds, as long as the page can be seen. What was loaded
 * stays on screen when a later try fails, next to the error.
 */
export function useLoad<T>(path: string | null, every: (data: T | null) => number | null = () => null): Loaded<T> {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: ApiError | null; loading: boolean }>({
    path,
    data: null,
    error: null,
    loading: path !== null,
  });
  const [round, setRound] = useState(0);
  const pace = useRef(every);
  useEffect(() => {
    pace.current = every;
  });
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    let timer: number | undefined;
    const run = async () => {
      let data: T | null = null;
      try {
        data = await get<T>(path, abort.signal);
        if (abort.signal.aborted) return;
        setState({ path, data, error: null, loading: false });
      } catch (error) {
        if (abort.signal.aborted) return;
        setState((before) => ({ path, data: before.path === path ? before.data : null, error: toApiError(error), loading: false }));
        // Nobody is signed in, or there is no such thing. Asking again will not change that.
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return;
      }
      const wait = pace.current(data);
      if (wait !== null) timer = window.setTimeout(next, wait);
    };
    const next = () => {
      if (document.visibilityState === 'visible') void run();
      else document.addEventListener('visibilitychange', next, { once: true });
    };
    void run();
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', next);
    };
  }, [path, round]);
  const reload = useCallback(() => setRound((n) => n + 1), []);
  // A new path shows nothing of the old one, not even for a moment.
  const stale = state.path !== path;
  return { data: stale ? null : state.data, error: stale ? null : state.error, loading: stale ? path !== null : state.loading, reload };
}

/** The time, which moves on when the next of these moments has come. What a page offers can depend on nothing else. */
export function useNow(times: readonly (string | null | undefined)[]): number {
  const [now, setNow] = useState(() => Date.now());
  const next = nextEnd(times, now);
  useEffect(() => {
    if (next === null) return undefined;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [next]);
  return now;
}

/**
 * One change at a time, with its error kept for the page to show. `stale` is called when the server refused because
 * things are not as the page showed them, so that the page can ask again.
 */
export function useAction(stale?: () => void): {
  busy: boolean;
  error: ApiError | null;
  run: (work: () => Promise<void>) => void;
  clear: () => void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const running = useRef(false);
  const again = useRef(stale);
  useEffect(() => {
    again.current = stale;
  });
  const run = useCallback((work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    work()
      .catch((caught: unknown) => {
        const refused = toApiError(caught);
        setError(refused);
        if (isStale(refused.status)) again.current?.();
      })
      .finally(() => {
        running.current = false;
        setBusy(false);
      });
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { busy, error, run, clear };
}
