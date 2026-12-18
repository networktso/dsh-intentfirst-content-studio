/** POST /api/social-writer.research: evidence collection (strict/approved/web) + grounded synthesis. */

import {
  LIMITS, PROMPT_VERSION, REGISTRY_VERSION,
} from './config.js'
import {
  RESEARCH_REQUEST_FALLBACK_WARNING, buildCanonicalResearchContext,
} from './canonical-context.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { getLlmRoute } from './llm.js'
import { logWarn } from './log.js'
import { warningList } from './normalize.js'
import { buildResearchCall, buildResearchRepairCall } from './prompts.js'
import { callStructured } from './structured.js'
import {
  cleanInline, cleanText, isPlainObject, newRequestId, newRunId, safeUrl, sanitizeErrorMessage, truncate,
} from './util.js'
import { validateResearchRequest, validateResearchRequestCanonical } from './validate.js'

const WARNING_BASE = 'Research findings are proposals until reviewed; nothing is auto-approved.'

/** Add the round-3/4 request-context fallback notice to a normalized research result. */
function withResearchFallbackNotice(normalized, extra) {
  const issues = [...new Set([...(normalized.proposals?.warnings || []), ...(extra || []).filter(Boolean)])]
  return {
    ...normalized,
    proposals: { ...(normalized.proposals || { memory: [] }), warnings: issues },
    warning: composeWarning(issues),
  }
}

/** Compose the single top-level warning string from the base warning plus active issues. */
function composeWarning(issues) {
  if (issues.length === 0) return WARNING_BASE
  return truncate(`${WARNING_BASE} ${issues.join(' ')}`, 1800)
}

/** Best-effort display title from a URL's hostname. */
function titleFromUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./i, '') } catch { return '' }
}

/** Decode the common HTML entities in fetched pages. */
export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' }
  return text
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .replace(/&([a-z]+);/gi, (whole, name) => named[name.toLowerCase()] ?? whole)
}

