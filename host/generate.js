/**
 * POST /api/social-writer.generate: build the trusted Context Builder package, call the
 * configured model with the rendered package, normalize, validate content + claims, record
 * the run and a bounded manifest.
 */

import { LIMITS, PROMPT_VERSION } from './config.js'
import { buildGenerateContextPackage, effectiveRequest } from './context-package.js'
import {
  applyRequestFallback, buildCanonicalContext, canonicalProjectTypeConflict,
  canonicalUnknownProjectConflict, findCanonicalProject,
} from './canonical-context.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { getLlmRoute } from './llm.js'
import { logWarn } from './log.js'
import { normalizeGenerateResult } from './normalize.js'
import { buildGenerateCall, buildGenerateRepairCall } from './prompts.js'
import { callStructured } from './structured.js'
import { newRequestId, newRunId, sanitizeErrorMessage } from './util.js'
import {
  validateGenerateRequest, validateGenerateRequestCanonical, validateRequestEnvelope,
} from './validate.js'
import {
  aggregateValidation, annotateVariantWithValidation, publicVariant,
} from './validation.js'

/** Merge context missing-field questions with model questions, deduped and bounded. */
export function mergeClarifications(contextQuestions, modelQuestions) {
  const out = []
  const seen = new Set()
  for (const question of [...(contextQuestions || []), ...(modelQuestions || [])]) {
    if (typeof question !== 'string') continue
    const text = question.trim()
    if (!text) continue
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= 12) break
  }
  return out
}

/**
 * Create the generate route handler.
 * @param {{ctx: object, store: import('./store.js').HostStore}} deps
 * @returns {(request: Request) => Promise<Response>}
 */
