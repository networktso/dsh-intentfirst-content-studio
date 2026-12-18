/**
 * Round-6 outbound webhook safety shared by account verification and publishing.
 *
 * Policy: https only, no URL credentials, default HTTPS port (443) only, a real public
 * DNS hostname or public IP literal, and ALL resolved A/AAAA addresses must be public.
 * Redirects are never followed. Requests time out after 15 s and response bodies are read
 * with a 16 KB bound. Error messages never include the URL (or its query string), and job /
 * verification records never contain the URL. DNS is resolved again immediately before
 * dispatch so a hostname that rebinds to a non-public address is refused without `fetch`.
 */

import { lookup as defaultDnsLookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import net from 'node:net'

import { LIMITS, SECRET_KEY_PATTERN } from './config.js'
import { HostError } from './errors.js'
import { isPlainObject } from './util.js'

export const WEBHOOK_TIMEOUT_MS = LIMITS.webhookTimeoutMs
export const WEBHOOK_MAX_RESPONSE_BYTES = LIMITS.webhookMaxResponseBytes
export const RECEIPT_EXCERPT_MAX = LIMITS.receiptExcerptMax

/** Lowercase hex SHA-256 of a UTF-8 string. */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

function unsafe(reason) {
  return new HostError(400, 'unsafe_webhook_url', `Webhook URL is not allowed: ${reason}.`)
}

// Hostnames that are local/internal by name (defence in depth before DNS).
const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'metadata', 'instance-data', 'metadata.google.internal',
  'metadata.azure.com', 'metadata.public.azure.com',
])
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa']

function parseIPv4(text) {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN))
  if (nums.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null
  return nums
}

/** True only for globally routable IPv4 addresses (rejects private/loopback/link-local/CGNAT/etc.). */
function isPublicIPv4(text) {
  const nums = parseIPv4(text)
  if (!nums) return false
  const [a, b, c] = nums
  if (a === 0 || a === 10 || a === 127) return false // unspecified / private / loopback
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false // link-local incl. 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return false // private
  if (a === 192 && b === 168) return false // private
  if (a === 192 && b === 0 && c === 0) return false // IETF protocol assignments
  if (a === 192 && b === 88 && c === 99) return false // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false // benchmarking 198.18.0.0/15
  if (a === 224 || a > 224) return false // multicast + reserved/broadcast (224.0.0.0/4, 240.0.0.0/4)
  return true
}

/** Expand an IPv6 literal to eight 16-bit groups; supports an embedded dotted-quad tail. */
function expandIPv6(text) {
  let value = String(text).toLowerCase()
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4 = parseIPv4(value.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = value.split('::')
  if (halves.length > 2) return null
  let groups
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    if (left.length + right.length >= 8) return null
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  } else {
    groups = value.split(':')
  }
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.map(group => Number.parseInt(group, 16))
}

function ipv4FromGroups(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

/** True only for globally routable IPv6 addresses; IPv4-mapped/compatible forms are classified by IPv4. */
function isPublicIPv6(text) {
  const groups = expandIPv6(text)
  if (!groups) return false
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  // IPv4-mapped ::ffff:0:0/96 (URL normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPublicIPv4(ipv4FromGroups(g6, g7))
  }
  // Deprecated IPv4-compatible ::/96, excluding unspecified (::) and loopback (::1).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return false
    return isPublicIPv4(ipv4FromGroups(g6, g7))
  }
  // Native IPv6: only global unicast 2000::/3, minus special-use allocations.
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 <= 0x01ff) return false // 2001::/23: Teredo, ORCHID, benchmarking, documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return false // 2001:db8::/32 documentation
  if (g0 === 0x2002) return false // 6to4 (embedded IPv4)
  if (g0 === 0x3ffe) return false // old 6bone
  return true
}

/** True only for a public IPv4 or IPv6 address literal. Anything unparseable is false. */
export function isPublicAddress(address) {
  if (typeof address !== 'string') return false
  const value = address.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (value === '' || value.includes('%')) return false
  const family = net.isIP(value)
  if (family === 4) return isPublicIPv4(value)
  if (family === 6) return isPublicIPv6(value)
  return false
}

