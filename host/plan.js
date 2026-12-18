/**
 * POST /api/social-writer.plan — Round-5 calendar planning: canonical/request grounding,
 * configured-model planning JSON, bounded repair, strict date/platform/item normalization,
 * run metadata only (no state/canonical/memory/document writes, no auto-import).
 */

import { createHash } from 'node:crypto'

import {
  LIMITS, PLAN_PROMPT_VERSION, REGISTRY_VERSION,
} from './config.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { getLlmRoute } from './llm.js'
import { logWarn } from './log.js'
import { buildCanonicalPlanContext, buildRequestPlanContext } from './plan-context.js'
import {
  isCalendarDate, isValidTimeZone, resolvePlanWindow,
} from './plan-utils.js'
import { buildPlanCall, buildPlanRepairCall } from './prompts.js'
import { callStructured } from './structured.js'
import {
  cleanInline, isPlainObject, newRequestId, newRunId, sanitizeErrorMessage, truncate,
} from './util.js'
import { validatePlanRequest, validatePlanRequestCanonical } from './validate.js'

const PLAN_FORMATS = new Set(['post', 'thread', 'article', 'page', 'other'])

function defaultFormatFor(platform) {
  if (platform === 'website') return 'page'
  if (platform === 'blog') return 'article'
  return 'post'
}

function field(value, max) {
  const text = cleanInline(value)
  return text.length > max ? truncate(text, max) : text
}

function modelWarnings(root) {
  if (!Array.isArray(root?.warnings)) return []
  return root.warnings
    .filter(item => typeof item === 'string')
    .map(item => truncate(cleanInline(item), 400))
    .filter(Boolean)
    .slice(0, 12)
}

/** Deterministic Host id for one planned item (stable for the same date/platform/title/time). */
function planItemId(item, used) {
  const key = `${item.date}|${item.platform}|${item.title.toLowerCase().replace(/\s+/g, ' ').trim()}|${item.time || ''}`
  const base = `plan-${createHash('sha256').update(key).digest('hex').slice(0, 10)}`
  let id = base
  let n = 2
  while (used.has(id)) { id = `${base}-${n}`; n += 1 }
  used.add(id)
  return id
}

/**
 * Validate and normalize model plan JSON. Shape failures (not an object / missing items
 * array) throw a repairable 502 malformed_response. Individual bad items are dropped with
 * warnings (invalid/out-of-window date, disallowed platform, empty title+hook, duplicate);
 * clamped items produce a warning. Items are sorted by date then platform (time/title
 * tie-breaks), clamped to maxItems, and assigned deterministic `plan-…` ids.
 *
 * @param {unknown} root parsed model JSON
 * @param {{startDate:string,endDate:string,days:number,platforms:string[],maxItems:number}} options
 * @returns {{items: object[], warnings: string[]}}
 */
