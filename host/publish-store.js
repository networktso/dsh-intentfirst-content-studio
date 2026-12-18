/**
 * Round-6 durable records for account verification and publish jobs.
 *
 * Files under the Host storage dir:
 *   account-verifications.json  { version:1, updatedAt, records:{ "<projectId>::<platform>": {...} } }
 *   publish-jobs.json           { version:1, updatedAt, jobs:[ ... newest last, max 200 ] }
 *
 * Both are written atomically (temp + rename) under a small per-directory async lock, bounded
 * to 200 entries. Verification records store only a URL hash (never the URL). Job records
 * store metadata/receipts only — never the webhook URL, request payload, title or text.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

import { LIMITS } from './config.js'
import { sanitizeOutboundText } from './outbound.js'
import { isPlainObject } from './util.js'

export const VERIFICATIONS_FILE = 'account-verifications.json'
export const PUBLISH_JOBS_FILE = 'publish-jobs.json'

const locks = new Map()

/** Serialize file mutations for one Host dir (different dirs are independent). */
function withLock(dir, task) {
  const key = path.resolve(dir)
  const previous = locks.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(task)
  const tracked = run.catch(() => {})
  locks.set(key, tracked)
  return run.finally(() => {
    if (locks.get(key) === tracked) locks.delete(key)
  })
}

async function atomicWriteJson(dir, name, value) {
  await mkdir(dir, { recursive: true })
  const target = path.join(dir, name)
  const temp = path.join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  try {
    await rename(temp, target)
  } catch (error) {
    try { await unlink(temp) } catch { /* ignore */ }
    throw error
  }
}

