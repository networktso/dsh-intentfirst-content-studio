/** HTTP helpers for the Host JSON routes: bounded JSON bodies and no-store responses. */

import { HostError } from './errors.js'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

/** Build a JSON response that is never cached. */
export function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { ...JSON_HEADERS, ...extraHeaders } })
}

/** Build the contract error response. */
export function errorResponse(error) {
  if (error instanceof HostError) {
    return jsonResponse({ ok: false, error: { code: error.code, message: error.message, ...error.extra } }, error.status)
  }
  return jsonResponse({
    ok: false,
    error: { code: 'internal_error', message: 'The IntentFirst Content Studio Host could not complete the request.' },
  }, 500)
}

/**
 * Read a UTF-8 JSON request body up to `maxBytes`, cancelling the stream when the cap is exceeded.
 * Produces `payload_too_large` (413) and `invalid_json` (400) HostErrors.
 * @param {Request} request incoming Fetch request
 * @param {number} maxBytes byte cap measured on the raw request body
 * @returns {Promise<unknown>} parsed JSON value
 */
export async function readJsonBody(request, maxBytes) {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const n = Number(declared)
    if (Number.isFinite(n) && n > maxBytes) {
      throw new HostError(413, 'payload_too_large', `Request body exceeds the ${Math.round(maxBytes / 1024)} KB limit.`)
    }
  }
  const body = request.body
  if (body === null || body === undefined) {
    throw new HostError(400, 'invalid_json', 'Request body is empty; send a JSON object.')
  }
  const reader = body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      total += bytes.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* stream already closed */ }
        throw new HostError(413, 'payload_too_large', `Request body exceeds the ${Math.round(maxBytes / 1024)} KB limit.`)
      }
      chunks.push(bytes)
    }
  } catch (error) {
    if (error instanceof HostError) throw error
    if (request.signal?.aborted) throw new HostError(504, 'cancelled', 'The request was cancelled while its body was being read.')
    throw new HostError(400, 'invalid_json', 'The request body could not be read.')
  }
  const text = Buffer.concat(chunks, total).toString('utf8')
  if (text.trim().length === 0) {
    throw new HostError(400, 'invalid_json', 'Request body is empty; send a JSON object.')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new HostError(400, 'invalid_json', 'Request body must be valid JSON.')
  }
}

/** True when the request method is not one of the route's allowed methods. */
export function methodAllowed(method, allowed) {
  return allowed.includes(method)
}
