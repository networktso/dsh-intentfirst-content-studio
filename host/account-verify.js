/**
 * POST /api/social-writer.account.verify — Round-6 safe webhook verification.
 *
 * Reads the latest v2 state project.accounts[platform].webhookUrl, applies the shared
 * outbound URL/DNS policy, POSTs a small test event with no redirects/retries, persists a
 * hashed verification record (never the URL), and reports an honest status + warning.
 * It never writes state/canonical.
 */

import { randomBytes } from 'node:crypto'

import { LIMITS, PLATFORM_LABELS } from './config.js'
import { HostError } from './errors.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { postWebhook, resolveWebhookTarget, sha256Hex } from './outbound.js'
import { publicVerification, saveVerificationRecord } from './publish-store.js'
import { isPlainObject, newRequestId, sanitizeErrorMessage } from './util.js'
import { validateAccountVerifyRequest } from './validate.js'

const VERIFIED_WARNING = 'A verified webhook accepted a test event; it does not confirm platform authorization, posting or publication.'
const VERIFIED_MESSAGE = 'Webhook accepted a test event; this does not prove platform authorization or publication'

function nowMs(outbound) {
  return typeof outbound?.now === 'function' ? outbound.now() : Date.now()
}

/**
 * @param {{ctx: object, store: import('./store.js').HostStore, outbound?: {fetchImpl?: Function, dnsLookup?: Function, now?: Function}}} deps
 */
export function createAccountVerifyHandler({ ctx, store, outbound = {} }) {
  return async function handleAccountVerify(request) {
    try {
      const body = await readJsonBody(request, LIMITS.verifyBodyBytes)
      const req = validateAccountVerifyRequest(body)
      if (req.requestId === '') req.requestId = newRequestId()

      // Latest v2 state only: verification never touches state or the canonical mirror.
      const current = await store.getState()
      const projects = current?.state && Array.isArray(current.state.projects) ? current.state.projects : []
      const project = projects.find(item => isPlainObject(item) && item.id === req.projectId)
      if (!project) {
        throw new HostError(409, 'account_not_configured', 'That project has no configured account for this platform. Add the webhook URL in Accounts and verify again.')
      }
      const accounts = isPlainObject(project.accounts) ? project.accounts : {}
      const account = accounts[req.platform]
      const webhookUrl = isPlainObject(account) && typeof account.webhookUrl === 'string' ? account.webhookUrl.trim() : ''
      if (!isPlainObject(account) || webhookUrl === '') {
        throw new HostError(409, 'account_not_configured', `No webhook URL is configured for ${req.platform} in this project. Add one in Accounts and verify again.`)
      }
      const handle = typeof account.handle === 'string' ? account.handle.trim() : ''

      // URL policy preflight (including DNS). Throws 400 unsafe_webhook_url, no outbound call.
      const target = await resolveWebhookTarget(webhookUrl, { dnsLookup: outbound.dnsLookup })
      const urlHash = sha256Hex(target.url)
      const verifiedAtMs = nowMs(outbound)
      const checkedAt = new Date(verifiedAtMs).toISOString()
      const verificationId = `ver-${verifiedAtMs.toString(36)}-${randomBytes(4).toString('hex')}`
      const projectName = typeof project.name === 'string' ? project.name : ''
      const payload = {
        event: 'test',
        source: 'dsh-social-writer',
        project: { id: project.id, name: projectName },
        platform: req.platform,
        platformLabel: PLATFORM_LABELS[req.platform] || req.platform,
        at: checkedAt,
        verificationId,
      }
      const outcome = await postWebhook(target.url, {
        payload,
        timeoutMs: Number.isFinite(outbound.timeoutMs) ? outbound.timeoutMs : LIMITS.webhookTimeoutMs,
        fetchImpl: outbound.fetchImpl,
        dnsLookup: outbound.dnsLookup,
        now: typeof outbound.now === 'function' ? outbound.now : Date.now,
      })

      let status
      let httpStatus
      let message
      let warning
      if (outcome.kind === 'accepted') {
        status = 'verified'
        httpStatus = outcome.httpStatus
        message = VERIFIED_MESSAGE
        warning = VERIFIED_WARNING
      } else if (outcome.kind === 'unknown') {
        status = 'unknown'
        message = 'Outcome unknown — the destination may have received the test event; check it before retrying verification.'
        warning = 'The test outcome is unknown; check the destination before retrying. Publishing stays gated until verification is confirmed.'
      } else {
        status = 'error'
        httpStatus = outcome.httpStatus
        message = outcome.attemptOutcome === 'redirect_blocked' ? 'redirect_blocked' : outcome.message
        warning = 'Webhook verification did not succeed; publishing stays gated until a test event is accepted.'
      }
      const record = {
        projectId: req.projectId,
        platform: req.platform,
        urlHash,
        status,
        ...(Number.isInteger(httpStatus) ? { httpStatus } : {}),
        checkedAt,
        message,
      }
      try {
        await saveVerificationRecord(store.dir, record)
      } catch {
        throw new HostError(503, 'storage_unavailable', 'The verification result could not be saved; nothing was changed. Try again.')
      }
      return jsonResponse({
        ok: true,
        verification: publicVerification(record, handle),
        warning,
      })
    } catch (error) {
      if (ctx && !(error instanceof HostError)) {
        // Never log the URL/query/body: only the generic sanitized error text.
        try { ctx.logger?.warn?.(`account verify failed: ${sanitizeErrorMessage(error?.message ?? '', 180)}`) } catch { /* ignore */ }
      }
      return errorResponse(error)
    }
  }
}
