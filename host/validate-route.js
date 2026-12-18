/** POST /api/social-writer.validate: deterministic approval gate (no model call, no persistence). */

import { LIMITS } from './config.js'
import { buildGenerateContextPackage } from './context-package.js'
import {
  applyRequestFallback, buildCanonicalContext, canonicalProjectTypeConflict,
  canonicalUnknownProjectConflict, findCanonicalProject,
} from './canonical-context.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { logWarn } from './log.js'
import { sanitizeErrorMessage } from './util.js'
import {
  validateRequestEnvelope, validateValidateRequest, validateValidateRequestCanonical,
} from './validate.js'
import { VALIDATOR_VERSION, validateContentAndClaims } from './validation.js'

/**
 * Create the validate route handler.
 * Validation outcomes (valid or invalid content) are always HTTP 200; only malformed
 * requests (400/413), unbuildable contexts (409) or unexpected failures (500) are errors.
 * @param {{ctx: object, store?: import('./store.js').HostStore}} deps
 * @returns {(request: Request) => Promise<Response>}
 */
export function createValidateHandler({ ctx, store }) {
  return async function handleValidate(request) {
    try {
      const body = await readJsonBody(request, LIMITS.validateBodyBytes)
      const envelope = validateRequestEnvelope(body)
      const canonicalInfo = store ? await store.ensureCanonical() : {
        available: false,
        warning: 'The canonical mirror is unavailable; request context will be used.',
      }
      let req
      let ctxBuild
      let canonicalMode = false
      if (canonicalInfo?.available === true && canonicalInfo.store) {
        // Shape validation first: malformed content/brief/claims are always 400, even when the
        // canonical store exists but the projectId is unknown.
        req = validateValidateRequestCanonical(body, envelope)
        const project = findCanonicalProject(canonicalInfo.store, envelope.projectId)
        if (!project) {
          const conflict = canonicalUnknownProjectConflict(envelope.projectId)
          throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
        }
        if (project.type && project.type !== envelope.projectType) {
          const conflict = canonicalProjectTypeConflict(project, envelope.projectType)
          throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
        }
        canonicalMode = true
        const built = buildCanonicalContext({ req, canonical: canonicalInfo.store, status: canonicalInfo })
        req = built.req
        ctxBuild = built
      } else {
        req = validateValidateRequest(body)
        ctxBuild = applyRequestFallback(buildGenerateContextPackage(req), canonicalInfo)
      }
      if (ctxBuild.blockingConflicts.length > 0) {
        const first = ctxBuild.blockingConflicts[0]
        throw new HostError(409, 'needs_context',
          first?.message || 'The request context contains a blocking conflict; resolve it before validating.',
          {
            conflicts: ctxBuild.blockingConflicts,
            missingFields: ctxBuild.contextResponse.missingFields,
          })
      }
      const result = validateContentAndClaims({
        content: req.content,
        claims: req.claims,
        pkg: ctxBuild.pkg,
        allowedUrls: ctxBuild.allowedUrls,
      })
      return jsonResponse({
        ok: true,
        valid: result.valid,
        blockers: result.blockers,
        warnings: result.warnings,
        findings: result.findings,
        claims: result.claims,
        checkedAt: new Date().toISOString(),
        validatorVersion: VALIDATOR_VERSION,
        // Additive Round 3: which context source backed this validation (canonical vs request).
        context: {
          manifestId: ctxBuild.pkg.manifestId,
          source: ctxBuild.contextResponse.source,
          ...(canonicalMode ? {
            stateRevision: ctxBuild.contextResponse.stateRevision,
            authorId: ctxBuild.contextResponse.authorId || '',
            audienceId: ctxBuild.contextResponse.audienceId || '',
            brandId: ctxBuild.contextResponse.brandId || '',
          } : {}),
          selectedCount: ctxBuild.contextResponse.selectedCount,
          warnings: ctxBuild.contextWarnings,
        },
      })
    } catch (error) {
      if (!(error instanceof HostError)) {
        logWarn(ctx, `validate failed: ${sanitizeErrorMessage(error?.message ?? '', 220)}`)
      }
      return errorResponse(error)
    }
  }
}
