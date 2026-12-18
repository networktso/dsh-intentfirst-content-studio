/** Extract one JSON value from model text: code fences, surrounding prose, and trailing commas. */

/** Raised when model text cannot be turned into a JSON value. */
export class JsonParseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'JsonParseError'
    this.code = 'JSON_PARSE'
  }
}

const MAX_SCAN_CHARS = 400_000
const MAX_START_ATTEMPTS = 40

/**
 * Remove commas that sit directly before a closing bracket, ignoring strings.
 * Model output often contains a single trailing comma; this is the only tolerant repair applied.
 */
export function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j += 1
      if (text[j] === '}' || text[j] === ']') continue
    }
    out += ch
  }
  return out
}

/** Return the balanced bracket slice starting at `start`, or null when it never closes. */
function balancedSlice(text, start) {
  const open = text[start]
  if (open !== '{' && open !== '[') return null
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/** Try strict parse, then the trailing-comma cleanup; keep the first success. */
function attempt(candidate, errors) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return { ok: false }
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch (error) {
    errors.push(String(error?.message ?? error))
  }
  try {
    return { ok: true, value: JSON.parse(stripTrailingCommas(candidate)) }
  } catch (error) {
    errors.push(String(error?.message ?? error))
    return { ok: false }
  }
}

/** Collect fenced blocks and the raw text as candidate containers. */
function containers(raw) {
  const out = []
  const fence = /```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g
  let match
  while ((match = fence.exec(raw)) !== null) {
    if (match[1].trim() !== '') out.push(match[1].trim())
  }
  out.push(raw.trim())
  return out
}

/**
 * Parse the first JSON object or array found in model text.
 * Accepts bare JSON, fenced JSON, JSON surrounded by short prose, and trailing commas.
 * @param {string} raw assistant text
 * @returns {unknown} parsed JSON value
 * @throws {JsonParseError} when no valid JSON value can be recovered
 */
export function extractJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new JsonParseError('The model returned an empty response.')
  }
  const text = raw.replace(/^\uFEFF/, '').slice(0, MAX_SCAN_CHARS)
  const errors = []
  const containersList = containers(text)
  for (const container of containersList) {
    const direct = attempt(container, errors)
    if (direct.ok) return direct.value
  }
  for (const container of containersList) {
    const starts = []
    for (let i = 0; i < container.length && starts.length < MAX_START_ATTEMPTS; i += 1) {
      if (container[i] === '{' || container[i] === '[') starts.push(i)
    }
    // Prefer the earliest opening bracket; it encloses the whole response in normal cases.
    for (const start of starts) {
      const slice = balancedSlice(container, start)
      if (slice === null) continue
      const result = attempt(slice, errors)
      if (result.ok) return result.value
    }
  }
  const detail = errors.length > 0 ? errors[0] : 'no JSON value found'
  throw new JsonParseError(`The response did not contain valid JSON (${String(detail).slice(0, 160)}).`)
}

/** True when an error is a JSON parse or malformed-structure failure that one repair retry may fix. */
export function isRepairable(error) {
  return error instanceof JsonParseError
    || (error instanceof Error && error.name === 'HostError' && error.code === 'malformed_response')
}
