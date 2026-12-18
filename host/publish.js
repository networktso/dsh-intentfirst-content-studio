/**
 * Round-6 publishing: POST /api/social-writer.publish and GET /api/social-writer.publish.jobs.
 *
 * Only an approved, active, immutable canonical SOCIAL revision is sent. Webhook URLs come
 * from the latest v2 state account, must pass URL/DNS safety and have a verified record whose
 * URL hash matches the current URL. Jobs are persisted (bounded) before dispatch; replaying
 * the same project-scoped idempotency key returns the existing job without a second
 * dispatch. Webhook 2xx is recorded as `accepted` — never `published`; unknown timeouts are
 * never auto-retried. Job records never contain the URL, content, text, prompt or tokens.
 * No state/canonical/document writes happen here (documents stay approved, legacy Used is
 * untouched).
 */

import { randomBytes } from 'node:crypto'

import { stableStringify } from '../shared/schema.mjs'
import { LIMITS, PLATFORM_LABELS } from './config.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { postWebhook, resolveWebhookTarget, sha256Hex } from './outbound.js'
import {
  createPublishJob, finalizePublishJob, findPublishJob, getVerificationRecord, listPublishJobs, publicJob,
} from './publish-store.js'
import { isPlainObject, newRequestId, sanitizeErrorMessage } from './util.js'
import { validatePublishJobsQuery, validatePublishRequest } from './validate.js'

/** sha256 of the canonical revision's content object (stable key order); 64 lowercase hex. */
export function publishContentHash(revision) {
  return sha256Hex(stableStringify(revision?.content ?? {}))
}

function nowMs(outbound) {
  return typeof outbound?.now === 'function' ? outbound.now() : Date.now()
}

/**
 * @param {{ctx: object, store: import('./store.js').HostStore, outbound?: {fetchImpl?: Function, dnsLookup?: Function, now?: Function}}} deps
 */
