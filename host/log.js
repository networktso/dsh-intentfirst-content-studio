/** Minimal logging helpers: never log prompts, model text, state, or credentials. */

import { sanitizeErrorMessage } from './util.js'

/** Write one bounded warning through the Cordis logger when present. */
export function logWarn(ctx, message) {
  const text = `[social-writer] ${sanitizeErrorMessage(message, 300)}`
  try {
    if (typeof ctx?.logger?.warn === 'function') {
      ctx.logger.warn(text)
      return
    }
  } catch { /* fall through */ }
  try { console.warn(text) } catch { /* ignore */ }
}

/** Write one bounded info line through the Cordis logger when present. */
export function logInfo(ctx, message) {
  const text = `[social-writer] ${sanitizeErrorMessage(message, 300)}`
  try {
    if (typeof ctx?.logger?.info === 'function') {
      ctx.logger.info(text)
      return
    }
  } catch { /* ignore */ }
}