export function createGenerateHandler({ ctx, store }) {
  return async function handleGenerate(request) {
    const startedAt = Date.now()
    const runId = newRunId()
    /** @type {ReturnType<typeof validateGenerateRequest>|null} */
    let req = null
    let route = null
    let ctxBuild = null
    let canonicalMode = false
    let recorded = false

    const recordRun = async (status, extra = {}) => {
      if (recorded) return
      recorded = true
      const completedAt = Date.now()
      const safeReq = req
      const manifest = ctxBuild?.pkg?.manifest ?? null
      await store.recordRun({
        id: runId,
        requestId: safeReq?.requestId ?? '',
        projectId: safeReq?.projectId ?? '',
        kind: 'generate',
        projectType: safeReq?.projectType ?? '',
        agentId: safeReq?.agentId ?? '',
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
        // Shared agent prompt/registry versions when a context package exists; the Host
        // prompt version is recorded separately for diagnostics.
        promptVersion: manifest?.promptVersion ?? PROMPT_VERSION,
        registryVersion: manifest?.registryVersion ?? '',
        hostPromptVersion: PROMPT_VERSION,
        contextManifestId: manifest?.id ?? ctxBuild?.pkg?.manifestId ?? null,
        validationSummary: extra.validationSummary ?? null,
        // Only set when a context package exists; selection conflicts before context build
        // (unknown project / type mismatch) leave it absent rather than claiming a source.
        ...(ctxBuild ? { contextSource: ctxBuild.contextResponse.source } : {}),
        ...(canonicalMode ? {
          stateRevision: ctxBuild?.contextResponse?.stateRevision ?? null,
          brandId: ctxBuild?.pkg?.manifest?.brandId ?? '',
          authorId: ctxBuild?.contextResponse?.authorId || null,
          audienceId: ctxBuild?.contextResponse?.audienceId || null,
        } : {}),
      })
    }

    try {
      const body = await readJsonBody(request, LIMITS.generateBodyBytes)
      const envelope = validateRequestEnvelope(body)

      // 0) Round-3 canonical source selection. A valid sidecar matching the stored v2 state
      //    revision wins; client context is not authoritative in that case. Without a usable
      //    sidecar the round-2 request-context path is kept and marked `source:'request'`.
      const canonicalInfo = await store.ensureCanonical()
      const canonicalStore = canonicalInfo?.available === true && canonicalInfo.store ? canonicalInfo.store : null
      if (canonicalStore) {
        // Validate the canonical-shaped request (brief/top-level; client context is ignored)
        // before selection conflicts so a malformed request is still a 400.
        req = validateGenerateRequestCanonical(body, envelope)
        if (req.requestId === '') req.requestId = newRequestId()
        const project = findCanonicalProject(canonicalStore, envelope.projectId)
        if (!project) {
          const conflict = canonicalUnknownProjectConflict(envelope.projectId)
          throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
        }
        if (project.type && project.type !== envelope.projectType) {
          const conflict = canonicalProjectTypeConflict(project, envelope.projectType)
          throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
        }
        canonicalMode = true
        const built = buildCanonicalContext({ req, canonical: canonicalStore, status: canonicalInfo })
        req = built.req
        ctxBuild = built
      } else {
        req = validateGenerateRequest(body)
        if (req.requestId === '') req.requestId = newRequestId()
        ctxBuild = applyRequestFallback(buildGenerateContextPackage(req), canonicalInfo)
      }

      // 1) Trusted context package (shared Context Builder). Missing optional fields do not
      //    block; only severity:'error' conflicts (scope/relationship) do.
      await store.recordManifest({
        ...ctxBuild.pkg.manifest,
        recordedAt: Date.now(),
        runId,
        contextSource: ctxBuild.contextResponse.source,
      })
      if (ctxBuild.blockingConflicts.length > 0) {
        const first = ctxBuild.blockingConflicts[0]
        throw new HostError(409, 'needs_context',
          first?.message || 'The request context contains a blocking conflict; resolve it before generating.',
          {
            conflicts: ctxBuild.blockingConflicts,
            missingFields: ctxBuild.contextResponse.missingFields,
          })
      }

      // 2) Model availability (the shared route is the only model path).
      route = getLlmRoute(ctx)
      if (!route.available) {
        await recordRun('failed', { errorCode: 'llm_unavailable' })
        throw new HostError(503, 'llm_unavailable',
          'AI generation is unavailable: no default model is configured or the model service is missing.')
      }
      if (request.signal?.aborted) throw new HostError(504, 'cancelled', 'The request was cancelled.')

      // 3) Prompt = our agent/system rules + the shared rendered context package (DATA) +
      //    our JSON output contract. Effective request carries the resolved settings.
      const effReq = effectiveRequest(req, ctxBuild.pkg)
      const renderedContext = ctxBuild.renderedContext
      const deadlineAt = startedAt + LIMITS.generateTimeoutMs
      let outcome
      try {
        outcome = await callStructured({
          route,
          requestSignal: request.signal,
          deadlineAt,
          buildCall: () => buildGenerateCall(effReq, renderedContext),
          buildRepair: failure => buildGenerateRepairCall(effReq, failure, renderedContext),
          normalize: parsed => normalizeGenerateResult(parsed, effReq),
        })
      } catch (error) {
        await recordRunForError(error)
        throw error
      }

      // 4) Deterministic validation of each normalized variant + its claims against the
      //    approved context. Findings never throw; the response stays 200 with validation.
      const annotated = outcome.value.variants.map(variant => annotateVariantWithValidation({
        variant,
        pkg: ctxBuild.pkg,
        allowedUrls: ctxBuild.allowedUrls,
      }))
      const validation = aggregateValidation(annotated)
      const variants = annotated.map(publicVariant)

      const completedAt = Date.now()
      const latencyMs = completedAt - startedAt
      const warnings = [...outcome.value.warnings]
      if (outcome.repaired) {
        warnings.unshift('The first model reply was not valid structured output; one repair retry succeeded.')
      }
      if (outcome.finishKinds.includes('max-tokens')) {
        warnings.push('The model reached its output-token limit; review the drafts for completeness.')
      }
      for (const warning of ctxBuild.contextWarnings) warnings.push(warning)
      if (validation.blockers > 0) {
        warnings.push(`Validation found ${validation.blockers} blocker(s) and ${validation.warnings} warning(s); review each variant's findings before approving.`)
      }
      const clarificationQuestions = mergeClarifications(ctxBuild.clarifications, outcome.value.clarificationQuestions)

      await recordRun('completed', {
        attempts: outcome.attempts,
        finishKinds: outcome.finishKinds,
        usage: outcome.usage,
        validationSummary: validation,
      })
      return jsonResponse({
        ok: true,
        runId,
        status: 'completed',
        provider: route.provider,
        model: route.model,
        latencyMs,
        usage: outcome.usage,
        format: req.projectType,
        variants,
        warnings: [...new Set(warnings)],
        clarificationQuestions,
        // Round-2 additive blocks; round-1 fields above remain unchanged.
        context: ctxBuild.contextResponse,
        validation,
        run: {
          id: runId,
          requestId: req.requestId,
          projectId: req.projectId,
          agentId: req.agentId,
          createdAt: startedAt,
          completedAt,
          contextSource: ctxBuild.contextResponse.source,
          ...(canonicalMode ? {
            stateRevision: ctxBuild.contextResponse.stateRevision ?? null,
            brandId: ctxBuild.brandId || '',
            authorId: ctxBuild.contextResponse.authorId || '',
            audienceId: ctxBuild.contextResponse.audienceId || '',
          } : {}),
        },
      })
    } catch (error) {
      if (req !== null && !recorded) {
        await recordRunForError(error)
      }
      if (!(error instanceof HostError)) {
        logWarn(ctx, `generate ${runId} failed: ${sanitizeErrorMessage(error?.message ?? '', 220)}`)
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