function isValidDnsHostname(host) {
  if (host.length === 0 || host.length > 253 || host.includes('..')) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

/**
 * Pure URL-policy checks (no DNS): https only, no credentials, default port only, valid
 * hostname syntax / public IP literal, no local/internal/metadata names. Returns the parsed
 * target; never echoes the URL in errors.
 */
export function parseWebhookUrl(raw) {
  if (typeof raw !== 'string') throw unsafe('the account has no webhook URL string')
  const text = raw.trim()
  if (text === '') throw unsafe('the webhook URL is empty')
  if (text.length > 2048) throw unsafe('the webhook URL is too long')
  if (/[\u0000-\u001f\u007f\s]/.test(text)) throw unsafe('the webhook URL contains whitespace or control characters')
  let parsed
  try { parsed = new URL(text) } catch { throw unsafe('it is not a valid URL') }
  if (parsed.protocol !== 'https:') throw unsafe('only https:// URLs are allowed')
  if (parsed.username !== '' || parsed.password !== '' || /^https?:\/\/[^/?#]*@/i.test(text)) {
    throw unsafe('credentials in the URL are not allowed')
  }
  if (parsed.port !== '') throw unsafe('only the default HTTPS port 443 is allowed')
  let host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (host === '') throw unsafe('the URL must include a hostname')
  if (host.length > 253) throw unsafe('the hostname is too long')
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    throw unsafe('local, internal or metadata hostnames are not allowed')
  }
  const family = net.isIP(host)
  if (family !== 0) {
    if (!isPublicAddress(host)) throw unsafe('private, loopback, link-local, reserved, multicast or metadata addresses are not allowed')
  } else if (!isValidDnsHostname(host)) {
    throw unsafe('the hostname is not a valid public DNS name')
  }
  return { url: parsed.href, hostname: host, isIp: family !== 0 }
}

/**
 * Full URL policy including DNS. Resolves the hostname (unless it is an IP literal) and
 * rejects when any address is non-public or resolution fails. Throws HostError 400
 * unsafe_webhook_url. Injected `dnsLookup` is used by unit tests; production uses
 * node:dns/promises lookup with {all:true, verbatim:true}.
 * @returns {Promise<{url:string,hostname:string,isIp:boolean,addresses:string[]}>}
 */
export async function resolveWebhookTarget(raw, { dnsLookup = defaultDnsLookup } = {}) {
  const info = parseWebhookUrl(raw)
  if (info.isIp) return { ...info, addresses: [info.hostname] }
  let results
  try {
    results = await dnsLookup(info.hostname, { all: true, verbatim: true })
  } catch {
    throw unsafe('the hostname could not be resolved to a public address')
  }
  if (!Array.isArray(results) || results.length === 0) throw unsafe('the hostname did not resolve to any public address')
  const addresses = results.map(entry => (typeof entry === 'string' ? entry : entry?.address)).filter(address => typeof address === 'string' && address !== '')
  if (addresses.length === 0) throw unsafe('the hostname did not resolve to any public address')
  for (const address of addresses) {
    if (!isPublicAddress(address)) throw unsafe('the hostname resolves to a private, loopback, link-local, reserved or metadata address')
  }
  return { ...info, addresses }
}

/** URL hash stored in verification records; computed from the normalized URL (never stored raw). */
export function webhookUrlHash(raw) {
  return sha256Hex(parseWebhookUrl(raw).url)
}

/** Remove URL query strings / token-like values from short excerpts and error messages. */
export function sanitizeOutboundText(value, max = 300) {
  let text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  text = text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/([?&](?:token|access_token|api_key|apikey|key|secret|password|code|sig|signature)=)[^&\s]+/gi, '$1***')
    .replace(/(\b(?:token|access_token|api_key|apikey|secret|password|passwd|authorization|credential)\b\s*[:=]\s*)[^\s,;&]+/gi, '$1***')
  if (text.length > max) text = `${text.slice(0, Math.max(0, max - 1))}…`
  return text
}

/** Extract an explicit external id only when the destination JSON contains id/externalId. */
function explicitExternalId(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return undefined
  let parsed
  try { parsed = JSON.parse(trimmed) } catch { return undefined }
  if (!isPlainObject(parsed)) return undefined
  const candidate = parsed.externalId ?? parsed.id
  if (typeof candidate === 'string' && candidate.trim() !== '') return sanitizeOutboundText(candidate, 160)
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate).slice(0, 80)
  return undefined
}

/** Read at most maxBytes from a Response body; supports streaming bodies and text()-only fakes. */
async function readBoundedResponseBody(response, maxBytes) {
  const stream = response?.body
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader()
    const chunks = []
    let total = 0
    let truncated = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
        if (total + chunk.length > maxBytes) {
          chunks.push(chunk.slice(0, Math.max(0, maxBytes - total)))
          total = maxBytes
          truncated = true
          try { await reader.cancel() } catch { /* ignore */ }
          break
        }
        chunks.push(chunk)
        total += chunk.length
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length }
    return { text: new TextDecoder('utf-8', { fatal: false }).decode(merged), truncated }
  }
  if (typeof response?.text === 'function') {
    // Fallback for injected/fake responses without a stream; the stored excerpt is bounded.
    const text = String(await response.text())
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes }
  }
  return { text: '', truncated: false }
}

function cancelBody(response) {
  try { const result = response?.body?.cancel?.(); if (result && typeof result.catch === 'function') result.catch(() => {}) } catch { /* ignore */ }
}

