/**
 * Canonical v3 sidecar helpers (Round 3).
 *
 * The Host keeps the browser-synced v2 state.json and derives a canonical v3 mirror from it
 * with the shared migration engine. The sidecar is the pure migrated v3 store plus top-level
 * mirror metadata (`stateRevision`, `migratedAt`, `valid`, `counts`). Migration failures are
 * reported, never thrown to the caller, and never replace a previous valid mirror.
 */

import {
  SCHEMA_VERSION, migrateV2ToV3, validateMigration,
} from '../shared/index.mjs'
import { isPlainObject, truncate } from './util.js'

export const CANONICAL_FILE = 'canonical.v3.json'
export const CANONICAL_BACKUP_FILE = 'canonical.v3.backup.json'

/** Public state-response counts (contract keys only). */
export function canonicalCounts(store) {
  const count = (value) => (Array.isArray(value) ? value.length : 0)
  return {
    projects: count(store?.projects),
    knowledge: count(store?.knowledge),
    documents: count(store?.documents),
    revisions: count(store?.revisions),
    authors: count(store?.authors),
    audiences: count(store?.audiences),
  }
}

/** Validate a sidecar from disk and return its public status, or null when unusable. */
export function canonicalStatusFromSidecar(sidecar) {
  if (!isPlainObject(sidecar)) return null
  if (sidecar.version !== 3 || sidecar.schemaVersion !== SCHEMA_VERSION) return null
  if (sidecar.valid !== true) return null
  if (typeof sidecar.stateRevision !== 'number' || !Number.isInteger(sidecar.stateRevision) || sidecar.stateRevision < 1) return null
  if (!Array.isArray(sidecar.projects)) return null
  if (typeof sidecar.migratedAt !== 'string' || sidecar.migratedAt === '') return null
  const counts = isPlainObject(sidecar.counts) ? sidecar.counts : canonicalCounts(sidecar)
  return {
    available: true,
    schemaVersion: sidecar.schemaVersion,
    stateRevision: sidecar.stateRevision,
    migratedAt: sidecar.migratedAt,
    counts: {
      projects: Number.isFinite(counts.projects) ? counts.projects : canonicalCounts(sidecar).projects,
      knowledge: Number.isFinite(counts.knowledge) ? counts.knowledge : canonicalCounts(sidecar).knowledge,
      documents: Number.isFinite(counts.documents) ? counts.documents : canonicalCounts(sidecar).documents,
      revisions: Number.isFinite(counts.revisions) ? counts.revisions : canonicalCounts(sidecar).revisions,
      authors: Number.isFinite(counts.authors) ? counts.authors : canonicalCounts(sidecar).authors,
      audiences: Number.isFinite(counts.audiences) ? counts.audiences : canonicalCounts(sidecar).audiences,
    },
  }
}

/** Strip the internal store from a canonical resolution for HTTP responses. */
export function publicCanonicalStatus(info) {
  if (!info || info.available !== true) {
    return {
      available: false,
      ...(typeof info?.warning === 'string' && info.warning ? { warning: info.warning } : {}),
    }
  }
  const status = {
    available: true,
    schemaVersion: info.schemaVersion,
    stateRevision: info.stateRevision,
    migratedAt: info.migratedAt,
    counts: info.counts,
  }
  if (typeof info.warning === 'string' && info.warning) status.warning = info.warning
  return status
}

/**
 * Migrate + validate one v2 state into the sidecar object. Never throws.
 * The caller decides whether/how to persist it (and keeps a previous sidecar on failure).
 * @param {object} state v2 store (not mutated)
 * @param {{revision:number, now?:number, migrate?:Function, validate?:Function}} options
 */
export function buildCanonicalSidecar(state, { revision, now = Date.now(), migrate = migrateV2ToV3, validate = validateMigration } = {}) {
  try {
    const migrated = migrate(state, { embedBackup: false, now })
    if (!isPlainObject(migrated)) {
      return { ok: false, warning: 'Canonical migration produced no store; the previous canonical mirror (if any) was kept.' }
    }
    const validation = validate(state, migrated)
    if (!validation || validation.valid !== true) {
      const codes = Array.isArray(validation?.errors)
        ? [...new Set(validation.errors.map((item) => item?.code).filter(Boolean))].slice(0, 4).join(', ')
        : ''
      return {
        ok: false,
        warning: `Canonical migration failed validation${codes ? ` (${codes})` : ''}; the previous canonical mirror (if any) was kept.`,
      }
    }
    const migratedAt = new Date(now).toISOString()
    const counts = canonicalCounts(migrated)
    const sidecar = {
      ...migrated,
      // Mirror metadata (root-level alongside the canonical v3 collections; never written to v2 state.json).
      stateRevision: revision,
      migratedAt,
      valid: true,
      counts,
    }
    return { ok: true, sidecar, counts, schemaVersion: migrated.schemaVersion || SCHEMA_VERSION, migratedAt }
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code ? error.code : 'migration_error'
    const message = truncate(String(error?.message ?? error ?? 'unknown migration error'), 200)
    return {
      ok: false,
      warning: `Canonical migration failed (${code}: ${message}); the previous canonical mirror (if any) was kept.`,
    }
  }
}