/** Convert a fetched HTML page into readable text (bounded). */
export function htmlToText(html) {
  const source = String(html ?? '').slice(0, 400_000)
  let text = source
    .replace(/<(script|style|noscript|svg|template)[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  text = decodeEntities(text)
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Fetch one URL with a per-page timeout, returning text or a short failure reason. */
async function fetchPage(web, url, requestSignal, deadlineAt) {
  const remaining = deadlineAt - Date.now()
  if (remaining <= 500) return { ok: false, reason: 'time budget exhausted' }
  const timeoutMs = Math.max(1000, Math.min(LIMITS.researchFetchTimeoutMs, remaining))
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeoutSignal]) : timeoutSignal
  try {
    const result = await web.fetch({ url }, signal)
    if (requestSignal?.aborted) return { ok: false, cancelled: true, reason: 'cancelled' }
    if (typeof result?.statusCode === 'number' && result.statusCode >= 200 && result.statusCode < 300) {
      const content = typeof result?.body?.content === 'string' ? result.body.content : ''
      const text = result?.body?.kind === 'html' ? htmlToText(content) : cleanText(content)
      if (text) return { ok: true, text, finalUrl: result.url || url }
      return { ok: false, reason: 'empty page body' }
    }
    return { ok: false, reason: `HTTP ${result?.statusCode ?? 'error'}` }
  } catch (error) {
    if (requestSignal?.aborted) return { ok: false, cancelled: true, reason: 'cancelled' }
    return { ok: false, reason: sanitizeErrorMessage(error?.message ?? 'fetch failed', 120) }
  }
}

/** Attach sequential `src-N` ids to an evidence list. */
function withIds(items) {
  return items.map((item, i) => ({ id: `src-${i + 1}`, ...item }))
}

/** Public projection of evidence for the response `sources` array. */
function sourcesForResponse(evidence) {
  return evidence.map(item => ({
    id: item.id,
    title: item.title,
    url: item.url,
    snippet: truncate(cleanInline(item.snippet || item.excerpt || ''), 400),
    status: item.status,
  }))
}

/**
 * Collect evidence according to the research mode.
 * - strict_brand: supplied context only, never web.
 * - approved_sources: supplied sources; fetch up to 3 URLs when web fetch is ready.
 * - research_assisted: ctx.web.search (5) + fetch up to 3 pages, plus supplied sources.
 * @returns {Promise<{evidence: object[], warnings: string[], webUsed: boolean}>}
 */
export async function collectEvidence(ctx, req, route, requestSignal, deadlineAt) {
  const warnings = []
  let web = null
  try {
    web = typeof ctx.get === 'function' ? (ctx.get('web') ?? null) : null
  } catch {
    web = null
  }
  const supplied = req.context.sources.map((source) => {
    const excerpt = truncate(cleanText(source.excerpt), 2500)
    return {
      origin: 'supplied',
      title: source.title || titleFromUrl(source.url) || 'Supplied source',
      url: source.url,
      excerpt,
      snippet: truncate(cleanInline(excerpt), 360),
      status: 'search_only',
    }
  })

  if (req.mode === 'strict_brand') {
    warnings.push('strict_brand mode: no web search or fetch was performed; findings rely only on the supplied project context and any supplied source excerpts.')
    return { evidence: withIds(supplied), warnings, webUsed: false }
  }

  if (req.mode === 'approved_sources') {
    if (supplied.length === 0) {
      warnings.push('No approved sources were supplied; no web research was performed.')
      return { evidence: [], warnings, webUsed: false }
    }
    let fetchReady = false
    if (web && typeof web.fetch === 'function') {
      try {
        fetchReady = typeof web.fetchReady === 'function' ? (await web.fetchReady()) === true : true
      } catch {
        fetchReady = false
      }
    }
    if (!fetchReady) {
      const usable = supplied.some(item => item.excerpt !== '')
      if (!usable) {
        throw new HostError(503, 'web_unavailable',
          'Web fetch is unavailable and the approved sources contain no excerpts to work from.')
      }
      warnings.push('Web fetch is unavailable; findings rely on the supplied source excerpts only.')
      return { evidence: withIds(supplied), warnings, webUsed: false }
    }
    let attempted = 0
    for (const item of supplied) {
      if (attempted >= 3) break
      if (!/^https?:\/\//i.test(item.url)) continue
      attempted += 1
      const fetched = await fetchPage(web, item.url, requestSignal, deadlineAt)
      if (fetched.cancelled) throw new HostError(504, 'cancelled', 'The request was cancelled.')
      if (fetched.ok) {
        item.excerpt = truncate(fetched.text, 2500)
        item.status = 'fetched'
        if (!item.snippet) item.snippet = truncate(cleanInline(fetched.text), 360)
      } else {
        item.status = 'unavailable'
        warnings.push(item.excerpt
          ? `Could not fetch approved source ${item.url} (${fetched.reason}); using the supplied excerpt.`
          : `Could not fetch approved source ${item.url} (${fetched.reason}); no excerpt is available.`)
      }
    }
    const anyUsable = supplied.some(item => item.excerpt !== '' || item.snippet !== '')
    if (!anyUsable) warnings.push('None of the approved sources could be retrieved or contained usable excerpts.')
    return { evidence: withIds(supplied), warnings, webUsed: attempted > 0 }
  }

  // research_assisted
  if (!web || typeof web.search !== 'function') {
    throw new HostError(503, 'web_unavailable', 'Web research is unavailable: the web search service is not mounted.')
  }
  const remaining = deadlineAt - Date.now()
  if (remaining <= 1000) throw new HostError(504, 'timeout', 'The research request timed out before web search could start.')
  let searchResult
  try {
    const timeoutSignal = AbortSignal.timeout(Math.min(LIMITS.researchSearchTimeoutMs, remaining))
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeoutSignal]) : timeoutSignal
    // No llmProvider: this is a Host background call with no initiating Session. Leaving it
    // unset lets ctx.web prefer its direct Search API provider instead of the legacy
    // session-bound Messages search, which cannot use the account credential out of session.
    searchResult = await web.search({ query: req.query, maxResults: 5 }, signal)
  } catch (error) {
    if (requestSignal?.aborted) throw new HostError(504, 'cancelled', 'The request was cancelled.')
    if (Date.now() >= deadlineAt - 500) throw new HostError(504, 'timeout', 'The research request timed out during web search.')
    throw new HostError(503, 'web_unavailable',
      `Web research is unavailable: ${sanitizeErrorMessage(error?.message ?? 'web search failed', 260)}`)
  }
  const evidence = []
  const seen = new Set()
  const searchSources = Array.isArray(searchResult?.sources) ? searchResult.sources.slice(0, 5) : []
  for (const source of searchSources) {
    if (!isPlainObject(source)) continue
    const url = safeUrl(source.url)
    if (!url || seen.has(url)) continue
    seen.add(url)
    const snippet = cleanInline(source.snippet ?? source.summary ?? '')
    const excerptRaw = cleanText(source.summary ?? source.snippet ?? '')
    evidence.push({
      origin: 'search',
      title: cleanInline(source.title ?? '') || titleFromUrl(url),
      url,
      excerpt: truncate(excerptRaw, 1200),
      snippet: truncate(snippet, 360),
      status: 'search_only',
    })
  }
  if (evidence.length === 0) warnings.push('Web search returned no usable results.')
  for (const item of supplied) {
    if (item.url !== '' && seen.has(item.url)) continue
    if (item.url !== '') seen.add(item.url)
    evidence.push(item)
  }
  const fetchTargets = evidence.filter(item => item.origin === 'search').slice(0, 3)
  for (const item of fetchTargets) {
    const fetched = await fetchPage(web, item.url, requestSignal, deadlineAt)
    if (fetched.cancelled) throw new HostError(504, 'cancelled', 'The request was cancelled.')
    if (fetched.ok) {
      item.excerpt = truncate(fetched.text, 2500)
      item.status = 'fetched'
      if (!item.snippet) item.snippet = truncate(cleanInline(fetched.text), 360)
    } else {
      warnings.push(`Could not fetch ${item.url} (${fetched.reason}); using the search snippet only.`)
      if (item.excerpt === '' && item.snippet === '') item.status = 'unavailable'
    }
  }
  return { evidence: withIds(evidence), warnings, webUsed: true }
}

