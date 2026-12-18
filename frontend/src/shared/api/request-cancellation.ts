type Scope = 'ai' | 'mcp';
type Request = (path: string, options: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // getRandomValues also works on the supported plain-HTTP NAS entry points.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** Keep cancellation registered through body consumption, not just headers. */
export async function withRequestCancellation<T>(
  scope: Scope, signal: AbortSignal | undefined, request: Request,
  execute: (headers: Record<string, string>, cancel: () => void) => Promise<T>
): Promise<T> {
  if (!signal) return execute({}, () => {});
  signal.throwIfAborted();
  const id = requestId();
  let cancellation: Promise<unknown> | undefined;
  const cancel = () => {
    if (cancellation) return;
    cancellation = Promise.resolve().then(() => request(
      scope === 'mcp' ? '/api/ai/mcp/cancel' : '/api/ai/cancel',
      {method: 'POST', body: JSON.stringify({request_id: id})}, AbortSignal.timeout(5000)
    ));
    // The operation's finally propagates failures after attaching immediately.
    void cancellation.catch(() => {});
  };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    signal.throwIfAborted();
    return await execute({[scope === 'mcp' ? 'X-Terma-Mcp-Request' : 'X-Terma-Ai-Request']: id}, cancel);
  } finally {
    signal.removeEventListener('abort', cancel);
    await cancellation;
  }
}
