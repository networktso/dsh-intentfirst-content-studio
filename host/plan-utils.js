/** Pure date/time/platform helpers for Round-5 calendar planning. */

import { AGENT_IDS, SOCIAL_AGENTS } from './config.js'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** True when value is a real calendar date in strict YYYY-MM-DD form. */
export function isCalendarDate(value) {
  if (typeof value !== 'string') return false
  const match = DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Add calendar days to a YYYY-MM-DD date (UTC arithmetic; no DST drift). */
export function addCalendarDays(value, days) {
  const match = DATE_RE.exec(String(value ?? ''))
  if (!match) return ''
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days))
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

/** True when value is an IANA-style time zone accepted by Intl. */
export function isValidTimeZone(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '' || text.length > 80) return false
  // Reject raw UTC offsets (e.g. "+05:00") here; the contract asks for an IANA zone or null.
  if (/^[+-]/.test(text)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: text }).format(new Date())
    return true
  } catch {
    return false
  }
}

/** Today's calendar date (YYYY-MM-DD) in the given IANA zone; UTC when absent/invalid. */
export function todayInTimeZone(timeZone, now = Date.now()) {
  const zone = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC'
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now))
  const map = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${map.year}-${map.month}-${map.day}`
}

/**
 * Resolve the requested plan window.
 * startDate default: today's date in the request `clientTimeZone` (if valid IANA), else the
 * project time zone (if valid IANA), else UTC. endDate is inclusive: start + days - 1.
 */
export function resolvePlanWindow({ days, startDate = '', clientTimeZone = '', projectTimeZone = '', now = Date.now() }) {
  const zone = isValidTimeZone(clientTimeZone) ? clientTimeZone.trim()
    : isValidTimeZone(projectTimeZone) ? projectTimeZone.trim() : 'UTC'
  const start = startDate || todayInTimeZone(zone, now)
  return {
    startDate: start,
    endDate: addCalendarDays(start, days - 1),
    days,
    timeZoneUsed: startDate ? '' : zone,
  }
}

/** Default platforms for a project type (social → the six social agents, website, blog). */
export function defaultPlatformsFor(projectType) {
  if (projectType === 'website') return ['website']
  if (projectType === 'blog') return ['blog']
  return [...SOCIAL_AGENTS]
}

/** All platform IDs a plan may name (registered agents: six social + website + blog). */
export function isRegisteredPlanPlatform(value) {
  return typeof value === 'string' && AGENT_IDS.includes(value)
}