/** Normalize a memory proposal's source refs against the allowed references. */
function normalizeRefs(value, known) {
  const refs = []
  let invalid = 0
  if (!Array.isArray(value)) return { refs, invalid }
  for (const ref of value) {
    if (typeof ref !== 'string') { invalid += 1; continue }
    const cleaned = cleanInline(ref)
    if (known.has(cleaned)) {
      if (!refs.includes(cleaned)) refs.push(cleaned)
    } else {
      invalid += 1
    }
  }
  return { refs, invalid }
}

/**
 * Validate and normalize research model JSON. Drops references/URLs that were not supplied.
 * @param {unknown} root parsed model JSON
 * @param {object} req validated research request
 * @param {{evidence: object[], warnings: string[]}} evidenceResult from collectEvidence
 */
export function normalizeResearchResult(root, req, evidenceResult) {
  if (!isPlainObject(root)) throw new HostError(502, 'malformed_response', 'The research response was not a JSON object.')
  const known = new Set(evidenceResult.evidence.map(item => item.url).filter(Boolean))
  known.add('project')
  if (req.context.memory.length > 0) known.add('memory')

  const issues = [...evidenceResult.warnings]
  for (const warning of warningList(root.warnings)) issues.push(warning)
  const rawProposals = isPlainObject(root.proposals) ? root.proposals : {}
  for (const warning of warningList(rawProposals.warnings)) issues.push(warning)

  let summary = cleanText(root.summary ?? root.overview ?? '')
  const rawFindings = Array.isArray(root.findings) ? root.findings : []
  const findings = []
  let invalidRefs = 0
  let forcedUnverified = 0
  for (const item of rawFindings) {
    if (!isPlainObject(item)) continue
    const claim = cleanText(item.claim ?? item.text ?? item.statement ?? '')
    if (!claim) continue
    const { refs, invalid } = normalizeRefs(item.sourceRefs ?? item.refs, known)
    invalidRefs += invalid
    let support = item.support === 'supported' ? 'supported' : 'unverified'
    if (support === 'supported' && refs.length === 0) {
      support = 'unverified'
      forcedUnverified += 1
    }
    findings.push({ claim: truncate(claim, 600), sourceRefs: refs, support })
    if (findings.length >= LIMITS.maxFindings) break
  }
  if (invalidRefs > 0) issues.push(`Removed ${invalidRefs} source reference(s) that were not present in the supplied evidence.`)
  if (forcedUnverified > 0) issues.push('Some findings lacked a valid source reference and were downgraded to unverified.')
  if (findings.some(item => item.support === 'unverified')) issues.push('One or more findings are unverified; review them before using them.')

  const rawMemory = Array.isArray(rawProposals.memory) ? rawProposals.memory : Array.isArray(root.memory) ? root.memory : []
  const memory = []
  let memoryInvalidRefs = 0
  let memoryDropped = 0
  for (const item of rawMemory) {
    if (!isPlainObject(item)) { memoryDropped += 1; continue }
    const title = cleanInline(item.title ?? '')
    const detail = cleanText(item.detail ?? '')
    if (!title || !detail) { memoryDropped += 1; continue }
    const { refs, invalid } = normalizeRefs(item.sourceRefs ?? item.refs, known)
    memoryInvalidRefs += invalid
    if (refs.length === 0) {
      memoryDropped += 1
      continue
    }
    memory.push({ title: truncate(title, 120), detail: truncate(detail, 600), sourceRefs: refs.slice(0, 4) })
    if (memory.length >= LIMITS.maxMemoryProposals) break
  }
  if (memoryInvalidRefs > 0) issues.push(`Removed ${memoryInvalidRefs} unsupported reference(s) from memory proposals.`)
  if (memoryDropped > 0) issues.push(`Dropped ${memoryDropped} memory proposal(s) without a valid source reference.`)
  if (findings.length === 0 && summary === '') {
    throw new HostError(502, 'malformed_response', 'The research response contained neither a summary nor any findings.')
  }
  if (summary === '') summary = truncate(findings.slice(0, 3).map(item => item.claim).join(' '), 900)

  const inaccessible = evidenceResult.evidence.filter(item => item.status === 'unavailable').length
  if (inaccessible > 0) issues.push(`${inaccessible} source(s) were inaccessible; findings may be incomplete.`)
  if (req.mode === 'research_assisted' && evidenceResult.evidence.some(item => item.status === 'search_only' && item.excerpt !== '')) {
    issues.push('Some sources were read from search snippets only, not full pages.')
  }
  const uniqueIssues = [...new Set(issues)]
  return {
    summary,
    findings,
    sources: sourcesForResponse(evidenceResult.evidence),
    proposals: { memory, warnings: uniqueIssues },
    warning: composeWarning(uniqueIssues),
  }
}

