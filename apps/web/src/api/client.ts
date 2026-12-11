import createClient, { type Middleware } from 'openapi-fetch';
import type { components, paths } from './schema';

export type Schemas = components['schemas'];

/** Error thrown for every non-2xx answer: the API's envelope `{ error: { code, message, details }, requestId }`. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: { fields?: Record<string, string> } & Record<string, unknown>,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

let token: string | null = null;
export function setApiToken(t: string | null): void {
  token = t;
}

const auth: Middleware = {
  onRequest({ request }) {
    if (token) request.headers.set('authorization', `Bearer ${token}`);
    return request;
  },
};

export const api = createClient<paths>({ baseUrl: typeof window === 'undefined' ? (process.env.API_INTERNAL_URL ?? 'http://localhost:8080') : '' });
api.use(auth);

type Envelope = { error?: { code?: string; message?: string; details?: Record<string, unknown> }; requestId?: string };

/** Unwraps an openapi-fetch result: returns typed data or throws ApiError. */
export async function call<T>(p: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  let res: { data?: T; error?: unknown; response: Response };
  try {
    res = await p;
  } catch {
    throw new ApiError('NETWORK_ERROR', 'Network error', 0);
  }
  if (res.response.ok) return res.data as T;
  const env = (res.error ?? {}) as Envelope;
  throw new ApiError(
    env.error?.code ?? (res.response.status === 429 ? 'RATE_LIMITED' : 'INTERNAL_ERROR'),
    env.error?.message ?? res.response.statusText,
    res.response.status,
    env.error?.details as ApiError['details'],
    env.requestId,
  );
}

export const newIdempotencyKey = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
