/** Small pure helpers shared by the IntentFirst Content Studio Host modules. */

import { randomBytes } from 'node:crypto'

/** True for a non-null, non-array object. */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const USER_PROFILE_CONTENT_FIELDS = [
  'role', 'background', 'expertise', 'languages', 'communicationPreferences',
  'approvedViewpoints', 'approvedExperiences', 'restrictions',
]

/** All User Intelligence Profile fields rendered as approved personal context in prompts. */
export const USER_PROFILE_PROMPT_FIELDS = [
  'displayName', 'role', 'background', 'expertise', 'languages', 'communicationPreferences',
  'approvedViewpoints', 'approvedExperiences', 'restrictions',
]

/**
 * True when a normalized user profile carries user-provided content worth sending as
 * approved personal context. Migration's default profile ("Local user" with all fields blank)
 * is treated as empty so prompts without a profile stay unchanged.
 */
export function hasUserProfileContent(profile) {
  if (!isPlainObject(profile)) return false
  if (USER_PROFILE_CONTENT_FIELDS.some(field => typeof profile[field] === 'string' && profile[field].trim() !== '')) return true
  const name = typeof profile.displayName === 'string' ? profile.displayName.trim() : ''
  return name !== '' && name !== 'Local user'
}

/** Non-empty user-profile fields (trimmed) for prompt rendering; null when nothing is supplied. */
export function pickUserProfileFields(profile) {
  if (!hasUserProfileContent(profile)) return null
  const out = {}
  for (const field of USER_PROFILE_PROMPT_FIELDS) {
    const value = profile?.[field]
    if (typeof value === 'string' && value.trim() !== '') out[field] = value.trim()
  }
  return Object.keys(out).length > 0 ? out : null
}

/** Coerce a value to a single-line trimmed string (empty when not a string). */
export function cleanInline(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Normalize a possibly multi-line string, dropping NUL/control bytes except newline and tab. */
export function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Shorten text to at most `max` characters, appending an ellipsis when cut. */
export function truncate(text, max, ellipsis = '…') {
  const value = String(text ?? '')
  if (value.length <= max) return value
  if (max <= 0) return ''
  return value.slice(0, Math.max(0, max - ellipsis.length)).replace(/\s+$/u, '') + ellipsis
}

/** Readable slug from free text; deterministic fallback when nothing survives. */
export function slugify(value, fallback = 'item') {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80)
    .replace(/-+$/g, '')
  return slug || fallback
}

/** Return a unique slug given slugs already used in this response. */
export function uniqueSlug(base, used) {
  let slug = base
  let n = 2
  while (used.has(slug)) {
    slug = `${base}-${n}`
    n += 1
  }
  used.add(slug)
  return slug
}

/** Remove token-like substrings from an error text before it reaches logs or the browser. */
export function sanitizeErrorMessage(value, max = 300) {
  let text = typeof value === 'string' ? value : String(value ?? '')
  text = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/([?&](?:token|access_token|api_key|key|secret|code)=)[^&\s]+/gi, '$1***')
    .replace(/(\b(?:token|access_token|api_key|apikey|secret|password|passwd|code)\b\s*[:=]\s*)[^\s,;&]+/gi, '$1***')
    .replace(/(?:x-dsh-auth-token|authorization|cookie)["']?\s*[:=]\s*["']?[^\s,;"'}]+/gi, '$1***')
    .replace(/\s+/g, ' ')
    .trim()
  return truncate(text, max)
}

/** Generate a unique run id for one generate/research call. */
export function newRunId() {
  return `run-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`
}

/** Generate a request id when the client omitted one. */
export function newRequestId() {
  return `req-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

/** Split a user-provided banned-words string into terms. */
export function parseBannedWords(value) {
  if (typeof value !== 'string') return []
  return value
    .split(/[,\n;]+/)
    .map(part => part.trim())
    .filter(Boolean)
}

/** Report which banned terms appear in text (case-insensitive, whole-word for word-like terms). */
export function findBannedWords(text, bannedWords) {
  if (typeof text !== 'string' || text.length === 0) return []
  const found = []
  for (const term of parseBannedWords(bannedWords)) {
    let hit = false
    try {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      hit = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(text)
    } catch {
      hit = text.toLowerCase().includes(term.toLowerCase())
    }
    if (hit) found.push(term)
  }
  return found
}

/** Return a bounded URL string when it is safe to render/link; otherwise undefined. */
export function safeUrl(value, { allowRelative = false } = {}) {
  if (typeof value !== 'string') return undefined
  const url = value.trim()
  if (!url || url.length > 2048) return undefined
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
      return url
    } catch {
      return undefined
    }
  }
  if (/^(?:mailto:|tel:)/i.test(url)) return url
  if (allowRelative && /^(?:\/(?!\/)|#|\?|\.\/|\.\.\/)/.test(url)) return url
  return undefined
}

/** Round a millisecond latency for the run record. */
export function elapsedMs(startedAt) {
  return Math.max(0, Date.now() - startedAt)
}
