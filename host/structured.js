/** One bounded JSON-repair loop shared by generate and research. */

import { LIMITS } from './config.js'
import { HostError } from './errors.js'
import { runModelCall } from './llm.js'
import { extractJson, isRepairable } from './parse.js'

/**
 * Call the model, parse its JSON, validate it with `normalize`, and allow at most one repair retry.
 * A repair retry is attempted only for parse/shape failures and only when enough time remains.
 * @param {object} options
 * @param {object} options.route result of getLlmRoute
 * @param {AbortSignal} options.requestSignal client request signal
 * @param {number} options.deadlineAt epoch ms deadline for the whole operation
 * @param {() => object} options.buildCall first-call description ({system, messages, maxTokens, temperature})
 * @param {(failure: {previousRaw: string, parseError: string, finishKind: string}) => object} options.buildRepair repair-call description
 * @param {(parsed: unknown) => unknown} options.normalize validation/normalization; may throw malformed_response
 * @param {number} [options.minRepairBudgetMs]
 * @returns {Promise<{value: unknown, usage: {inputTokens: number, outputTokens: number}, attempts: number, finishKinds: string[], repaired: boolean}>}
 */
export async function callStructured({
  route, requestSignal, deadlineAt, buildCall, buildRepair, normalize,
  minRepairBudgetMs = LIMITS.minRepairBudgetMs,
}) {
  let attempt = 0
  let previousRaw = ''
  let lastError = null
  let lastFinishKind = 'stop'
  const finishKinds = []
  const usage = { inputTokens: 0, outputTokens: 0 }

  for (;;) {
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) {
      throw new HostError(504, 'timeout', 'The AI request timed out before the model finished.')
    }
    if (attempt > 0 && remaining < minRepairBudgetMs) break
    const call = attempt === 0
      ? buildCall()
      : buildRepair({ previousRaw, parseError: String(lastError?.message ?? 'invalid JSON'), finishKind: lastFinishKind })
    const result = await runModelCall({
      route,
      system: call.system,
      messages: call.messages,
      maxTokens: call.maxTokens,
      temperature: call.temperature,
      timeoutMs: remaining,
      requestSignal,
    })
    attempt += 1
    lastFinishKind = result.finishKind
    finishKinds.push(result.finishKind)
    previousRaw = result.text
    usage.inputTokens += result.usage.inputTokens
    usage.outputTokens += result.usage.outputTokens
    try {
      const parsed = extractJson(result.text)
      const value = normalize(parsed)
      return { value, usage, attempts: attempt, finishKinds, repaired: attempt > 1 }
    } catch (error) {
      lastError = error
      if (!isRepairable(error)) throw error
      if (attempt >= 2) break
      // loop: one bounded repair attempt
    }
  }
  const failure = new HostError(502, 'malformed_response', attempt > 1
    ? 'The AI model did not return valid structured output after one repair attempt.'
    : 'The AI model did not return valid structured output.')
  // Attach attempt metadata for the run record only; it is not part of the public error JSON.
  failure.attempts = attempt
  failure.finishKinds = finishKinds
  failure.usage = usage
  throw failure
}