/**
 * POST one JSON payload to a webhook with URL/DNS safety, no redirects, a total timeout and
 * a bounded response read. Never throws for network/URL outcomes; returns a typed outcome:
 *   {kind:'accepted', httpStatus, receivedAt, receipt:{httpStatus,receivedAt,bodyExcerpt?,externalId?}}
 *   {kind:'failed', httpStatus?, message, attemptOutcome}
 *   {kind:'unknown', message, attemptOutcome:'timeout'}
 * DNS is resolved again immediately before fetch; a hostname that now resolves to a
 * non-public address (or fails to resolve) is refused without dispatching.
 */
export async function postWebhook(rawUrl, {
  payload,
  idempotencyKey = '',
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  dnsLookup = defaultDnsLookup,
  now = Date.now,
} = {}) {
  const attemptAt = new Date(now()).toISOString()
  // Re-run the full URL + DNS policy immediately before dispatch (DNS-rebinding defence).
  try {
    await resolveWebhookTarget(rawUrl, { dnsLookup })
  } catch {
    return {
      kind: 'failed',
      attemptOutcome: 'blocked',
      message: 'Webhook hostname did not resolve to a public address immediately before dispatch; no request was sent.',
      attempt: { at: attemptAt, outcome: 'blocked', message: 'Webhook hostname did not resolve to a public address immediately before dispatch; no request was sent.' },
    }
  }
  if (typeof fetchImpl !== 'function') {
    return {
      kind: 'failed',
      attemptOutcome: 'network_error',
      message: 'Webhook connection failed; the request was not delivered.',
      attempt: { at: attemptAt, outcome: 'network_error', message: 'Webhook connection failed; the request was not delivered.' },
    }
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, Math.max(1, timeoutMs))
  const headers = { 'content-type': 'text/plain;charset=UTF-8' }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  let response
  try {
    response = await fetchImpl(rawUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload ?? {}),
      redirect: 'manual',
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    if (timedOut || error?.name === 'AbortError') {
      const message = 'Outcome unknown — the destination may have received the request; check it before retrying.'
      return { kind: 'unknown', attemptOutcome: 'timeout', message, attempt: { at: attemptAt, outcome: 'timeout', message } }
    }
    const message = 'Webhook connection failed; the request was not delivered.'
    return { kind: 'failed', attemptOutcome: 'network_error', message, attempt: { at: attemptAt, outcome: 'network_error', message } }
  }
  const status = Number(response?.status)
  const receivedAt = new Date(now()).toISOString()
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    clearTimeout(timer)
    cancelBody(response)
    const message = 'Webhook returned an invalid HTTP response; the outcome could not be confirmed.'
    return { kind: 'unknown', attemptOutcome: 'invalid_response', message, attempt: { at: attemptAt, outcome: 'invalid_response', message } }
  }
  if (status >= 300 && status <= 399) {
    clearTimeout(timer)
    cancelBody(response)
    return {
      kind: 'failed', httpStatus: status, attemptOutcome: 'redirect_blocked', message: 'redirect_blocked',
      attempt: { at: attemptAt, outcome: 'redirect_blocked', httpStatus: status, message: 'redirect_blocked' },
    }
  }
  if (status >= 200 && status <= 299) {
    let text = ''
    try {
      const body = await readBoundedResponseBody(response, WEBHOOK_MAX_RESPONSE_BYTES)
      text = body.text
    } catch {
      // Headers arrived with 2xx; the destination accepted the request even if the body was cut off.
      text = ''
    } finally {
      clearTimeout(timer)
    }
    const receipt = { httpStatus: status, receivedAt }
    const excerpt = sanitizeOutboundText(text, RECEIPT_EXCERPT_MAX)
    if (excerpt) receipt.bodyExcerpt = excerpt
    const externalId = explicitExternalId(text)
    if (externalId !== undefined) receipt.externalId = externalId
    return {
      kind: 'accepted', httpStatus: status, receivedAt, receipt,
      attempt: { at: attemptAt, outcome: 'http_2xx', httpStatus: status },
    }
  }
  // 4xx / 5xx: read nothing (cancel to release the socket); report only the status.
  clearTimeout(timer)
  cancelBody(response)
  const message = `Webhook returned HTTP ${status}.`
  return {
    kind: 'failed', httpStatus: status, attemptOutcome: 'http_error', message,
    attempt: { at: attemptAt, outcome: 'http_error', httpStatus: status, message },
  }
}

/**
 * Deep-copy a state value with every webhook URL and credential-looking field blanked.
 * Webhook URLs are Host-side secrets: state GET responses, the previous-state backup and the
 * canonical sidecar/backup must never carry them. The internal current state.json keeps the
 * webhook URL for Host-only verification/publishing (no credentials vault this round).
 */
export function redactStateSecrets(value) {
  if (Array.isArray(value)) return value.map(redactStateSecrets)
  if (!isPlainObject(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = /^webhook_?url$/i.test(key) || SECRET_KEY_PATTERN.test(key) ? '' : redactStateSecrets(item)
  }
  return out
}

/** Backwards-compatible name used by the state/canonical/backup paths (now redacts credentials too). */
export function redactWebhookUrls(value) {
  return redactStateSecrets(value)
}
