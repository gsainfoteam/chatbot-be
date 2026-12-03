/** Classify wrapped transport errors without logging provider bodies or prompts. */
export function llmErrorKind(
  error: unknown,
): 'cancelled' | 'timeout' | 'error' {
  for (
    let depth = 0;
    error && typeof error === 'object' && depth < 5;
    depth++
  ) {
    const value = error as { code?: string; name?: string; cause?: unknown };
    if (
      value.code === 'ERR_CANCELED' ||
      ['AbortError', 'CanceledError'].includes(value.name ?? '')
    )
      return 'cancelled';
    if (
      ['ECONNABORTED', 'ETIMEDOUT'].includes(value.code ?? '') ||
      value.name === 'TimeoutError'
    )
      return 'timeout';
    error = value.cause;
  }
  return 'error';
}
