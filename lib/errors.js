/**
 * Build the DSH-compatible own `failure` snapshot (`LlmFailure`) carried on
 * thrown adapter errors. `@deepseek-ai/dsh-llm`'s `normalizeLlmFailure()`
 * reads this own data property (validated against `error.code`) so provider
 * codes such as `RATE_LIMIT`, `SERVER`, `TIMEOUT`, and `providerRetryAfterMs`
 * survive the adapter boundary without importing `@deepseek-ai/dsh-llm`.
 */
function buildFailureSnapshot(code, message, details) {
  if (typeof code !== 'string' || code.length === 0 || typeof message !== 'string' || message.length === 0) {
    return undefined;
  }
  const source = typeof details === 'object' && details !== null ? details : {};
  const failure = { message, code };
  if (Number.isInteger(source.status) && source.status >= 100 && source.status <= 599) {
    failure.status = source.status;
  }
  if (Number.isFinite(source.providerRetryAfterMs) && source.providerRetryAfterMs > 0) {
    failure.providerRetryAfterMs = source.providerRetryAfterMs;
  }
  if (typeof source.requestId === 'string' && source.requestId.length > 0) {
    failure.requestId = source.requestId;
  }
  if (Number.isSafeInteger(source.offloadImages) && source.offloadImages > 0) {
    failure.offloadImages = source.offloadImages;
  }
  return Object.freeze(failure);
}

/**
 * Typed host-plugin failures. Every consumer routes on `code`, never on the
 * message text; messages are user-visible and must never contain secrets.
 */
export class PluginError extends Error {
  /**
   * @param {string} code stable machine-readable code
   * @param {string} message safe, human-readable text
   * @param {Record<string, unknown>} [details] structured, non-secret detail
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, details = {}, options) {
    super(message, options);
    this.name = 'PluginError';
    this.code = code;
    this.details = details;
    const failure = buildFailureSnapshot(code, message, details);
    if (failure !== undefined) this.failure = failure;
  }
}

/** Whether `error` is a PluginError, optionally of one exact code. */
export function isPluginError(error, code) {
  return error instanceof PluginError && (code === undefined || error.code === code);
}

/** A short, safe description for logs and JSON responses. */
export function messageOf(error) {
  if (error instanceof Error) {
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : undefined;
    return code === undefined ? error.message : `${error.message} (${code})`;
  }
  return String(error);
}

/** Remove `user:password@` from a URL string before it is displayed. */
export function redactUrl(value) {
  if (typeof value !== 'string') return value;
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '') return value;
    url.username = url.username === '' ? '' : '***';
    url.password = url.password === '' ? '' : '***';
    return url.toString();
  } catch {
    return value;
  }
}