async function readJsonFile(dir, name) {
  try {
    const raw = await readFile(path.join(dir, name), 'utf8')
    const parsed = JSON.parse(raw)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

// ── Account verification records ───────────────────────────────────────────

export function verificationKey(projectId, platform) {
  return `${projectId}::${platform}`
}

/** Read all verification records under the lock; returns a fresh object. */
export async function readVerifications(dir) {
  return withLock(dir, async () => {
    const file = await readJsonFile(dir, VERIFICATIONS_FILE)
    const records = isPlainObject(file?.records) ? file.records : {}
    return { ...records }
  })
}

/** Read one record (or null). Keyed by projectId + platform. */
export async function getVerificationRecord(dir, projectId, platform) {
  const records = await readVerifications(dir)
  const record = records[verificationKey(projectId, platform)]
  return isPlainObject(record) ? { ...record } : null
}

/**
 * Insert/overwrite one verification record (same projectId+platform overwrites) and trim to
 * the newest 200 by checkedAt. The record must already contain only safe fields (no URL).
 */
export async function saveVerificationRecord(dir, record) {
  return withLock(dir, async () => {
    const file = await readJsonFile(dir, VERIFICATIONS_FILE)
    /** @type {Record<string, object>} */
    const records = isPlainObject(file?.records) ? { ...file.records } : {}
    records[verificationKey(record.projectId, record.platform)] = record
    const entries = Object.entries(records)
      .filter(([, value]) => isPlainObject(value))
      .sort(([, a], [, b]) => String(a.checkedAt ?? '').localeCompare(String(b.checkedAt ?? '')))
    const kept = entries.slice(-LIMITS.verificationRecordsMax)
    /** @type {Record<string, object>} */
    const next = {}
    for (const [key, value] of kept) next[key] = value
    await atomicWriteJson(dir, VERIFICATIONS_FILE, { version: 1, updatedAt: Date.now(), records: next })
    return { ...record }
  })
}

/** Public (response) subset of a verification record — never includes urlHash or the URL. */
export function publicVerification(record, handle = '') {
  const out = {
    status: record.status,
    ...(Number.isInteger(record.httpStatus) ? { httpStatus: record.httpStatus } : {}),
    checkedAt: record.checkedAt,
    message: sanitizeOutboundText(record.message ?? '', 400),
    platform: record.platform,
  }
  if (typeof handle === 'string' && handle.trim() !== '') out.handle = sanitizeOutboundText(handle, 160)
  return out
}

// ── Publish jobs ───────────────────────────────────────────────────────────

function cleanAttempt(attempt) {
  if (!isPlainObject(attempt)) return null
  const out = {
    at: typeof attempt.at === 'string' ? attempt.at : '',
    outcome: sanitizeOutboundText(attempt.outcome ?? '', 60),
  }
  if (Number.isInteger(attempt.httpStatus)) out.httpStatus = attempt.httpStatus
  if (typeof attempt.message === 'string' && attempt.message.trim() !== '') out.message = sanitizeOutboundText(attempt.message, 400)
  return out
}

function cleanReceipt(receipt) {
  if (!isPlainObject(receipt)) return undefined
  const out = {
    httpStatus: Number.isInteger(receipt.httpStatus) ? receipt.httpStatus : 0,
    receivedAt: typeof receipt.receivedAt === 'string' ? receipt.receivedAt : '',
  }
  if (typeof receipt.bodyExcerpt === 'string' && receipt.bodyExcerpt !== '') out.bodyExcerpt = sanitizeOutboundText(receipt.bodyExcerpt, LIMITS.receiptExcerptMax)
  if (typeof receipt.externalId === 'string' && receipt.externalId !== '') out.externalId = sanitizeOutboundText(receipt.externalId, 160)
  return out
}

/**
 * Strict public projection of a job. Only the contract fields are emitted; content, prompt,
 * URLs and unknown stored properties are never copied. All variable strings are re-sanitized.
 */
export function publicJob(job) {
  if (!isPlainObject(job)) return null
  const out = {
    id: String(job.id ?? ''),
    projectId: String(job.projectId ?? ''),
    platform: String(job.platform ?? ''),
    documentId: String(job.documentId ?? ''),
    revisionId: String(job.revisionId ?? ''),
    contentHash: String(job.contentHash ?? ''),
    idempotencyKey: String(job.idempotencyKey ?? ''),
    status: ['dispatching', 'accepted', 'failed', 'unknown'].includes(job.status) ? job.status : 'failed',
    attempts: Array.isArray(job.attempts) ? job.attempts.map(cleanAttempt).filter(Boolean) : [],
    createdAt: typeof job.createdAt === 'string' ? job.createdAt : '',
  }
  if (Number.isInteger(job.httpStatus)) out.httpStatus = job.httpStatus
  if (typeof job.message === 'string' && job.message.trim() !== '') out.message = sanitizeOutboundText(job.message, 400)
  if (typeof job.completedAt === 'string') out.completedAt = job.completedAt
  if (isPlainObject(job.receipt)) out.receipt = cleanReceipt(job.receipt)
  return out
}

async function readJobsUnlocked(dir) {
  const file = await readJsonFile(dir, PUBLISH_JOBS_FILE)
  const jobs = Array.isArray(file?.jobs) ? file.jobs.filter(isPlainObject) : []
  return jobs.slice(-LIMITS.publishJobsMax)
}

/** Find the current job for a project-scoped idempotency key (or null). */
export async function findPublishJob(dir, projectId, idempotencyKey) {
  return withLock(dir, async () => {
    const jobs = await readJobsUnlocked(dir)
    const job = jobs.find(item => item.projectId === projectId && item.idempotencyKey === idempotencyKey)
    return job ? { ...job } : null
  })
}

/**
 * Atomically create a job unless one already exists for projectId+idempotencyKey.
 * Returns {job} for the newly persisted job or {existing} for a replay. The new job is
 * written with its initial `dispatching` status BEFORE any dispatch happens.
 */
export async function createPublishJob(dir, job) {
  return withLock(dir, async () => {
    const jobs = await readJobsUnlocked(dir)
    const existing = jobs.find(item => item.projectId === job.projectId && item.idempotencyKey === job.idempotencyKey)
    if (existing) return { existing: { ...existing } }
    const next = [...jobs, job].slice(-LIMITS.publishJobsMax)
    await atomicWriteJson(dir, PUBLISH_JOBS_FILE, { version: 1, updatedAt: Date.now(), jobs: next })
    return { job: { ...job } }
  })
}

/** Merge a final outcome into an existing job atomically (same job id; no reordering). */
export async function finalizePublishJob(dir, jobId, patch) {
  return withLock(dir, async () => {
    const jobs = await readJobsUnlocked(dir)
    const index = jobs.findIndex(item => item.id === jobId)
    if (index < 0) return null
    const nextJob = publicJob({ ...jobs[index], ...patch })
    jobs[index] = nextJob
    await atomicWriteJson(dir, PUBLISH_JOBS_FILE, { version: 1, updatedAt: Date.now(), jobs: jobs.slice(-LIMITS.publishJobsMax) })
    return nextJob
  })
}

/** Recent sanitized jobs, newest first, optionally filtered and capped at 20 by default. */
export async function listPublishJobs(dir, { projectId = '', documentId = '', limit = LIMITS.publishJobsGetMax } = {}) {
  return withLock(dir, async () => {
    const jobs = await readJobsUnlocked(dir)
    return jobs
      .filter(job => (!projectId || job.projectId === projectId) && (!documentId || job.documentId === documentId))
      .slice(-Math.max(1, Math.min(LIMITS.publishJobsGetMax, limit)))
      .reverse()
      .map(publicJob)
      .filter(Boolean)
  })
}
