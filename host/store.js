/** Durable Host state backup (atomic JSON + one backup), optimistic revisions, and run metadata. */

import { appendFile, access, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import {
  CANONICAL_BACKUP_FILE, CANONICAL_FILE, buildCanonicalSidecar, canonicalStatusFromSidecar,
} from './canonical.js'
import { LIMITS } from './config.js'
import { HostError } from './errors.js'
import { redactWebhookUrls } from './outbound.js'
import { isPlainObject } from './util.js'

/**
 * Resolve the DSH-owned storage directory. `$DSH_HOME` is set by the running DSH Host;
 * falling back to `~/.dsh` keeps standalone tests and CLI launches predictable.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute directory
 */
export function resolveStorageDir(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(path.resolve(home), 'social-writer')
}

/** 503 for any state read/write failure; the message never includes host paths. */
function storageError(message, code = 'storage_unavailable') {
  return new HostError(503, code, message)
}

/** Validate the envelope stored in state.json / state.backup.json. */
function parseEnvelope(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw storageError('The Host state file is unreadable or corrupt; nothing was changed.')
  }
  if (!isPlainObject(parsed)) throw storageError('The Host state file has an unexpected shape; nothing was changed.')
  const revision = parsed.revision
  const updatedAt = parsed.updatedAt
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    throw storageError('The Host state file has an invalid revision; nothing was changed.')
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    throw storageError('The Host state file has an invalid timestamp; nothing was changed.')
  }
  if (parsed.state !== null && !isPlainObject(parsed.state)) {
    throw storageError('The Host state file has an invalid state value; nothing was changed.')
  }
  return { revision, updatedAt, state: parsed.state }
}

/**
 * File-backed Host store.
 *
 * Files under `dir`:
 *   state.json          { revision, updatedAt, state }   (current backup)
 *   state.backup.json   { revision, updatedAt, state }   (previous revision, one deep)
 *   runs.jsonl          one sanitized run record per line
 *   runs.prev.jsonl     previous run log after rotation
 *   manifests.jsonl     one bounded context manifest per generate run (no raw bodies)
 *   manifests.prev.jsonl previous manifest log after rotation
 *   canonical.v3.json   Round 3: canonical v3 mirror derived from the v2 state (plus metadata)
 *   canonical.v3.backup.json previous canonical mirror (one deep)
 *
 * Writes are serialized in-process and go through temp-file + fsync + rename.
 */
export class HostStore {
  constructor(dir = resolveStorageDir(), options = {}) {
    this.dir = dir
    this.stateFile = path.join(dir, 'state.json')
    this.backupFile = path.join(dir, 'state.backup.json')
    this.runsFile = path.join(dir, 'runs.jsonl')
    this.runsPrevFile = path.join(dir, 'runs.prev.jsonl')
    this.manifestsFile = path.join(dir, 'manifests.jsonl')
    this.manifestsPrevFile = path.join(dir, 'manifests.prev.jsonl')
    this.canonicalFile = path.join(dir, CANONICAL_FILE)
    this.canonicalBackupFile = path.join(dir, CANONICAL_BACKUP_FILE)
    // Optional injection points (used by tests to simulate an invalid migration).
    this.canonicalMigrate = typeof options?.canonical?.migrate === 'function' ? options.canonical.migrate : undefined
    this.canonicalValidate = typeof options?.canonical?.validate === 'function' ? options.canonical.validate : undefined
    /** @type {Promise<void>} */
    this.queue = Promise.resolve()
    this.ready = null
  }

  /** Create the directory once; a failure becomes storage_unavailable. */
  async ensureDir() {
    if (this.ready === null) {
      this.ready = mkdir(this.dir, { recursive: true }).then(() => undefined)
    }
    try {
      await this.ready
    } catch {
      this.ready = null
      throw storageError('The Host could not prepare its storage directory.')
    }
  }

