/** Verified DSH Host model access: ctx.llm.stream + ctx.agentDefaultModel.currentSelection(). */

import { HostError } from './errors.js'
import { sanitizeErrorMessage } from './util.js'

/**
 * Read the configured default model route and the live LLM service without calling the model.
 * Services are optional so the plugin still activates and health can report `available:false`.
 * @param {object} ctx Cordis Host context
 * @returns {{available: boolean, provider: string, model: string, llm: object|null, reasoningEffort?: string}}
 */
export function getLlmRoute(ctx) {
  let selection = null
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    selection = typeof service?.currentSelection === 'function' ? service.currentSelection() : null
  } catch {
    selection = null
  }
  const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection?.model === 'string' ? selection.model.trim() : ''
  const reasoningEffort = typeof selection?.reasoningEffort === 'string' && selection.reasoningEffort !== ''
    ? selection.reasoningEffort
    : undefined
  let llm = null
  try {
    llm = typeof ctx.get === 'function' ? (ctx.get('llm') ?? null) : null
  } catch {
    llm = null
  }
  const available = provider !== '' && model !== '' && llm !== null && typeof llm.stream === 'function'
  return { available, provider, model, llm, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/** Map an LLM failure record to a HostError with a clear status and code. */
export function mapLlmFailure(failure, { timedOut = false, clientCancelled = false } = {}) {
  if (timedOut) return new HostError(504, 'timeout', 'The AI model did not respond within the time limit.')
  if (clientCancelled) return new HostError(504, 'cancelled', 'The request was cancelled.')
  const code = typeof failure?.code === 'string' ? failure.code : 'UNKNOWN'
  const detail = sanitizeErrorMessage(failure?.message ?? '', 240)
  if (code === 'ABORTED') return new HostError(504, 'cancelled', 'The AI model request was aborted before it finished.')
  if (code === 'NO_ADAPTER') {
    return new HostError(503, 'llm_unavailable', 'No AI model provider is available for the configured provider selection.')
  }
  if (code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL' || code === 'AUTH') {
    return new HostError(503, 'llm_unavailable',
      detail ? `The configured AI model is unavailable (authentication): ${detail}` : 'The configured AI model could not authenticate.')
  }
  if (code === 'RATE_LIMIT' || code === 'HTTP_429') {
    return new HostError(429, 'llm_rate_limited', 'The AI provider is rate-limiting requests. Try again shortly.')
  }
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || code === 'HTTP_402') {
    return new HostError(402, 'llm_quota_exceeded', 'The AI provider reports that the account quota is exhausted.')
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED') {
    return new HostError(413, 'context_too_large', 'The request context is too large for the configured model.')
  }
  if (code === 'HTTP_401' || code === 'HTTP_403') {
    return new HostError(503, 'llm_unavailable', 'The configured AI model rejected its credentials.')
  }
  return new HostError(502, 'llm_failed', detail ? `The AI model call failed: ${detail}` : 'The AI model call failed.')
}

/** Normalize a model's usage record to the two fields the API exposes. */
function readUsage(usage) {
  const input = Number(usage?.inputTokens)
  const output = Number(usage?.outputTokens)
  return {
    inputTokens: Number.isFinite(input) && input >= 0 ? Math.round(input) : 0,
    outputTokens: Number.isFinite(output) && output >= 0 ? Math.round(output) : 0,
  }
}

/**
 * Run one streamed model call with a bounded timeout and request cancellation.
 * Only visible text deltas are collected; reasoning deltas are ignored and never exposed.
 * @param {object} options
 * @param {object} options.route result of getLlmRoute (must be available)
 * @param {string} options.system system prompt text
 * @param {Array} options.messages request messages
 * @param {number} options.maxTokens output token cap
 * @param {number} options.temperature sampling temperature
 * @param {number} options.timeoutMs timeout for this call
 * @param {AbortSignal} [options.requestSignal] client cancellation signal
 * @returns {Promise<{text: string, usage: {inputTokens: number, outputTokens: number}, finishKind: string}>}
 * @throws {HostError} mapped timeout, cancellation, or provider failure
 */
export async function runModelCall({ route, system, messages, maxTokens, temperature, timeoutMs, requestSignal }) {
  if (!route || route.available !== true || route.llm === null || typeof route.llm.stream !== 'function') {
    throw new HostError(503, 'llm_unavailable', 'AI generation is unavailable: no default model is configured.')
  }
  if (requestSignal?.aborted) throw new HostError(504, 'cancelled', 'The request was cancelled.')

  const controller = new AbortController()
  let timedOut = false
  let clientCancelled = false
  const timer = setTimeout(() => {
    timedOut = true
    try { controller.abort() } catch { /* noop */ }
  }, Math.max(1, Math.floor(timeoutMs)))
  if (typeof timer.unref === 'function') timer.unref()
  const onAbort = () => {
    clientCancelled = true
    try { controller.abort() } catch { /* noop */ }
  }
  if (requestSignal) requestSignal.addEventListener('abort', onAbort, { once: true })

  const options = {
    provider: route.provider,
    model: route.model,
    messages,
    system,
    maxTokens,
    temperature,
    signal: controller.signal,
    ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
  }

  let text = ''
  let usage = { inputTokens: 0, outputTokens: 0 }
  let finishKind = ''
  let failure = null
  let sawFinish = false
  try {
    for await (const chunk of route.llm.stream(options)) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk.type === 'usage') {
        usage = readUsage(chunk.usage)
      } else if (chunk.type === 'finish') {
        sawFinish = true
        finishKind = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : 'unknown'
        if (finishKind === 'error' || finishKind === 'aborted') failure = chunk.reason?.failure ?? null
        break
      }
      // block-start / text-block-end / reasoning-delta / tool-call-delta carry no visible text here.
    }
  } catch (error) {
    if (error instanceof HostError) throw error
    if (timedOut) throw mapLlmFailure(null, { timedOut: true })
    if (clientCancelled || requestSignal?.aborted) throw mapLlmFailure(null, { clientCancelled: true })
    if (typeof error?.code === 'string') throw mapLlmFailure({ code: error.code, message: error.message })
    throw new HostError(502, 'llm_failed', 'The AI model call failed unexpectedly.')
  } finally {
    clearTimeout(timer)
    if (requestSignal) requestSignal.removeEventListener('abort', onAbort)
  }

  if (timedOut) throw mapLlmFailure(failure, { timedOut: true })
  if (clientCancelled || requestSignal?.aborted) throw mapLlmFailure(failure, { clientCancelled: true })
  if (!sawFinish) throw new HostError(502, 'llm_failed', 'The AI model stream ended before completion.')
  if (finishKind === 'error' || finishKind === 'aborted') throw mapLlmFailure(failure)
  if (finishKind === 'tool-calls') {
    throw new HostError(502, 'llm_failed', 'The AI model tried to call a tool instead of writing the requested content.')
  }
  if (finishKind !== 'stop' && finishKind !== 'max-tokens') {
    throw new HostError(502, 'llm_failed', 'The AI model ended with an unexpected finish reason.')
  }
  return { text, usage, finishKind }
}
