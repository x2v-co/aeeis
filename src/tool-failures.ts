/** The provider name on receipts of this host's own sandbox tools. Remote gateways refuse receipts that claim it
 * (integrations.ts remoteReceiptSchema), so the engine may trust it. */
export const LOCAL_TOOLS_PROVIDER = 'aeeis-local-tools';

/** How the sandbox runner names a shell or python command that ended without success: stopped at its time limit, or
 * exited with an error. Either way it is known to have ended, so the model may read why and go on. */
export const COMMAND_FAILURES: ReadonlySet<unknown> = new Set(['command_timeout', 'command_failed']);

/** File tools of the Bot's computer, and how the runner names a call one of them refused: no such file, a stale
 * expectedHash, a path outside the workspace. Nothing was changed, so the model may read again or choose another file. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(['read', 'write', 'diff', 'glob', 'grep']);
export const FILE_REFUSED = 'file_refused';

/** A call to one of AEEIS's own tools that the model can correct: arguments that did not fit the tool so nothing ran, a
 * browser step that did not fit the page (local-tools.ts sets invalid_input only for those), a file call that was refused,
 * or a command that ended without success. Trusted whatever words the message holds: an argument's name, the Bot's selector or the page may say
 * "policy", "budget" or "token". */
export function isLocalToolMiss(receipt: { provider?: string | undefined; errorCode?: string | undefined }): boolean {
  return receipt.provider === LOCAL_TOOLS_PROVIDER && (receipt.errorCode === 'invalid_input' || receipt.errorCode === FILE_REFUSED || COMMAND_FAILURES.has(receipt.errorCode));
}

/** The end of what a command that failed printed, for the model's next step. Kept beside the error message, never in it. */
export function failedCommandOutput(receipt: { provider?: string | undefined; errorCode?: string | undefined }, output: unknown): { stdout?: string; stderr?: string } | undefined {
  if (receipt.provider !== LOCAL_TOOLS_PROVIDER || !COMMAND_FAILURES.has(receipt.errorCode)) return undefined;
  const details = (output as { details?: { stdout?: unknown; stderr?: unknown } } | null)?.details;
  const end = (value: unknown) => typeof value === 'string' && value.trim() ? value.slice(-1500) : undefined;
  const stdout = end(details?.stdout), stderr = end(details?.stderr);
  return stdout || stderr ? { ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}) } : undefined;
}

/** Such a miss from AEEIS's own browser: only it may carry the page it was on. */
export function isBrowserStepMiss(receipt: { provider?: string | undefined; operation?: string | undefined; errorCode?: string | undefined }): boolean {
  return receipt.provider === LOCAL_TOOLS_PROVIDER && receipt.operation === 'browser' && receipt.errorCode === 'invalid_input';
}

/** Normalize the error payloads used by REST, MCP and custom tool gateways. */
export function toolFailureDetails(output: unknown, receiptErrorCode?: string, browserStepMiss = false): { message: string; errorCode: string; httpStatus?: number; page?: string } {
  const record = output && typeof output === 'object' ? output as Record<string, unknown> : {};
  const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : {};
  const message = [error.message, record.error, record.message, output].find(value => typeof value === 'string' && value.trim()) as string | undefined;
  const errorCode = receiptErrorCode ?? ([error.errorCode, error.code, record.errorCode, record.code].find(value => typeof value === 'string') as string | undefined);
  const status = [error.httpStatus, error.statusCode, error.status, record.httpStatus, record.statusCode, record.status]
    .map(value => typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN)
    .find(value => Number.isInteger(value) && value >= 400 && value <= 599);
  const matched = /(?:^|[_-])http[\s_:-]*([45]\d{2})\b/i.exec(errorCode ?? '')
    ?? /\b(?:HTTP(?:\s+(?:status(?:\s+code)?|error))?|status\s+code)[\s_:：=-]*([45]\d{2})\b/i.exec(message ?? '');
  const httpStatus = status ?? (matched ? Number(matched[1]) : undefined);
  // The page a browser step missed, for the model to choose its next step; no other tool's output is taken as one.
  const page = browserStepMiss && typeof record.page === 'string' && record.page ? record.page.slice(0, 1600) : undefined;
  return { ...(page === undefined ? {} : { page }), message: (message ?? 'External tool execution failed').slice(0, 2000),
    errorCode: (errorCode ?? (httpStatus ? `http_${httpStatus}` : /timeout|timed[ _-]?out|超时/i.test(message ?? '') ? 'timeout' : 'tool_failed')).slice(0, 100),
    ...(httpStatus === undefined ? {} : { httpStatus }) };
}

/** Only recognized client/target errors are recoverable; ambiguous failures stay fatal. */
export function isRecoverableToolFailure(error: ReturnType<typeof toolFailureDetails>): boolean {
  const { errorCode, message, httpStatus } = error;
  if (/auth|forbidden|permission|access[_ -]?denied|capability|policy|budget|isolat|proxy/i.test(errorCode)) return false;
  if (/capability|policy|budget|isolated|权限|策略|预算/i.test(message)) return false;
  if (/(?:toolkit|gateway|transport).*(?:auth|forbidden|permission|credential|token|HTTP[\s_:-]*(?:401|403))|(?:auth|forbidden|credential|token).*(?:toolkit|gateway|transport)/i.test(message)) return false;
  if (httpStatus === 407) return false;
  if (httpStatus !== undefined) {
    if (/^(?:toolkit|gateway|transport)[_-]http/i.test(errorCode) && (httpStatus === 401 || httpStatus === 403 || httpStatus >= 500)) return false;
    if (/(?:toolkit|gateway|transport)/i.test(message) && !/target|upstream|web[ -]?fetch|fetch|website|https?:\/\/|网页|抓取|目标站/i.test(message)
      && (httpStatus === 401 || httpStatus === 403 || httpStatus >= 500)) return false;
    if (httpStatus < 500) return true;
    return /^http[_-]5\d{2}$/i.test(errorCode) || /target|upstream|web[ -]?fetch|fetch|website|https?:\/\/|网页|抓取|目标站/i.test(message);
  }
  return /timeout|timed[ _-]?out|etimedout|deadline[ _-]?exceeded|超时/i.test(`${errorCode} ${message}`)
    || /^(?:bad_request|invalid_input|validation_error|not_found|gone|rate_limit(?:ed|_exceeded)?|too_many_requests|unprocessable_entity)$/i.test(errorCode);
}