export function normalizePlanResult(root, { startDate, endDate, days, platforms, maxItems }) {
  if (!isPlainObject(root)) {
    throw new HostError(502, 'malformed_response', 'The plan response was not a JSON object.')
  }
  if (!Array.isArray(root.items)) {
    throw new HostError(502, 'malformed_response', 'The plan response did not contain an items array.')
  }
  if (!isCalendarDate(startDate) || !isCalendarDate(endDate) || !Array.isArray(platforms) || platforms.length === 0) {
    throw new HostError(500, 'internal_error', 'The plan window was not prepared correctly.')
  }
  const warnings = []
  const platformSet = new Set(platforms)
  const seen = new Map()
  const candidates = []
  const rawItems = root.items.slice(0, 500)
  if (root.items.length > 500) warnings.push(`The model returned ${root.items.length} items; only the first 500 were considered.`)

  rawItems.forEach((entry, index) => {
    const n = index + 1
    if (!isPlainObject(entry)) {
      warnings.push(`Dropped plan item #${n}: the item is not an object.`)
      return
    }
    const rawDate = typeof entry.date === 'string' ? entry.date.trim() : ''
    if (!isCalendarDate(rawDate)) {
      warnings.push(`Dropped plan item #${n}: date ${rawDate ? `"${field(rawDate, 40)}"` : '(missing)'} is not a valid YYYY-MM-DD calendar date.`)
      return
    }
    if (rawDate < startDate || rawDate > endDate) {
      warnings.push(`Dropped plan item #${n}: date ${rawDate} is outside the plan window ${startDate}..${endDate}.`)
      return
    }
    const rawPlatform = typeof entry.platform === 'string' ? entry.platform.trim().toLowerCase() : ''
    if (!platformSet.has(rawPlatform)) {
      warnings.push(`Dropped plan item #${n}: platform ${rawPlatform ? `"${field(rawPlatform, 40)}"` : '(missing)'} is not allowed for this plan (allowed: ${platforms.join(', ')}).`)
      return
    }
    let title = field(entry.title ?? entry.heading ?? entry.topic ?? '', 200)
    let angle = field(entry.angle ?? entry.angleIdea ?? '', 300)
    let hook = field(entry.hook ?? entry.hookIdea ?? '', 500)
    // title/hook required; fall back across angle/title/hook before dropping.
    if (title === '') title = angle || hook
    if (hook === '') hook = title || angle
    if (angle === '') angle = title || hook
    if (title === '') {
      warnings.push(`Dropped plan item #${n}: title and hook are both empty and no angle/title fallback is available.`)
      return
    }
    let time = null
    if (entry.time !== undefined && entry.time !== null && entry.time !== '') {
      const match = /^(\d{1,2}):(\d{2})$/.exec(String(entry.time).trim())
      if (match && Number(match[1]) >= 0 && Number(match[1]) <= 23 && Number(match[2]) >= 0 && Number(match[2]) <= 59) {
        time = `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`
      } else {
        warnings.push(`Cleared invalid time for plan item #${n} (expected HH:MM; value was "${field(String(entry.time), 30)}").`)
      }
    }
    let timeZone = null
    if (entry.timeZone !== undefined && entry.timeZone !== null && entry.timeZone !== '') {
      if (isValidTimeZone(entry.timeZone)) timeZone = String(entry.timeZone).trim()
      else warnings.push(`Cleared invalid timeZone for plan item #${n} (expected a valid IANA time zone).`)
    }
    let format = typeof entry.format === 'string' ? entry.format.trim().toLowerCase() : ''
    if (!PLAN_FORMATS.has(format)) format = defaultFormatFor(rawPlatform)
    const item = {
      date: rawDate,
      time,
      timeZone,
      platform: rawPlatform,
      format,
      title,
      hook,
      angle,
      objective: field(entry.objective ?? entry.goal ?? '', 300),
      audience: field(entry.audience ?? '', 300),
      cta: field(entry.cta ?? '', 300),
      rationale: field(entry.rationale ?? entry.why ?? '', 1000),
    }
    const dedupeKey = `${item.date}|${item.platform}|${item.title.toLowerCase().replace(/\s+/g, ' ').trim()}`
    if (seen.has(dedupeKey)) {
      warnings.push(`Dropped duplicate plan item #${n} (same date, platform and normalized title as plan item #${seen.get(dedupeKey)}).`)
      return
    }
    seen.set(dedupeKey, n)
    candidates.push(item)
  })

  candidates.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    || (a.platform < b.platform ? -1 : a.platform > b.platform ? 1 : 0)
    || ((a.time || '') < (b.time || '') ? -1 : (a.time || '') > (b.time || '') ? 1 : 0)
    || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))

  let kept = candidates
  if (Number.isFinite(maxItems) && kept.length > maxItems) {
    const dropped = kept.length - maxItems
    kept = kept.slice(0, maxItems)
    warnings.push(`Plan item limit reached: kept the first ${maxItems} item(s) after sorting by date and platform and dropped ${dropped} further item(s).`)
  }
  if (root.items.length === 0) warnings.push('The model returned no plan items.')
  else if (kept.length === 0) warnings.push('No valid plan items remained after validation; see the dropped-item warnings above.')

  const used = new Set()
  const items = kept.map(item => ({ id: planItemId(item, used), ...item }))
  return { items, warnings: [...new Set([...warnings, ...modelWarnings(root)])] }
}

/**
 * Create the calendar-plan route handler.
 * @param {{ctx: object, store: import('./store.js').HostStore}} deps
 */