  /** Serialize operations on this store. */
  enqueue(task) {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Read and validate the current envelope; ENOENT means an empty, revision-0 store. */
  async readEnvelope() {
    let raw
    try {
      raw = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, revision: 0, updatedAt: 0, state: null, raw: null }
      throw storageError('The Host could not read its state backup.')
    }
    try {
      const parsed = parseEnvelope(raw)
      return { exists: true, ...parsed, raw }
    } catch (error) {
      if (error instanceof HostError) throw error
      throw storageError('The Host state file could not be validated.')
    }
  }

  /** Write one file atomically inside the store directory. */
  async writeAtomic(file, text) {
    const tmp = path.join(this.dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    let handle
    try {
      handle = await open(tmp, 'w')
      await handle.writeFile(text, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(tmp, file)
    } catch {
      if (handle) {
        try { await handle.close() } catch { /* ignore */ }
      }
      try { await unlink(tmp) } catch { /* ignore */ }
      throw storageError('The Host could not write its state backup; the previous state was left unchanged.')
    }
  }

  /**
   * GET state: current backup, revision 0 and null state when nothing has been saved.
   * @returns {Promise<{state: object|null, revision: number, updatedAt: number}>}
   */
  async getState() {
    return this.enqueue(async () => {
      await this.ensureDir()
      const envelope = await this.readEnvelope()
      return { state: envelope.state, revision: envelope.revision, updatedAt: envelope.updatedAt }
    })
  }

  /**
   * Round-6 publish snapshot: latest v2 state + the canonical sidecar exactly as stored,
   * WITHOUT rebuilding it. Publish must reject missing/stale canonical mirrors rather than
   * silently rebuilding them, so this is a read-only raw snapshot under the state queue.
   * @returns {Promise<{state: object|null, revision: number, updatedAt: number, canonical: {exists: boolean, raw: string|null, parsed: object|null}}>}
   */
  async getPublishSnapshot() {
    return this.enqueue(async () => {
      await this.ensureDir()
      const envelope = await this.readEnvelope()
      const canonical = await this.readCanonicalFile()
      return {
        state: envelope.state,
        revision: envelope.revision,
        updatedAt: envelope.updatedAt,
        canonical,
      }
    })
  }

  /** Read canonical.v3.json from disk; tolerates absence/corruption (caller rebuilds). */
  async readCanonicalFile() {
    let raw
    try {
      raw = await readFile(this.canonicalFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, raw: null, parsed: null }
      return { exists: false, raw: null, parsed: null }
    }
    let parsed = null
    try {
      const value = JSON.parse(raw)
      if (isPlainObject(value)) parsed = value
    } catch { /* corrupt sidecar is treated as missing and rebuilt */ }
    return { exists: true, raw, parsed }
  }

  /**
   * Ensure the canonical sidecar matches the current v2 state revision, rebuilding from
   * the stored v2 state when missing/stale/corrupt. Must be called inside the store queue.
   * Never throws: a failed migration leaves an existing sidecar untouched and reports
   * `{available:false, warning}`. Returns the public status plus the internal `store` when
   * available (callers must strip `store` from HTTP responses).
   */
  async _ensureCanonicalUnlocked() {
    await this.ensureDir()
    let envelope
    try {
      envelope = await this.readEnvelope()
    } catch {
      return { available: false, warning: 'The Host state backup is unreadable; the canonical mirror is unavailable and request context will be used.', reason: 'state_unreadable' }
    }
    if (!envelope.exists || envelope.state === null) {
      return { available: false, warning: 'No v2 state has been saved yet; the canonical mirror is unavailable and request context will be used.', reason: 'state_absent' }
    }
    const existing = await this.readCanonicalFile()
    const existingStatus = existing.parsed ? canonicalStatusFromSidecar(existing.parsed) : null
    if (existingStatus && existingStatus.stateRevision === envelope.revision) {
      // Round 6: the shared migration preserves project.accounts verbatim. Webhook URLs are
      // Host-side secrets and must never be persisted into the canonical sidecar (or its
      // backup); scrub an older sidecar lazily when it is read.
      const scrubbed = redactWebhookUrls(existing.parsed)
      const scrubbedRaw = JSON.stringify(scrubbed, null, 2)
      if (typeof existing.raw === 'string' && existing.raw !== scrubbedRaw) {
        try { await this.writeAtomic(this.canonicalFile, scrubbedRaw) } catch { /* keep serving the scrubbed in-memory copy */ }
      }
      return { ...canonicalStatusFromSidecar(scrubbed), store: scrubbed }
    }
    // Missing, stale, corrupt or invalid sidecar: rebuild from the current v2 revision.
    // Migration receives a redacted copy: account handles survive, webhook URLs do not.
    const build = await buildCanonicalSidecar(redactWebhookUrls(envelope.state), {
      revision: envelope.revision,
      now: Date.now(),
      ...(this.canonicalMigrate ? { migrate: this.canonicalMigrate } : {}),
      ...(this.canonicalValidate ? { validate: this.canonicalValidate } : {}),
    })
    if (!build.ok) {
      return {
        available: false,
        warning: build.warning || 'The canonical mirror could not be rebuilt; the previous canonical mirror (if any) was kept and request context will be used.',
        reason: existing.exists ? 'migration_failed_previous_kept' : 'migration_failed',
      }
    }
    try {
      // Keep one previous sidecar only when a new valid mirror is about to replace it.
      if (existing.exists && typeof existing.raw === 'string') {
        await this.writeAtomic(this.canonicalBackupFile, JSON.stringify(redactWebhookUrls(existing.parsed), null, 2))
      }
      await this.writeAtomic(this.canonicalFile, JSON.stringify(build.sidecar, null, 2))
    } catch {
      return {
        available: false,
        warning: 'The canonical mirror could not be written; the previous canonical mirror (if any) was kept and request context will be used.',
        reason: 'write_failed',
      }
    }
    return { ...canonicalStatusFromSidecar(build.sidecar), store: build.sidecar }
  }

  /**
   * Public lazy canonical resolution (GET/generate/validate). Serialized with state writes.
   * Returns `{available, schemaVersion?, stateRevision?, migratedAt?, counts?, warning?, store?}`.
   */
  async ensureCanonical() {
    try {
      return await this.enqueue(() => this._ensureCanonicalUnlocked())
    } catch {
      return { available: false, warning: 'The canonical mirror is unavailable; request context will be used.', reason: 'canonical_unavailable' }
    }
  }

  /** GET state plus a lazily rebuilt/verified canonical status from the same envelope. */
  async getStateWithCanonical() {
    return this.enqueue(async () => {
      await this.ensureDir()
      const envelope = await this.readEnvelope()
      const canonical = await this._ensureCanonicalUnlocked()
      return {
        state: envelope.state,
        revision: envelope.revision,
        updatedAt: envelope.updatedAt,
        canonical,
      }
    })
  }

  /**
   * POST state with optimistic concurrency.
   * `expectedRevision` is required once a state exists; the first save may omit it (or send 0).
   * @param {{state: object, expectedRevision?: number, clientId?: string}} write validated payload
   * @returns {Promise<{revision: number, updatedAt: number}>}
   */
  async writeState({ state, expectedRevision, clientId }) {
    void clientId
    return this.enqueue(async () => {
      await this.ensureDir()
      const current = await this.readEnvelope()
      if (expectedRevision === undefined) {
        if (current.exists) {
          throw new HostError(409, 'stale_revision',
            `A state backup already exists at revision ${current.revision}; send expectedRevision to replace it.`,
            { revision: current.revision })
        }
      } else if (expectedRevision !== current.revision) {
        throw new HostError(409, 'stale_revision',
          `State has changed: expected revision ${expectedRevision}, stored revision is ${current.revision}. Reload the latest state and retry.`,
          { revision: current.revision })
      }
      let serializedState
      try {
        serializedState = JSON.stringify(state)
      } catch {
        throw new HostError(400, 'invalid_request', 'state must be JSON-serializable.')
      }
      if (Buffer.byteLength(serializedState, 'utf8') > LIMITS.stateSerializedBytes) {
        throw new HostError(413, 'payload_too_large', 'The state object exceeds the 8 MB backup limit.')
      }
      const revision = current.revision + 1
      const updatedAt = Date.now()
      const nextRaw = JSON.stringify({ revision, updatedAt, state })
      if (current.exists && current.raw !== null) {
        // Round 6: the one-deep previous-state backup keeps names/accounts but NEVER webhook
        // URLs or credential-looking fields; the internal current state.json keeps the URL so
        // the Host alone can verify/publish. Restoring from the backup therefore needs the URL
        // re-entered in Accounts (it is blank in the backup copy).
        const backupState = redactWebhookUrls(current.state)
        await this.writeAtomic(this.backupFile, JSON.stringify({ revision: current.revision, updatedAt: current.updatedAt, state: backupState }))
      }
      await this.writeAtomic(this.stateFile, nextRaw)
      // State save succeeded; now refresh the canonical mirror in the same serialized task.
      // A migration/write failure never fails or rolls back the v2 state save.
      let canonical
      try {
        canonical = await this._ensureCanonicalUnlocked()
      } catch {
        canonical = {
          available: false,
          warning: 'The canonical mirror could not be updated; the v2 state backup was saved and request context will be used.',
          reason: 'canonical_unavailable',
        }
      }
      return { revision, updatedAt, canonical }
    })
  }

  /**
   * Best-effort append of one sanitized run record. Never throws: a run log failure must not
   * hide a generation that already completed. Rotates the log at the configured size.
   * @param {object} record run metadata (no prompts, outputs, or secrets)
   * @returns {Promise<boolean>} whether the record was appended
   */
  async recordRun(record) {
    try {
      await this.enqueue(async () => {
        await this.ensureDir()
        try {
          const info = await stat(this.runsFile)
          if (info.size >= LIMITS.runsLogMaxBytes) {
            try { await rename(this.runsFile, this.runsPrevFile) } catch { /* keep appending to the old log */ }
          }
        } catch { /* no log yet */ }
        await appendFile(this.runsFile, JSON.stringify(record) + '\n', 'utf8')
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * Best-effort append of one Context Manifest (ids/versions/omissions/missingFields/
   * conflicts only; the shared manifest carries no raw prompt or content bodies).
   * Rotates at the configured size; never throws, so generation is not failed by logging.
   * @param {object} manifest pkg.manifest plus an optional recordedAt
   * @returns {Promise<boolean>} whether the manifest was appended
   */
  async recordManifest(manifest) {
    try {
      await this.enqueue(async () => {
        await this.ensureDir()
        try {
          const info = await stat(this.manifestsFile)
          if (info.size >= LIMITS.manifestsLogMaxBytes) {
            try { await rename(this.manifestsFile, this.manifestsPrevFile) } catch { /* keep appending */ }
          }
        } catch { /* no manifest log yet */ }
        await appendFile(this.manifestsFile, JSON.stringify(manifest) + '\n', 'utf8')
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * Cheap health summary: directory writable and state readable. Does not create state.json.
   * @returns {Promise<{available: boolean, revision: number}>}
   */
  async health() {
    try {
      return await this.enqueue(async () => {
        await this.ensureDir()
        try { await access(this.dir, fsConstants.W_OK) } catch { return { available: false, revision: 0 } }
        try {
          const envelope = await this.readEnvelope()
          return { available: true, revision: envelope.revision }
        } catch {
          return { available: false, revision: 0 }
        }
      })
    } catch {
      return { available: false, revision: 0 }
    }
  }
}

/** Convenience factory used by the Host entry and tests. */
export function createStore(dir) {
  return new HostStore(dir)
}
