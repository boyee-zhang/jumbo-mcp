/**
 * Thin client for jumbo.com's public GraphQL endpoint (the one the website itself uses).
 * Everything this server needs is readable anonymously; no cookies or tokens are sent.
 *
 * Failure classes are kept apart on purpose: an HTTP/network failure is UNAVAILABLE,
 * a GraphQL validation error means Jumbo changed its schema (FORMAT_CHANGED), and a
 * null entity is NOT_FOUND. An empty list is a legitimate answer and is never an error.
 */

export const GRAPHQL_URL = 'https://www.jumbo.com/api/graphql';
const CLIENT_NAME = 'JUMBO_WEB-search';
const CLIENT_VERSION = 'master-v39.2.0-web';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const TIMEOUT_MS = 15_000;

export type ErrorCode = 'NOT_FOUND' | 'UNAVAILABLE' | 'FORMAT_CHANGED' | 'INVALID_ARGUMENT' | 'INTERNAL_ERROR';

export class JumboError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'JumboError';
  }
}

export interface SafeError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export function toSafeError(error: unknown): SafeError {
  if (error instanceof JumboError) {
    return error.details
      ? { code: error.code, message: error.message, details: error.details }
      : { code: error.code, message: error.message };
  }
  return { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) };
}

export type Fetcher = typeof fetch;

export class JumboClient {
  private readonly cache = new Map<string, { until: number; value: unknown }>();

  constructor(private readonly fetcher: Fetcher = fetch) {}

  /** Run a GraphQL query. `ttlMs` caches the parsed `data` in memory for that long. */
  async query<T>(query: string, variables: Record<string, unknown> = {}, ttlMs = 0): Promise<T> {
    const key = ttlMs > 0 ? JSON.stringify([query, variables]) : '';
    if (key) {
      const hit = this.cache.get(key);
      if (hit && hit.until > Date.now()) return hit.value as T;
    }
    const data = await this.send<T>(query, variables);
    if (key) this.cache.set(key, { until: Date.now() + ttlMs, value: data });
    return data;
  }

  private async send<T>(query: string, variables: Record<string, unknown>, attempt = 1): Promise<T> {
    let res: Response;
    try {
      res = await this.fetcher(GRAPHQL_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
          'apollographql-client-name': CLIENT_NAME,
          'apollographql-client-version': CLIENT_VERSION,
          'x-source': CLIENT_NAME,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt < 2) return this.send<T>(query, variables, attempt + 1);
      throw new JumboError('UNAVAILABLE', `Jumbo could not be reached: ${(error as Error).message}`);
    }

    if (res.status >= 500 && attempt < 2) return this.send<T>(query, variables, attempt + 1);
    if (res.status !== 200) {
      throw new JumboError('UNAVAILABLE', `Jumbo answered HTTP ${res.status}.`, { status: res.status });
    }

    let body: { data?: T | null; errors?: { message: string }[] };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new JumboError('FORMAT_CHANGED', 'Jumbo returned a response that is not JSON.');
    }
    if (body.errors?.length) {
      const messages = body.errors.map((e) => e.message).slice(0, 3);
      // Validation errors mean our query no longer matches Jumbo's schema.
      const schema = messages.some((m) => /Cannot query field|Unknown (argument|type)|Expected type|is not defined by type/.test(m));
      throw new JumboError(schema ? 'FORMAT_CHANGED' : 'UNAVAILABLE', 'Jumbo rejected the query.', { messages });
    }
    if (body.data == null) throw new JumboError('FORMAT_CHANGED', 'Jumbo returned no data and no error.');
    return body.data;
  }
}

/** Jumbo prices are integer cents. */
export const euros = (cents: number | null | undefined): number | null =>
  typeof cents === 'number' ? Math.round(cents) / 100 : null;