/** Honest empty result used when a web-backed mode produced no usable evidence at all. */
function emptyResearchResult(req, evidenceResult) {
  const issues = [...evidenceResult.warnings]
  issues.push(evidenceResult.evidence.length === 0
    ? 'No usable web or supplied evidence was found for this query.'
    : 'No usable excerpts were available from the search results or supplied sources.')
  const uniqueIssues = [...new Set(issues)]
  return {
    summary: 'No usable evidence was retrieved for this query, so no research findings or memory proposals were produced. Try a more specific query or add approved sources with excerpts.',
    findings: [],
    sources: sourcesForResponse(evidenceResult.evidence),
    proposals: { memory: [], warnings: uniqueIssues },
    warning: composeWarning(uniqueIssues),
  }
}

/**
 * Create the research route handler.
 * @param {{ctx: object, store: import('./store.js').HostStore}} deps
 */
export function createResearchHandler({ ctx, store }) {
  return async function handleResearch(request) {
    const startedAt = Date.now()
    const runId = newRunId()
    let req = null
    let route = null
    let ctxInfo = null
    let canonicalMode = false
    let recorded = false

    const recordRun = async (status, extra = {}) => {
      if (recorded) return
      recorded = true
      const completedAt = Date.now()
      await store.recordRun({
        id: runId,
        requestId: req?.requestId ?? '',
        projectId: req?.projectId ?? '',
        kind: 'research',
        projectType: req?.context?.project?.type ?? req?.requestedProjectType ?? '',
        agentId: 'research',
        mode: req?.mode ?? '',
        provider: route?.provider ?? '',
        model: route?.model ?? '',
        startedAt,
        completedAt,
        latencyMs: completedAt - startedAt,
        status,
        errorCode: extra.errorCode ?? null,
        attempts: extra.attempts ?? 0,
        finishKinds: extra.finishKinds ?? [],
        usage: extra.usage ?? null,
        promptVersion: PROMPT_VERSION,
        registryVersion: REGISTRY_VERSION,
        // Only set once a context source is resolved; unknown-project/type conflicts before
        // that leave contextSource absent (consistent with generate).
        ...(ctxInfo ? { contextSource: ctxInfo.source } : {}),
        ...(canonicalMode && ctxInfo?.source === 'canonical'
          ? { stateRevision: ctxInfo.stateRevision, brandId: ctxInfo.brandId }
          : {}),
      })
    }

    try {
      const body = await readJsonBody(request, LIMITS.researchBodyBytes)
      // Round 4: canonical stored context wins when a usable sidecar matches the v2 state.
      // Otherwise keep the round-2 request-context behaviour and say so.
      const canonicalInfo = await store.ensureCanonical()
      const canonicalStore = canonicalInfo?.available === true && canonicalInfo.store ? canonicalInfo.store : null
      if (canonicalStore) {
        req = validateResearchRequestCanonical(body)
        if (req.requestId === '') req.requestId = newRequestId()
        const built = buildCanonicalResearchContext({ req, canonical: canonicalStore, status: canonicalInfo })
        req = built.req
        ctxInfo = built.contextInfo
        canonicalMode = true
      } else {
        req = validateResearchRequest(body)
        if (req.requestId === '') req.requestId = newRequestId()
        const warnings = [RESEARCH_REQUEST_FALLBACK_WARNING]
        if (canonicalInfo?.warning) warnings.push(canonicalInfo.warning)
        ctxInfo = { source: 'request', warnings: [...new Set(warnings)] }
      }
      route = getLlmRoute(ctx)
      const deadlineAt = startedAt + LIMITS.researchTimeoutMs

      const evidenceResult = await collectEvidence(ctx, req, route, request.signal, deadlineAt)
      const usableEvidence = evidenceResult.evidence.some(item => item.excerpt !== '' || item.snippet !== '')
      let normalized
      let outcome = null
      if (req.mode !== 'strict_brand' && !usableEvidence) {
        normalized = emptyResearchResult(req, evidenceResult)
      } else {
        if (!route.available) {
          await recordRun('failed', { errorCode: 'llm_unavailable' })
          throw new HostError(503, 'llm_unavailable',
            'AI research is unavailable: no default model is configured or the model service is missing.')
        }
        outcome = await callStructured({
          route,
          requestSignal: request.signal,
          deadlineAt,
          buildCall: () => buildResearchCall(req, evidenceResult.evidence),
          buildRepair: failure => buildResearchRepairCall(req, evidenceResult.evidence, failure),
          normalize: parsed => normalizeResearchResult(parsed, req, evidenceResult),
        })
        normalized = outcome.value
      }

      if (ctxInfo.source === 'request') {
        normalized = withResearchFallbackNotice(normalized, ctxInfo.warnings || [])
      }

      const completedAt = Date.now()
      const latencyMs = completedAt - startedAt
      const usage = outcome?.usage ?? { inputTokens: 0, outputTokens: 0 }
      await recordRun('completed', {
        attempts: outcome?.attempts ?? 0,
        finishKinds: outcome?.finishKinds ?? [],
        usage,
      })
      return jsonResponse({
        ok: true,
        runId,
        mode: req.mode,
        query: req.query,
        summary: normalized.summary,
        findings: normalized.findings,
        sources: normalized.sources,
        proposals: normalized.proposals,
        warning: normalized.warning,
        provider: route?.provider ?? '',
        model: route?.model ?? '',
        latencyMs,
        usage,
        // Additive Round-4 context source block. Canonical: {source, stateRevision, projectId,
        // brandId}. Fallback: {source:'request', warnings:[…]} (also in `warning`/proposals).
        context: {
          source: ctxInfo.source,
          ...(canonicalMode ? {
            stateRevision: ctxInfo.stateRevision,
            projectId: ctxInfo.projectId,
            brandId: ctxInfo.brandId,
          } : {}),
          ...(Array.isArray(ctxInfo.warnings) && ctxInfo.warnings.length ? { warnings: ctxInfo.warnings } : {}),
        },
        run: {
          id: runId,
          requestId: req.requestId,
          projectId: req.projectId,
          createdAt: startedAt,
          completedAt,
          contextSource: ctxInfo.source,
          ...(canonicalMode ? { stateRevision: ctxInfo.stateRevision, brandId: ctxInfo.brandId } : {}),
        },
      })
    } catch (error) {
      if (req !== null && !recorded) {
        const code = error instanceof HostError ? error.code : 'internal_error'
        const status = code === 'timeout' ? 'timeout'
          : code === 'cancelled' ? 'cancelled'
            : code === 'malformed_response' ? 'malformed'
              : 'failed'
        await recordRun(status, {
          errorCode: code,
          attempts: Number.isInteger(error?.attempts) ? error.attempts : null,
          finishKinds: Array.isArray(error?.finishKinds) ? error.finishKinds : [],
          usage: error?.usage ?? null,
        })
      }
      if (!(error instanceof HostError)) {
        logWarn(ctx, `research ${runId} failed: ${sanitizeErrorMessage(error?.message ?? '', 220)}`)
      }
      return errorResponse(error)
    }
  }
}