export function createPublishHandler({ ctx, store, outbound = {} }) {
  return async function handlePublish(request) {
    try {
      const body = await readJsonBody(request, LIMITS.publishBodyBytes)
      const req = validatePublishRequest(body)
      if (req.requestId === '') req.requestId = newRequestId()

      // Idempotency first (project-scoped): an existing job is returned regardless of its
      // status, without any preflight or re-dispatch. This also covers a job left dispatching.
      const existing = await findPublishJob(store.dir, req.projectId, req.idempotencyKey)
      if (existing) return jsonResponse({ ok: true, duplicate: true, job: publicJob(existing) })

      // Latest v2 state + raw canonical sidecar in one store snapshot; never rebuild here.
      const snapshot = await store.getPublishSnapshot()
      const state = snapshot?.state
      if (!isPlainObject(state) || !Array.isArray(state.projects)) {
        throw new HostError(409, 'canonical_required', 'Publishing requires the canonical context. Save the project state so the canonical mirror can be built, then try again.')
      }
      const canonical = snapshot.canonical?.parsed
      if (!isPlainObject(canonical) || canonical.valid !== true || !Array.isArray(canonical.projects)) {
        throw new HostError(409, 'canonical_required', 'Publishing requires a valid canonical mirror for the current state. Save the state again and retry.')
      }
      if (canonical.stateRevision !== snapshot.revision) {
        throw new HostError(409, 'stale_canonical', 'The canonical mirror is stale relative to the latest saved state. Save/sync the state again before publishing.')
      }

      // Project, document and immutable active revision (canonical only).
      const stateProject = state.projects.find(item => isPlainObject(item) && item.id === req.projectId)
      const canonicalProject = canonical.projects.find(item => isPlainObject(item) && item.id === req.projectId)
      if (!stateProject || !canonicalProject) {
        throw new HostError(409, 'project_not_found', 'That project was not found in the current state and canonical context.')
      }
      const documents = Array.isArray(canonical.documents) ? canonical.documents : []
      const document = documents.find(item => isPlainObject(item) && item.id === req.documentId && item.projectId === req.projectId)
      if (!document) {
        throw new HostError(409, 'document_not_found', 'That document was not found in this project. Reload the Library and try again.')
      }
      if (document.type !== 'social') {
        throw new HostError(409, 'not_social_document', 'Only approved social documents can be published. Website and blog content stay export-only.')
      }
      if (document.activeRevisionId !== req.revisionId) {
        throw new HostError(409, 'revision_not_active', 'The requested revision is not the active revision of this document. Reload the document before publishing.')
      }
      const revisionIds = Array.isArray(document.revisionIds) ? document.revisionIds : []
      const revisions = Array.isArray(canonical.revisions) ? canonical.revisions : []
      const revision = revisions.find(item => isPlainObject(item) && item.id === req.revisionId && item.documentId === document.id)
      if (!revision || !revisionIds.includes(req.revisionId)) {
        throw new HostError(409, 'revision_not_found', 'That revision was not found for this document. Reload the document and try again.')
      }
      const contentPlatform = isPlainObject(revision.content) && typeof revision.content.platform === 'string' ? revision.content.platform : ''
      const documentPlatform = typeof document.platform === 'string' ? document.platform : ''
      if ((contentPlatform && documentPlatform && contentPlatform !== documentPlatform) || req.platform !== (contentPlatform || documentPlatform)) {
        throw new HostError(409, 'platform_mismatch', 'The requested platform does not match the document content platform. Publish the document to its own platform.')
      }
      if (document.editorialStatus !== 'approved' || (document.status !== undefined && document.status !== 'approved')) {
        throw new HostError(409, 'not_approved', 'Only approved social documents can be published. Approve the document in the Library first.')
      }
      const contentHash = publishContentHash(revision)
      if (req.expectedContentHash !== '' && req.expectedContentHash !== contentHash) {
        throw new HostError(409, 'revision_changed', 'The document content changed since it was loaded. Reload or re-approve the latest revision before publishing.')
      }

      // Account + URL preflight, then the verification record for the current URL hash.
      const accounts = isPlainObject(stateProject.accounts) ? stateProject.accounts : {}
      const account = accounts[req.platform]
      const webhookUrl = isPlainObject(account) && typeof account.webhookUrl === 'string' ? account.webhookUrl.trim() : ''
      if (!isPlainObject(account) || webhookUrl === '') {
        throw new HostError(409, 'account_not_configured', `No webhook URL is configured for ${req.platform} in this project. Configure the account and verify it before publishing.`)
      }
      // Re-run the URL/DNS policy preflight before any job is created (unsafe URL → 400, no job).
      const target = await resolveWebhookTarget(webhookUrl, { dnsLookup: outbound.dnsLookup })
      const urlHash = sha256Hex(target.url)
      const verification = await getVerificationRecord(store.dir, req.projectId, req.platform)
      if (!isPlainObject(verification) || verification.status !== 'verified' || verification.urlHash !== urlHash) {
        throw new HostError(409, 'account_not_verified', 'This account webhook is not verified for the current URL. Run Verify in Accounts before publishing.')
      }

      // Persist the dispatching job BEFORE dispatch; re-check idempotency atomically.
      const startedAtMs = nowMs(outbound)
      const createdAt = new Date(startedAtMs).toISOString()
      const jobId = `job-${startedAtMs.toString(36)}-${randomBytes(4).toString('hex')}`
      const baseJob = {
        id: jobId,
        projectId: req.projectId,
        platform: req.platform,
        documentId: req.documentId,
        revisionId: req.revisionId,
        contentHash,
        idempotencyKey: req.idempotencyKey,
        status: 'dispatching',
        attempts: [],
        createdAt,
      }
      let created
      try {
        created = await createPublishJob(store.dir, baseJob)
      } catch {
        throw new HostError(503, 'storage_unavailable', 'The publish job could not be saved; nothing was sent. Try again.')
      }
      if (created.existing) return jsonResponse({ ok: true, duplicate: true, job: publicJob(created.existing) })

      // Payload built ONLY from the canonical revision. Never client text/context.
      const content = isPlainObject(revision.content) ? revision.content : {}
      const projectName = typeof stateProject.name === 'string' && stateProject.name
        ? stateProject.name
        : (typeof canonicalProject.name === 'string' ? canonicalProject.name : '')
      const payload = {
        event: 'publish',
        source: 'dsh-social-writer',
        jobId,
        idempotencyKey: req.idempotencyKey,
        project: { id: stateProject.id, name: projectName },
        platform: req.platform,
        platformLabel: PLATFORM_LABELS[req.platform] || req.platform,
        documentId: document.id,
        revisionId: revision.id,
        contentHash,
        title: typeof revision.title === 'string' && revision.title !== '' ? revision.title : (typeof document.title === 'string' ? document.title : ''),
        text: typeof content.text === 'string' ? content.text : '',
        ...(Array.isArray(content.parts) && content.parts.length
          ? { parts: content.parts.map(part => ({ id: typeof part.id === 'string' ? part.id : '', text: typeof part.text === 'string' ? part.text : '' })) }
          : {}),
        ...(Array.isArray(content.hashtags) && content.hashtags.length
          ? { hashtags: content.hashtags.filter(tag => typeof tag === 'string') }
          : {}),
        at: createdAt,
      }

      const outcome = await postWebhook(target.url, {
        payload,
        idempotencyKey: req.idempotencyKey,
        timeoutMs: Number.isFinite(outbound.timeoutMs) ? outbound.timeoutMs : LIMITS.webhookTimeoutMs,
        fetchImpl: outbound.fetchImpl,
        dnsLookup: outbound.dnsLookup,
        now: typeof outbound.now === 'function' ? outbound.now : Date.now,
      })
      const completedAt = new Date(nowMs(outbound)).toISOString()
      let patch
      if (outcome.kind === 'accepted') {
        const receipt = { ...outcome.receipt }
        // Destinations commonly echo request metadata (e.g. httpbin returns a "Host" header and
        // the URL). Never retain the webhook hostname or our URL in a receipt either.
        if (typeof receipt.bodyExcerpt === 'string' && target.hostname) {
          const escapedHost = target.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          receipt.bodyExcerpt = receipt.bodyExcerpt.replace(new RegExp(escapedHost, 'gi'), '[host redacted]')
          if (receipt.bodyExcerpt.length > LIMITS.receiptExcerptMax) {
            receipt.bodyExcerpt = `${receipt.bodyExcerpt.slice(0, LIMITS.receiptExcerptMax - 1)}…`
          }
        }
        // Receipts may include a short sanitized destination excerpt. If the destination echoed
        // the canonical content/title in that excerpt, omit the excerpt entirely: job records
        // must never contain document text (the contentHash is the only content-derived field).
        const pieces = [
          revision.title, document.title, content.text,
          ...(Array.isArray(content.parts) ? content.parts.map(part => part?.text) : []),
        ].filter(piece => typeof piece === 'string' && piece.trim().length >= 12)
        if (typeof receipt.bodyExcerpt === 'string' && pieces.some(piece => receipt.bodyExcerpt.includes(piece.slice(0, Math.min(32, piece.length)).trim()))) {
          delete receipt.bodyExcerpt
        }
        patch = {
          status: 'accepted', attempts: [outcome.attempt], receipt,
          httpStatus: outcome.httpStatus, completedAt,
        }
      } else if (outcome.kind === 'unknown') {
        patch = { status: 'unknown', attempts: [outcome.attempt], message: outcome.message, completedAt }
      } else {
        patch = {
          status: 'failed', attempts: [outcome.attempt], message: outcome.message,
          ...(Number.isInteger(outcome.httpStatus) ? { httpStatus: outcome.httpStatus } : {}), completedAt,
        }
      }
      let finalJob
      try {
        finalJob = await finalizePublishJob(store.dir, jobId, patch)
      } catch {
        // The request may already have been delivered; never report a dispatch failure or
        // invite a new-key retry. Return the in-memory outcome and keep the same job id;
        // replaying this key returns the persisted (dispatching) job until storage recovers.
        finalJob = publicJob({ ...baseJob, ...patch })
      }
      return jsonResponse({ ok: true, duplicate: false, job: publicJob(finalJob || { ...baseJob, ...patch }) })
    } catch (error) {
      if (ctx && !(error instanceof HostError)) {
        try { ctx.logger?.warn?.(`publish failed: ${sanitizeErrorMessage(error?.message ?? '', 180)}`) } catch { /* ignore */ }
      }
      return errorResponse(error)
    }
  }
}

/** GET /api/social-writer.publish.jobs — recent sanitized jobs (max 20), optional filters. */
export function createPublishJobsHandler({ store }) {
  return async function handlePublishJobs(request) {
    try {
      if (request.method !== 'GET') throw new HostError(405, 'method_not_allowed', 'Use GET for this route.')
      const query = validatePublishJobsQuery(request.url)
      const jobs = await listPublishJobs(store.dir, { projectId: query.projectId, documentId: query.documentId })
      return jsonResponse({ ok: true, jobs, count: jobs.length })
    } catch (error) {
      return errorResponse(error)
    }
  }
}
