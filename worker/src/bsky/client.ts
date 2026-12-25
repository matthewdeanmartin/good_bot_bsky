/**
 * Every upstream call goes through `call`, which rejects redirects, bounds time
 * and size, and maps failures to fixed codes so no upstream error text ever
 * reaches a caller (SECURITY.md §3).
 */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type UpstreamCode =
  'unauthorized' | 'rate_limited' | 'not_found' | 'unavailable' | 'bad_response';

export class UpstreamError extends Error {
  constructor(
    readonly code: UpstreamCode,
    readonly retryAfter?: number,
    readonly reason?:
      'oversized' | 'invalid_cursor' | 'invalid_json' | 'network' | 'body_read' | `http_${number}`,
  ) {
    super(code);
  }
}

const TIMEOUT_MS = 10_000;
/** A page of 100 posts with embeds has been seen at 740 KB. */
export const MAX_BYTES = 1024 * 1024;

export async function call(
  fetchFn: Fetch,
  url: string,
  init: RequestInit = {},
  onHeaders?: (headers: Headers) => void,
  onBytes?: (bytes: number) => void,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new UpstreamError('unavailable', undefined, 'network');
  }
  onHeaders?.(res.headers);
  if (res.status === 401 || res.status === 403) throw new UpstreamError('unauthorized');
  if (res.status === 404) throw new UpstreamError('not_found');
  if (res.status === 429) {
    const seconds = Number(res.headers.get('Retry-After'));
    throw new UpstreamError(
      'rate_limited',
      Number.isFinite(seconds) && seconds > 0 ? Math.min(3600, Math.ceil(seconds)) : 60,
    );
  }
  if (!res.ok) throw new UpstreamError('unavailable', undefined, `http_${res.status}`);
  const body: ReadableStream<Uint8Array> | null = res.body;
  // Muting answers 200 with nothing. Callers that need data reject null.
  if (!body) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      // Exiting the iterator cancels the unread portion of the response.
      if (bytes > MAX_BYTES) throw new UpstreamError('bad_response', undefined, 'oversized');
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError('unavailable', undefined, 'body_read');
  }
  onBytes?.(bytes);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError('bad_response', undefined, 'invalid_json');
  }
}

/** Public HTTPS origins only. Hosts come from DID documents, which anyone can write. */
export function publicOrigin(input: unknown): string {
  if (typeof input === 'string' && input.length <= 300 && URL.canParse(input)) {
    const url = new URL(input);
    if (
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      /^(?=.*[a-z])[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname) &&
      !/\.(?:local|localhost|internal|home\.arpa)$/.test(url.hostname) &&
      !/\.\d+$/.test(url.hostname)
    )
      return url.origin;
  }
  throw new UpstreamError('bad_response');
}