export function createPlanHandler({ ctx, store }) {
  return async function handlePlan(request) {
    const startedAt = Date.now()
    const runId = newRunId()
    let req = null
    let route = null
    let ctxInfo = null
    let plan = null
    let recorded = false

    const recordRun = async (status, extra = {}) => {
      if (recorded) return
      recorded = true
      const completedAt = Date.now()
      await store.recordRun({
        id: runId,
        requestId: req?.requestId ?? '',
        projectId: req?.projectId ?? '',
        kind: 'plan',
        projectType: plan?.projectType ?? req?.projectType ?? req?.projectTypeHint ?? '',
        agentId: 'plan',
        provider: route?.provider ?? '',
        model: route?.model ?? '',
        startedAt,
        completedAt,
        latencyMs: completedAt - startedAt,
        status,
        errorCode: extra.errorCode ?? null,
        attempts: extra.attempts ?? null,
        finishKinds: extra.finishKinds ?? [],
        usage: extra.usage ?? null,
        ...(plan ? {
          days: plan.days, startDate: plan.startDate, endDate: plan.endDate, platforms: plan.platforms,
          maxItems: plan.maxItems,
        } : {}),
        promptVersion: PLAN_PROMPT_VERSION,
        registryVersion: REGISTRY_VERSION,
        // Only set once a context source exists; unknown-project/type selection conflicts leave
        // contextSource/stateRevision absent (consistent with generate/research).
        ...(ctxInfo ? {
          contextSource: ctxInfo.source,
          stateRevision: ctxInfo.stateRevision ?? 0,
          ...(ctxInfo.source === 'canonical' ? { brandId: ctxInfo.brandId } : {}),
        } : {}),
      })
    }

    try {
      const body = await readJsonBody(request, LIMITS.planBodyBytes)
      const canonicalInfo = await store.ensureCanonical()
      const canonicalStore = canonicalInfo?.available === true && canonicalInfo.store ? canonicalInfo.store : null
      let built
      let canonicalMode = false
      if (canonicalStore) {
        req = validatePlanRequestCanonical(body)
        if (req.requestId === '') req.requestId = newRequestId()
        built = buildCanonicalPlanContext({ req, canonical: canonicalStore, status: canonicalInfo })
        canonicalMode = true
      } else {
        req = validatePlanRequest(body)
        if (req.requestId === '') req.requestId = newRequestId()
        built = buildRequestPlanContext({ req, canonicalInfo })
      }
      req = { ...req, platforms: built.platforms, projectType: built.projectType }
      ctxInfo = built.contextInfo
      const window = resolvePlanWindow({
        days: req.days,
        startDate: req.startDate,
        clientTimeZone: req.clientTimeZone,
        projectTimeZone: built.projectTimeZone,
        now: startedAt,
      })
      const maxItems = Math.min(LIMITS.planMaxItems, Math.max(LIMITS.planMinItems, req.days * LIMITS.planItemsPerDay))
      plan = {
        startDate: window.startDate,
        endDate: window.endDate,
        days: req.days,
        platforms: [...req.platforms],
        maxItems,
        projectType: req.projectType,
      }

      route = getLlmRoute(ctx)
      if (!route.available) {
        await recordRun('failed', { errorCode: 'llm_unavailable' })
        throw new HostError(503, 'llm_unavailable',
          'AI planning is unavailable: no default model is configured or the model service is missing.')
      }
      if (request.signal?.aborted) throw new HostError(504, 'cancelled', 'The request was cancelled.')
      const deadlineAt = startedAt + LIMITS.planTimeoutMs
      let outcome
      try {
        outcome = await callStructured({
          route,
          requestSignal: request.signal,
          deadlineAt,
          buildCall: () => buildPlanCall({ ...req, ...plan }, built.grounding),
          buildRepair: failure => buildPlanRepairCall({ ...req, ...plan }, built.grounding, failure),
          normalize: parsed => normalizePlanResult(parsed, {
            startDate: window.startDate, endDate: window.endDate, days: req.days,
            platforms: req.platforms, maxItems,
          }),
        })
      } catch (error) {
        await recordRunForError(error)
        throw error
      }

      const normalized = outcome.value
      const warnings = [...new Set([
        ...(built.warnings || []),
        ...(ctxInfo.warnings || []),
        ...(normalized.warnings || []),
      ].filter(text => typeof text === 'string' && text.trim()))]
      const completedAt = Date.now()
      const latencyMs = completedAt - startedAt
      await recordRun('completed', {
        attempts: outcome.attempts,
        finishKinds: outcome.finishKinds,
        usage: outcome.usage,
      })
      return jsonResponse({
        ok: true,
        runId,
        status: 'completed',
        startDate: plan.startDate,
        endDate: plan.endDate,
        days: plan.days,
        items: normalized.items,
        warnings,
        provider: route.provider,
        model: route.model,
        latencyMs,
        usage: outcome.usage,
        context: ctxInfo,
        run: {
          id: runId,
          requestId: req.requestId,
          projectId: req.projectId,
          createdAt: startedAt,
          completedAt,
          contextSource: ctxInfo.source,
          stateRevision: ctxInfo.stateRevision ?? 0,
          ...(canonicalMode ? { brandId: ctxInfo.brandId } : {}),
        },
      })
    } catch (error) {
      if (req !== null && !recorded) await recordRunForError(error)
      if (!(error instanceof HostError)) {
        logWarn(ctx, `plan ${runId} failed: ${sanitizeErrorMessage(error?.message ?? '', 220)}`)
      }
      return errorResponse(error)
    }

    /** Map a thrown error to a run status + code without storing its message. */
    async function recordRunForError(error) {
      if (recorded) return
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
  }
}
