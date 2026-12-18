/** Host error type with an HTTP status and stable machine code. */

/** Error carried through the Host service; `extra` adds safe fields to the JSON error object. */
export class HostError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code stable machine code
   * @param {string} message safe, user-facing message (no secrets or prompt text)
   * @param {Record<string, unknown>} [extra] extra safe fields, e.g. `revision`
   */
  constructor(status, code, message, extra = {}) {
    super(message)
    this.name = 'HostError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/** True when an error is a HostError with the given code. */
export function isHostError(error, code) {
  return error instanceof HostError && (code === undefined || error.code === code)
}

/** Convert any thrown value to the public `{ok:false,error}` object (without raw stacks). */
export function toErrorBody(error) {
  if (error instanceof HostError) {
    return { ok: false, error: { code: error.code, message: error.message, ...error.extra } }
  }
  return { ok: false, error: { code: 'internal_error', message: 'The IntentFirst Content Studio Host could not complete the request.' } }
}
