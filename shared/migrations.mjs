/**
 * IntentFirst Content Studio — conservative, non-destructive, idempotent v2 → v3 migration.
 *
 * Input is the actual v2 localStorage store:
 *   { version: 2, activeProjectId, page, projects: [ { id, name, description, type,
 *     purpose, socialLinks, writerTask, createdAt, updatedAt, brief, drafts,
 *     generatedBrief, posts, memory, style, ctas, brand, accounts } ] }
 *
 * The input object is NEVER mutated. Every original field, ID, timestamp, draft, post,
 * part, text/baseText/edited flag, usage field, CTA, style value, memory entry, account,
 * brand, social link and page value is preserved. Migration only ADDS v3 collections and
 * link fields. A full copy of the input is stored in `migrationBackup.store` and
 * unmappable records are kept in `migrationQuarantine`.
 *
 * Design decisions (see docs/CORE-MODULES.md):
 *  - one BrandWorkspace per project by default — projects are never auto-merged even
 *    when names match. `options.brandId` (string | map | function) explicitly associates
 *    projects with a brand workspace.
 *  - every project gets an AuthorProfile derived conservatively from `project.style`
 *    (author name blank unless `options.authorName`) and an AudienceProfile stub derived
 *    from `brief.audience`.
 *  - every memory entry is preserved in `project.memory` AND mapped 1:1 to a canonical
 *    KnowledgeRecord (`kn-<projectId>-<memoryId>`). User-authored legacy data is carried
 *    forward with `approval:'approved', approvalBasis:'legacy-user-data'`. Seeded notes
 *    are flagged `origin:'derived_seed'`; when a seeded note disagrees with the current
 *    authoritative project/brand field, or duplicates/conflicts with another memory
 *    entry, the affected canonical record is left `approval:'pending'`, `needsReview:true`
 *    and reported in `migrationMeta.memoryFindings`. Nothing is deleted from memory.
 *  - each saved post becomes a ContentDocument + one immutable ContentRevision
 *    (`doc-<projectId>-<postId>`, `rev-<projectId>-<postId>-1`), plus a
 *    SchedulePublication when scheduling is known. `project.posts` is preserved intact
 *    (only `legacyStatus` and `documentId` are added to each post). Composer `drafts`
 *    are NOT turned into documents: they remain legacy working copies.
 *  - migrated documents start in `editorialStatus:'draft'`. No editorial approval or
 *    review state is inferred from the legacy usage `status`, which is preserved as
 *    `legacyStatus` and in `usage.status` on the document and `legacyStatus` on the post.
 *  - scheduling: `scheduledAt` → scheduleStatus `scheduled` (or `unscheduled`); distribution
 *    is `unknown` only when the legacy `lastAction` was `'webhook'` (a webhook was sent
 *    but delivery was never confirmed), otherwise `not_dispatched`. Legacy timestamps
 *    and actions are preserved on the schedule record.
 *  - `migrateV2ToV3(v3Store)` returns a deep clone unchanged (idempotent); migrating the
 *    same v2 input twice with the same `now` yields deep-equal stores and identical
 *    hashes, with no duplicate documents.
 *
 * @module shared/migrations
 */

import {
  SCHEMA_VERSION,
  STORE_VERSION,
  PLATFORMS,
  PROJECT_TYPES,
  LEGACY_STATUSES,
  EDITORIAL_STATUSES,
  normalizeBrandWorkspace,
  normalizeAuthorProfile,
  normalizeAudienceProfile,
  normalizeUserProfile,
  USER_PROFILE_FIELD_LIMITS,
  normalizeKnowledgeRecord,
  normalizeWritingPreference,
  normalizeContentDocument,
  normalizeContentRevision,
  normalizeSchedulePublication,
  normalizeSocialContent,
  normalizeContent,
  MAX_EXAMPLE_TEXT,
  hashObject,
  cloneDeep,
  isPlainObject,
  stableStringify,
} from './schema.mjs';

export const MIGRATION_ENGINE_VERSION = '1.0.0';
export const MIGRATION_META_KEY = 'migrationMeta';
export const MIGRATION_BACKUP_KEY = 'migrationBackup';
export const MIGRATION_QUARANTINE_KEY = 'migrationQuarantine';

const PROJECT_TYPE_LABELS = Object.freeze({
  social: 'Social Media Writing',
  website: 'Website Content Writing',
  blog: 'Blog Post Writing',
});

/** Titles the v2 client seeds into project.memory when a project is created. */
export const SEEDED_MEMORY_TITLES = Object.freeze([
  'Project type', 'Project purpose', 'Project description', 'Brand website', 'Industry', 'Social media profiles',
]);

const SEED_DEFS = Object.freeze({
  'Project type': { layer: 'task', seedField: 'project.type', derivedFrom: '', expected: (project) => PROJECT_TYPE_LABELS[project.type] || '' },
  'Project purpose': { layer: 'task', seedField: 'project.purpose', derivedFrom: 'project.purpose', expected: (project) => (typeof project.purpose === 'string' ? project.purpose : '') },
  'Project description': { layer: 'brand', seedField: 'project.description', derivedFrom: 'project.description', expected: (project) => (typeof project.description === 'string' ? project.description : '') },
  'Brand website': { layer: 'brand', seedField: 'brand.website', derivedFrom: 'brand.website', expected: (project) => (project.brand && typeof project.brand.website === 'string' ? project.brand.website : '') },
  'Industry': { layer: 'brand', seedField: 'brand.industry', derivedFrom: 'brand.industry', expected: (project) => (project.brand && typeof project.brand.industry === 'string' ? project.brand.industry : '') },
  'Social media profiles': { layer: 'brand', seedField: 'brand.socialLinks', derivedFrom: '', expected: (project) => (Array.isArray(project.socialLinks) ? project.socialLinks.filter((link) => link && PLATFORMS[link.platform] && link.url).map((link) => `${PLATFORMS[link.platform].label}: ${link.url}`).join('; ') : '') },
});

export class MigrationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    Object.assign(this, details);
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function resolveNow(options) {
  if (options && options.now !== undefined) {
    if (typeof options.now === 'number' && Number.isFinite(options.now)) return options.now;
    if (typeof options.now === 'string') {
      const parsed = Date.parse(options.now);
      if (Number.isFinite(parsed)) return parsed;
    }
    throw new MigrationError('invalid_now', 'options.now must be a finite epoch-ms number or parseable date string');
  }
  return Date.now();
}

function normText(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function expectedKnowledgeId(projectId, memory, index) {
  const memId = isPlainObject(memory) && nonEmpty(memory.id) ? memory.id.trim() : `memory-${index + 1}`;
  return `kn-${projectId}-${memId}`;
}

/* ---- round-2 / round-3 field helpers ------------------------------------- */

const AUTHOR_KNOWN_KEYS = new Set([
  'id', 'name', 'role', 'background', 'voiceTraits', 'signatureNotes', 'tone', 'pov', 'persona',
  'sentenceLength', 'emoji', 'hashtags', 'hashtagLimit', 'bannedWords', 'signature', 'voiceSample',
  'brandId', 'projectId', 'origin', 'derivedFrom', 'createdAt', 'updatedAt', 'schemaVersion',
]);
const AUDIENCE_KNOWN_KEYS = new Set([
  'id', 'name', 'persona', 'painPoints', 'desiredOutcome', 'locale', 'segments', 'demographics',
  'brandId', 'projectId', 'origin', 'derivedFrom', 'createdAt', 'updatedAt', 'schemaVersion',
]);
const ROUND2_DOC_KNOWN_KEYS = new Set([
  'id', 'projectId', 'brandId', 'schemaVersion', 'type', 'format', 'title', 'platform', 'status',
  'editorialStatus', 'usageStatus', 'activeRevisionId', 'revisions', 'createdAt', 'updatedAt',
  'legacyStatus', 'legacyPostId', 'legacyDocumentId', 'usage', 'usageCount', 'lastUsedAt', 'usedCta',
  'finalText', 'lastAction', 'tags', 'archivedAt', 'provenance', 'origin', 'legacy',
]);
const ROUND2_REV_KNOWN_KEYS = new Set([
  'id', 'parentRevisionId', 'content', 'text', 'title', 'createdAt', 'updatedAt', 'runId', 'provider',
  'model', 'warnings', 'sourceRefs', 'refs', 'citations', 'claims', 'findings', 'context', 'validation',
  'generatedBy', 'createdBy', 'promptVersion', 'registryVersion', 'contextManifestId', 'provenance',
]);
const STYLE_DEFAULT_KEYS = ['tone', 'pov', 'persona', 'sentenceLength', 'emoji', 'hashtags', 'hashtagLimit', 'bannedWords', 'signature', 'voiceSample'];

function customFieldsFrom(raw, knownKeys) {
  const out = {};
  for (const key of Object.keys(raw || {})) {
    if (!knownKeys.has(key)) out[key] = cloneDeep(raw[key]);
  }
  return out;
}

function styleDefaults(style) {
  const out = {};
  for (const key of STYLE_DEFAULT_KEYS) {
    if (isPlainObject(style) && style[key] !== undefined) out[key] = cloneDeep(style[key]);
  }
  return out;
}

function refStrings(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    let text = '';
    if (typeof item === 'string') text = item.trim();
    else if (isPlainObject(item)) text = String(item.url || item.id || item.sourceId || item.title || '').trim();
    if (!text) continue;
    const clean = text.slice(0, 500);
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.slice(0, 100);
}

function warningStrings(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().slice(0, 1000)).slice(0, 100);
}

function sanitizeIdPart(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
}

/**
 * Preserve a provided ID when it is non-empty and globally unique; otherwise build a
 * deterministic project-scoped ID (`<prefix>-<projectId>-<sanitizedRawOrIndex>`).
 */
function allocateScopedId({ prefix, projectId, rawId, index, used }) {
  const raw = nonEmpty(rawId) ? rawId.trim().slice(0, 120) : '';
  if (raw && !used.has(raw)) { used.add(raw); return { id: raw, preserved: true }; }
  const base = raw ? (sanitizeIdPart(raw) || `${index + 1}`) : `${index + 1}`;
  let candidate = `${prefix}-${projectId}-${base}`;
  let n = 2;
  while (used.has(candidate)) { candidate = `${prefix}-${projectId}-${base}-${n}`; n += 1; }
  used.add(candidate);
  return { id: candidate, preserved: false };
}

/** Default derived profile ID: keeps `author-<projectId>` / `audience-<projectId>` when free. */
function allocateDefaultProfileId(prefix, projectId, used) {
  let candidate = `${prefix}-${projectId}`;
  if (!used.has(candidate)) { used.add(candidate); return candidate; }
  let n = 1;
  while (used.has(`${candidate}-${n}`)) n += 1;
  candidate = `${candidate}-${n}`;
  used.add(candidate);
  return candidate;
}

/** Round-2 project document IDs: unique provided IDs are preserved; collisions get `doc-<projectId>-legacy-<...>`. */
function allocateLegacyDocId(rawId, projectId, index, used) {
  const raw = nonEmpty(rawId) ? rawId.trim().slice(0, 120) : '';
  if (raw && !used.has(raw)) { used.add(raw); return { id: raw, preserved: true }; }
  const base = raw ? (sanitizeIdPart(raw) || `r2-${index + 1}`) : `r2-${index + 1}`;
  let candidate = `doc-${projectId}-legacy-${base}`;
  let n = 2;
  while (used.has(candidate)) { candidate = `doc-${projectId}-legacy-${base}-${n}`; n += 1; }
  used.add(candidate);
  return { id: candidate, preserved: false };
}

/** Round-2 revision IDs: unique provided IDs are preserved; collisions get `rev-<docId>-<ordinal>[-n]`. */
function allocateLegacyRevisionId(rawId, docId, ordinal, used) {
  const raw = nonEmpty(rawId) ? rawId.trim().slice(0, 120) : '';
  if (raw && !used.has(raw)) { used.add(raw); return { id: raw, preserved: true }; }
  const base = `rev-${docId}-${ordinal}`;
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) { candidate = `${base}-${n}`; n += 1; }
  used.add(candidate);
  return { id: candidate, preserved: false };
}

/** True for a migrated/current v3 store that carries migration metadata. */
export function isMigratedStore(store) {
  return isPlainObject(store)
    && store.version === 3
    && isPlainObject(store.migrationMeta)
    && store.migrationMeta.toVersion === 3
    && Array.isArray(store.projects);
}

/** True for any v3-shaped store (fresh or migrated). */
export function isV3Store(store) {
  return isPlainObject(store) && store.version === 3 && Array.isArray(store.projects);
}

/* -------------------------------------------------------------------------- */
/* brand association                                                          */
/* -------------------------------------------------------------------------- */

function brandAssociationFor(projects, options) {
  const raw = options.brandId;
  const assignments = [];
  let explicit = false;
  if (typeof raw === 'string' && raw.trim()) {
    explicit = true;
    for (const project of projects) assignments.push({ projectId: project.id, brandId: raw.trim(), explicit: true });
  } else if (typeof raw === 'function') {
    for (const project of projects) {
      const value = raw(project);
      if (typeof value === 'string' && value.trim()) { assignments.push({ projectId: project.id, brandId: value.trim(), explicit: true }); explicit = true; }
      else assignments.push({ projectId: project.id, brandId: `brand-${project.id}`, explicit: false });
    }
  } else if (isPlainObject(raw)) {
    for (const project of projects) {
      const value = raw[project.id];
      if (typeof value === 'string' && value.trim()) { assignments.push({ projectId: project.id, brandId: value.trim(), explicit: true }); explicit = true; }
      else assignments.push({ projectId: project.id, brandId: `brand-${project.id}`, explicit: false });
    }
  } else {
    for (const project of projects) assignments.push({ projectId: project.id, brandId: `brand-${project.id}`, explicit: false });
  }
  // never let two projects share a workspace unless the association was explicit
  const byBrand = new Map();
  for (const item of assignments) {
    if (!byBrand.has(item.brandId)) byBrand.set(item.brandId, []);
    byBrand.get(item.brandId).push(item);
  }
  return { assignments, byBrand, explicit };
}

/* -------------------------------------------------------------------------- */
/* migration                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Migrate a v2 localStorage store to v3. Returns the new store (input not mutated).
 * If given an already-v3 store, returns a deep clone unchanged (no duplicate records,
 * no new backup). Throws MigrationError for invalid/unsupported input.
 *
 * @param {object} store v2 store `{version:2, activeProjectId, page, projects:[...]}`
 * @param {object} [options]
 * @param {number|string} [options.now] deterministic clock (tests)
 * @param {string|Record<string,string>|((project:object)=>string)} [options.brandId] explicit brand association
 * @param {string} [options.brandName] name for an explicit shared brand workspace
 * @param {string} [options.authorName] author name to use for derived AuthorProfiles (default blank)
 * @param {string} [options.userId] local user id (default 'user-local')
 * @param {string} [options.userName] display name (default 'Local user')
 * @param {boolean} [options.embedBackup=true] embed a full copy of the v2 input in `migrationBackup`
 * @returns {object} v3 store
 */
export function migrateV2ToV3(store, options = {}) {
  if (!isPlainObject(store)) throw new MigrationError('invalid_store', 'migrateV2ToV3 requires the v2 store object');
  if (store.version === 3) {
    if (!Array.isArray(store.projects)) throw new MigrationError('invalid_store', 'A v3 store must have a projects array');
    return cloneDeep(store);
  }
  if (store.version !== 2) {
    throw new MigrationError('unsupported_version', `migrateV2ToV3 only accepts version 2 (or an existing version 3) stores; got version ${String(store.version)}. The v1 → v2 normalisation is handled by the client.`, { version: store.version });
  }
  if (!Array.isArray(store.projects)) throw new MigrationError('invalid_store', 'The v2 store has no projects array');
  if (!isPlainObject(options)) options = {};

  const original = cloneDeep(store);
  const now = resolveNow(options);
  const timestamp = iso(now);
  const warnings = [];
  const quarantine = [];
  const memoryFindings = [];

  // ---- projects: validate IDs, deep clone, preserve everything ----------------
  const seenProjectIds = new Set();
  const projects = original.projects.map((rawProject, index) => {
    if (!isPlainObject(rawProject)) {
      throw new MigrationError('invalid_project', `projects[${index}] is not an object`, { index });
    }
    const project = cloneDeep(rawProject);
    if (!nonEmpty(project.id)) project.id = `project-migrated-${index + 1}`;
    if (seenProjectIds.has(project.id)) throw new MigrationError('duplicate_project_id', `Duplicate project id "${project.id}" — refusing to merge or drop either project`, { projectId: project.id });
    seenProjectIds.add(project.id);
    return project;
  });

  const { assignments, byBrand, explicit: explicitBrandAssociation } = brandAssociationFor(projects, options);
  const brandIdByProject = new Map(assignments.map((item) => [item.projectId, item.brandId]));

  // ---- round-9 global User Intelligence Profile (top-level store.userProfile) -------
  // The v2 raw `store.userProfile` is preserved untouched at the top level by the original
  // store spread; the canonical working copy is `userProfiles[0]`. Absent/null → the
  // existing default ("Local user"), so round-1/2 stores migrate exactly as before.
  // Priority for the canonical id: raw profile id → options.userId → 'user-local'.
  const rawUserProfile = isPlainObject(original.userProfile) ? cloneDeep(original.userProfile) : null;
  const legacyProfileId = rawUserProfile && nonEmpty(rawUserProfile.id) ? String(rawUserProfile.id).trim() : '';
  const legacyDisplayName = rawUserProfile
    ? (nonEmpty(rawUserProfile.displayName) ? rawUserProfile.displayName : (nonEmpty(rawUserProfile.name) ? rawUserProfile.name : ''))
    : '';
  const canonicalUserProfile = normalizeUserProfile({
    ...(rawUserProfile || {}),
    id: legacyProfileId || options.userId || 'user-local',
    displayName: legacyDisplayName || options.userName || 'Local user',
    origin: 'migration_v2',
    createdAt: rawUserProfile && Number.isFinite(rawUserProfile.createdAt) ? rawUserProfile.createdAt : now,
    updatedAt: rawUserProfile && Number.isFinite(rawUserProfile.updatedAt) ? rawUserProfile.updatedAt : now,
  }, { now });
  const userProfile = rawUserProfile
    ? {
      ...canonicalUserProfile,
      legacy: cloneDeep(rawUserProfile),
      provenance: {
        source: 'store.userProfile',
        legacyProfileId,
        legacyUpdatedAt: Number.isFinite(rawUserProfile.updatedAt) ? rawUserProfile.updatedAt : null,
      },
    }
    : canonicalUserProfile;
  const userProfiles = [userProfile];

  const brandWorkspaces = [];
  const authors = [];
  const audiences = [];
  const knowledge = [];
  const examples = Array.isArray(original.examples) ? cloneDeep(original.examples) : [];
  const preferences = Array.isArray(original.preferences) ? cloneDeep(original.preferences) : [];
  const documents = [];
  const revisions = [];
  const schedules = [];
  const usedAuthorIds = new Set();
  const usedAudienceIds = new Set();
  const usedDocIds = new Set();
  const usedRevisionIds = new Set();
  const remappedAuthorIds = [];
  const remappedAudienceIds = [];
  const remappedDocumentIds = [];
  const remappedRevisionIds = [];
  const legacyDocumentsWithoutRevisions = [];
  const usedExampleIds = new Set(examples.filter(isPlainObject).map((item) => item.id).filter(nonEmpty));
  const usedPreferenceIds = new Set(preferences.filter(isPlainObject).map((item) => item.id).filter(nonEmpty));
  let mappedExampleCount = 0;
  let mappedPreferenceCount = 0;

  // Reserve every post-derived document/revision ID up front so round-2 project
  // documents can never take them (and vice versa). `doc-<projectId>-<postId>` and
  // `rev-<projectId>-<postId>-1` stay exactly as in the round-1/2 migration.
  for (const project of projects) {
    const seenPostDocIds = new Set();
    const posts = Array.isArray(project.posts) ? project.posts : [];
    for (const post of posts) {
      if (!isPlainObject(post) || !nonEmpty(post.id) || typeof post.text !== 'string') continue;
      const postId = post.id.trim();
      const docId = `doc-${project.id}-${postId}`;
      if (seenPostDocIds.has(docId)) continue;
      seenPostDocIds.add(docId);
      usedDocIds.add(docId);
      usedRevisionIds.add(`rev-${project.id}-${postId}-1`);
    }
  }

  for (const [brandId, group] of byBrand) {
    const first = group[0].projectId ? projects.find((p) => p.id === group[0].projectId) : projects[0];
    const groupProjects = group.map((item) => projects.find((p) => p.id === item.projectId)).filter(Boolean);
    const firstStyle = isPlainObject(first.style) ? first.style : {};
    const updatedAt = Math.max(now, ...groupProjects.map((p) => (Number.isFinite(p.updatedAt) ? p.updatedAt : 0)));
    const brandWorkspace = normalizeBrandWorkspace({
      id: brandId,
      name: options.brandName || first.name || 'Brand',
      description: first.description || '',
      purpose: first.purpose || '',
      website: first.brand && first.brand.website ? first.brand.website : '',
      industry: first.brand && first.brand.industry ? first.brand.industry : '',
      voice: firstStyle,
      socialLinks: Array.isArray(first.socialLinks) ? first.socialLinks : [],
      ownerId: userProfile.id,
      projectIds: groupProjects.map((p) => p.id),
      authorIds: groupProjects.map((p) => `author-${p.id}`),
      audienceIds: groupProjects.map((p) => `audience-${p.id}`),
      restrictions: [],
      origin: 'migration_v2',
      createdAt: Math.min(...groupProjects.map((p) => (Number.isFinite(p.createdAt) ? p.createdAt : now))),
      updatedAt,
    }, { now });
    brandWorkspaces.push({ ...brandWorkspace, sourceProjectIds: groupProjects.map((p) => p.id), brandAssociation: group.length > 1 ? 'explicit_brandId_option' : 'one_workspace_per_project' });
  }

  // ---- per-project: links, author/audience, memory → knowledge, posts → docs ----
  for (const project of projects) {
    const projectId = project.id;
    const brandId = brandIdByProject.get(projectId);
    const style = isPlainObject(project.style) ? project.style : {};
    const brief = isPlainObject(project.brief) ? project.brief : {};
    const createdAt = Number.isFinite(project.createdAt) ? project.createdAt : now;
    const updatedAt = Number.isFinite(project.updatedAt) ? project.updatedAt : createdAt;

    project.brandId = brandId;
    const projectIndex = projects.indexOf(project);

    // ---- authors: round-3 project.authors when present, otherwise one style-derived default
    const rawAuthorEntries = Array.isArray(project.authors) ? project.authors : [];
    const validRawAuthors = rawAuthorEntries.filter(isPlainObject);
    rawAuthorEntries.forEach((entry, entryIndex) => {
      if (!isPlainObject(entry)) quarantine.push({ path: `projects[${projectIndex}].authors[${entryIndex}]`, projectId, reason: 'author_profile_unmappable', record: cloneDeep(entry) });
    });
    if (validRawAuthors.length) {
      const mappedAuthors = validRawAuthors.map((raw, index) => {
        const allocation = allocateScopedId({ prefix: 'author', projectId, rawId: raw.id, index, used: usedAuthorIds });
        if (!allocation.preserved) remappedAuthorIds.push({ projectId, legacyAuthorId: nonEmpty(raw.id) ? raw.id.trim().slice(0, 120) : '', id: allocation.id, reason: nonEmpty(raw.id) ? 'duplicate_id' : 'missing_id' });
        const base = { ...cloneDeep(raw) };
        base.id = allocation.id;
        base.brandId = brandId;
        base.projectId = projectId;
        for (const key of STYLE_DEFAULT_KEYS) {
          // The client stores '' for an unset author POV/signature; treat missing/empty as
          // "use the project style default" so a blank author field never overrides style.
          if (raw[key] === undefined || raw[key] === null || raw[key] === '') {
            if (style[key] !== undefined) base[key] = cloneDeep(style[key]);
            else delete base[key];
          }
        }
        base.name = nonEmpty(raw.name) ? raw.name : (options.authorName || '');
        base.signatureNotes = typeof raw.signatureNotes === 'string' ? raw.signatureNotes : '';
        base.origin = 'migration_v2';
        base.derivedFrom = 'project.authors';
        base.createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : createdAt;
        base.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : (Number.isFinite(raw.createdAt) ? raw.createdAt : updatedAt);
        const normalized = normalizeAuthorProfile(base, { now });
        const customFields = customFieldsFrom(raw, AUTHOR_KNOWN_KEYS);
        return { ...normalized, ...customFields, legacyAuthorId: nonEmpty(raw.id) ? raw.id.trim().slice(0, 120) : '', legacy: cloneDeep(raw) };
      });
      const rawActive = nonEmpty(project.activeAuthorId) ? project.activeAuthorId.trim() : (nonEmpty(project.authorId) ? project.authorId.trim() : '');
      const chosen = mappedAuthors.find((item) => item.legacyAuthorId && item.legacyAuthorId === rawActive)
        || mappedAuthors.find((item) => item.id === rawActive)
        || mappedAuthors[0];
      project.authorId = chosen.id;
      // Only touch activeAuthorId when it was a non-empty legacy id that had to be re-scoped;
      // an empty/absent active field is left as the client stored it (project.authorId is the default).
      if (rawActive && project.activeAuthorId !== chosen.id) project.activeAuthorId = chosen.id;
      authors.push(...mappedAuthors);
    } else {
      const existingAuthorId = nonEmpty(project.authorId) ? project.authorId.trim() : '';
      const authorId = existingAuthorId && !usedAuthorIds.has(existingAuthorId) ? existingAuthorId : allocateDefaultProfileId('author', projectId, usedAuthorIds);
      usedAuthorIds.add(authorId);
      const author = normalizeAuthorProfile({
        id: authorId,
        brandId,
        projectId,
        name: options.authorName || '',
        role: '',
        background: '',
        voiceTraits: '',
        origin: 'migration_v2',
        derivedFrom: 'project.style',
        createdAt,
        updatedAt,
        ...style,
      }, { now });
      authors.push({ ...author, legacyAuthorId: '' });
      project.authorId = authorId;
    }

    // ---- audiences: round-3 project.audiences when present, otherwise a brief.audience stub
    const rawAudienceEntries = Array.isArray(project.audiences) ? project.audiences : [];
    const validRawAudiences = rawAudienceEntries.filter(isPlainObject);
    rawAudienceEntries.forEach((entry, entryIndex) => {
      if (!isPlainObject(entry)) quarantine.push({ path: `projects[${projectIndex}].audiences[${entryIndex}]`, projectId, reason: 'audience_profile_unmappable', record: cloneDeep(entry) });
    });
    if (validRawAudiences.length) {
      const mappedAudiences = validRawAudiences.map((raw, index) => {
        const allocation = allocateScopedId({ prefix: 'audience', projectId, rawId: raw.id, index, used: usedAudienceIds });
        if (!allocation.preserved) remappedAudienceIds.push({ projectId, legacyAudienceId: nonEmpty(raw.id) ? raw.id.trim().slice(0, 120) : '', id: allocation.id, reason: nonEmpty(raw.id) ? 'duplicate_id' : 'missing_id' });
        const base = { ...cloneDeep(raw) };
        base.id = allocation.id;
        base.brandId = brandId;
        base.projectId = projectId;
        base.name = typeof raw.name === 'string' ? raw.name : '';
        base.persona = typeof raw.persona === 'string' ? raw.persona : '';
        base.painPoints = typeof raw.painPoints === 'string' ? raw.painPoints : '';
        base.desiredOutcome = typeof raw.desiredOutcome === 'string' ? raw.desiredOutcome : '';
        base.locale = typeof raw.locale === 'string' ? raw.locale : '';
        base.origin = 'migration_v2';
        base.derivedFrom = 'project.audiences';
        base.createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : createdAt;
        base.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : (Number.isFinite(raw.createdAt) ? raw.createdAt : updatedAt);
        const normalized = normalizeAudienceProfile(base, { now });
        const customFields = customFieldsFrom(raw, AUDIENCE_KNOWN_KEYS);
        return { ...normalized, ...customFields, legacyAudienceId: nonEmpty(raw.id) ? raw.id.trim().slice(0, 120) : '', legacy: cloneDeep(raw) };
      });
      const rawActive = nonEmpty(project.activeAudienceId) ? project.activeAudienceId.trim() : (nonEmpty(project.audienceId) ? project.audienceId.trim() : '');
      const chosen = mappedAudiences.find((item) => item.legacyAudienceId && item.legacyAudienceId === rawActive)
        || mappedAudiences.find((item) => item.id === rawActive)
        || mappedAudiences[0];
      project.audienceId = chosen.id;
      if (rawActive && project.activeAudienceId !== chosen.id) project.activeAudienceId = chosen.id;
      audiences.push(...mappedAudiences);
    } else {
      const existingAudienceId = nonEmpty(project.audienceId) ? project.audienceId.trim() : '';
      const audienceId = existingAudienceId && !usedAudienceIds.has(existingAudienceId) ? existingAudienceId : allocateDefaultProfileId('audience', projectId, usedAudienceIds);
      usedAudienceIds.add(audienceId);
      const audienceName = typeof brief.audience === 'string' ? brief.audience.trim() : '';
      const audience = normalizeAudienceProfile({
        id: audienceId,
        brandId,
        projectId,
        name: audienceName,
        persona: audienceName,
        painPoints: '',
        desiredOutcome: '',
        locale: '',
        origin: 'migration_v2',
        derivedFrom: audienceName ? 'project.brief.audience' : '',
        createdAt,
        updatedAt,
      }, { now });
      audiences.push({ ...audience, legacyAudienceId: '' });
      project.audienceId = audienceId;
    }

    // ---- round-3 project.examples / project.preferences → approved canonical records ----
    // The client stores user-curated writing examples ({title,text}) and preference rules
    // ({rule}) per project. They are user-authored legacy data for this project, so they
    // enter the canonical store as approved (`legacy-user-data`), scoped to the project
    // (and brand). The raw arrays stay untouched in the project.
    const rawExampleEntries = Array.isArray(project.examples) ? project.examples : [];
    rawExampleEntries.forEach((raw, index) => {
      if (!isPlainObject(raw)) {
        quarantine.push({ path: `projects[${projectIndex}].examples[${index}]`, projectId, reason: 'project_example_unmappable', record: cloneDeep(raw) });
        return;
      }
      const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : '';
      // Approved writing samples may be up to 20,000 chars (client MAX_SAMPLE_TEXT);
      // keep the full sample here instead of the old fixed 12,000-character clip.
      const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, MAX_EXAMPLE_TEXT) : '';
      if (!title && !text) return; // the client drops empty examples; raw array still preserves the entry
      const allocation = allocateScopedId({ prefix: 'example', projectId, rawId: raw.id, index, used: usedExampleIds });
      const canonicalExample = {
        ...cloneDeep(raw),
        id: allocation.id,
        brandId,
        projectId,
        title,
        text,
        platform: PLATFORMS[raw.platform] ? raw.platform : null,
        format: typeof raw.format === 'string' ? raw.format.slice(0, 30) : '',
        tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === 'string') : [],
        approval: 'approved',
        approvalBasis: 'legacy-user-data',
        approvedForPublic: typeof raw.approvedForPublic === 'boolean' ? raw.approvedForPublic : null,
        visibility: 'internal',
        origin: 'migration_v2',
        provenance: { source: 'project.examples', legacyProjectId: projectId, legacyIndex: index, legacyExampleId: nonEmpty(raw.id) ? raw.id.trim().slice(0, 120) : '' },
        legacy: cloneDeep(raw),
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : createdAt,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : updatedAt,
      };
      examples.push(canonicalExample);
      mappedExampleCount += 1;
    });
    const rawPreferenceEntries = Array.isArray(project.preferences) ? project.preferences : [];
    rawPreferenceEntries.forEach((raw, index) => {
      const rule = typeof raw === 'string' ? raw.trim() : (isPlainObject(raw) && typeof raw.rule === 'string' ? raw.rule.trim() : '');
      if (!rule) {
        if (!isPlainObject(raw) && typeof raw !== 'string') quarantine.push({ path: `projects[${projectIndex}].preferences[${index}]`, projectId, reason: 'project_preference_unmappable', record: cloneDeep(raw) });
        return;
      }
      const rawObj = isPlainObject(raw) ? raw : {};
      const allocation = allocateScopedId({ prefix: 'pref', projectId, rawId: rawObj.id, index, used: usedPreferenceIds });
      const prefCreatedAt = Number.isFinite(rawObj.createdAt) ? rawObj.createdAt : (Number.isFinite(project.createdAt) ? project.createdAt : now);
      const prefUpdatedAt = Number.isFinite(rawObj.updatedAt) ? rawObj.updatedAt : (Number.isFinite(project.updatedAt) ? project.updatedAt : prefCreatedAt);
      // Classify conservatively: only an explicit "Avoid:" prefix gets kind 'avoid'; every
      // other legacy rule stays 'prefer' (prompt guidance, no implicit tone/format override).
      const normalizedPref = normalizeWritingPreference({
        ...cloneDeep(rawObj),
        id: allocation.id,
        brandId,
        projectId,
        authorId: '',
        scope: 'project',
        rule: rule.slice(0, 500),
        kind: /^avoid[:\s]/i.test(rule) ? 'avoid' : 'prefer',
        status: 'approved',
        source: 'legacy_v2',
        approvalBasis: 'legacy-user-data',
        confidence: 1,
        supportCount: 0,
        againstCount: 0,
        distinctTargets: 0,
        feedbackIds: [],
        createdAt: prefCreatedAt,
        updatedAt: prefUpdatedAt,
        approvedAt: now,
        approvedBy: 'migration_v2',
        decidedAt: now,
        decisionReason: 'migrated legacy project preference (approved for own-project context)',
        visibility: 'internal',
        history: [{ status: 'approved', at: now, actor: 'migration_v2', reason: 'legacy v2 project preference' }],
      }, { now });
      preferences.push({
        ...normalizedPref,
        origin: 'migration_v2',
        provenance: { source: 'project.preferences', legacyProjectId: projectId, legacyIndex: index, legacyPreferenceId: nonEmpty(rawObj.id) ? rawObj.id.trim().slice(0, 120) : '' },
        legacy: cloneDeep(raw),
      });
      mappedPreferenceCount += 1;
    });

    // ---- memory → knowledge (preserve every entry) ---------------------------
    const projectKnowledge = [];
    const memoryList = Array.isArray(project.memory) ? project.memory : [];
    const byExactKey = new Map();
    const byTitle = new Map();
    for (let index = 0; index < memoryList.length; index += 1) {
      const rawMemory = memoryList[index];
      const mem = isPlainObject(rawMemory) ? rawMemory : {};
      const memId = nonEmpty(mem.id) ? mem.id.trim() : `memory-${index + 1}`;
      const knowledgeId = expectedKnowledgeId(projectId, mem, index);
      const title = typeof mem.title === 'string' ? mem.title.trim() : '';
      const detail = typeof mem.detail === 'string' ? mem.detail.trim() : '';
      const issues = [];
      if (!title && !detail) {
        quarantine.push({ path: `projects[${index}].memory[${memoryList.indexOf(rawMemory)}]`, projectId, memoryId: memId, reason: 'memory_missing_title_and_detail', record: cloneDeep(rawMemory) });
        memoryFindings.push({ projectId, memoryId: memId, knowledgeId, title, issues: [{ code: 'quarantined_memory', message: 'Memory entry has neither title nor detail; preserved in project.memory but not mapped to knowledge.' }] });
        continue;
      }
      const seedDef = title ? SEED_DEFS[title] : null;
      let layer = 'brand';
      let origin = 'migration_v2';
      let seeded = false;
      let derivedFrom = '';
      let seedField = '';
      let approval = 'approved';
      let needsReview = false;
      let duplicateOf = '';
      let conflictsWith = '';
      if (seedDef) {
        seeded = true;
        origin = 'derived_seed';
        layer = seedDef.layer;
        derivedFrom = seedDef.derivedFrom;
        seedField = seedDef.seedField;
        let expected = '';
        try { expected = seedDef.expected(project) || ''; } catch { expected = ''; }
        const expectedN = normText(expected);
        const detailN = normText(detail);
        if (expectedN && detailN && expectedN !== detailN) {
          approval = 'pending';
          needsReview = true;
          issues.push({ code: 'seeded_memory_differs_from_project_field', field: seedDef.seedField, memoryValue: detail, projectValue: expected, message: `Seeded memory "${title}" disagrees with the current authoritative ${seedDef.seedField}; the project field is authoritative and the note is held for review.` });
        } else if (!expectedN && detailN) {
          issues.push({ code: 'seeded_memory_authoritative_field_empty', field: seedDef.seedField, message: `The authoritative ${seedDef.seedField} is empty; the seeded note is kept approved as legacy user context.` });
        }
      }
      // duplicates / same-title conflicts (any memory, seeded or user-added)
      const exactKey = `${normText(title)}|${normText(detail)}`;
      if (byExactKey.has(exactKey)) {
        const primary = byExactKey.get(exactKey);
        approval = 'pending';
        needsReview = true;
        duplicateOf = primary.knowledgeId;
        issues.push({ code: 'duplicate_memory', duplicateOf: primary.knowledgeId, message: `Exact duplicate of memory "${primary.title}" (${primary.knowledgeId}); kept for review, not used for generation.` });
      } else {
        byExactKey.set(exactKey, { knowledgeId, title });
      }
      const titleKey = normText(title);
      if (titleKey) {
        if (!byTitle.has(titleKey)) byTitle.set(titleKey, []);
        const sameTitle = byTitle.get(titleKey);
        for (const prior of sameTitle) {
          if (normText(prior.detail) !== normText(detail)) {
            approval = 'pending';
            needsReview = true;
            if (!conflictsWith) conflictsWith = prior.knowledgeId;
            issues.push({ code: 'conflicting_memory_title', conflictsWith: prior.knowledgeId, message: `Shares the title "${title}" with ${prior.knowledgeId} but has different detail; both are preserved and held for review.` });
          }
        }
        sameTitle.push({ knowledgeId, detail, title });
      }
      const record = normalizeKnowledgeRecord({
        id: knowledgeId,
        brandId,
        projectId,
        layer,
        kind: seeded && seedDef && seedDef.seedField === 'project.purpose' ? 'fact' : 'fact',
        title,
        detail,
        tags: Array.isArray(mem.tags) ? mem.tags : [],
        approval,
        approvalBasis: approval === 'approved' ? 'legacy-user-data' : '',
        visibility: 'internal',
        useInDrafts: mem.useInDrafts !== false,
        pinned: mem.pinned === true,
        origin,
        seeded,
        derivedFrom,
        seedField,
        sourceRefs: Array.isArray(mem.sourceRefs) ? mem.sourceRefs : [],
        duplicateOf,
        conflictsWith,
        needsReview,
        version: 1,
        createdAt: Number.isFinite(mem.createdAt) ? mem.createdAt : createdAt,
        updatedAt: Number.isFinite(mem.updatedAt) ? mem.updatedAt : (Number.isFinite(mem.createdAt) ? mem.createdAt : createdAt),
      }, { now, projectId, brandId });
      projectKnowledge.push(record);
      if (issues.length) memoryFindings.push({ projectId, memoryId: memId, knowledgeId, title, approval, issues });
    }
    knowledge.push(...projectKnowledge);

    // ---- posts → documents + revisions + schedules ---------------------------
    const postCount = Array.isArray(project.posts) ? project.posts.length : 0;
    const seenPostDocIds = new Set();
    for (let postIndex = 0; postIndex < postCount; postIndex += 1) {
      const post = project.posts[postIndex];
      if (!isPlainObject(post) || !nonEmpty(post.id) || typeof post.text !== 'string') {
        quarantine.push({ path: `projects[${projects.indexOf(project)}].posts[${postIndex}]`, projectId, reason: 'post_unmappable', record: cloneDeep(post) });
        continue;
      }
      const postId = post.id.trim();
      const docId = `doc-${projectId}-${postId}`;
      if (seenPostDocIds.has(docId)) {
        quarantine.push({ path: `projects[${projects.indexOf(project)}].posts[${postIndex}]`, projectId, reason: 'duplicate_post_id', record: cloneDeep(post) });
        continue;
      }
      seenPostDocIds.add(docId);
      const revId = `rev-${projectId}-${postId}-1`;
      const schedId = `sched-${projectId}-${postId}`;
      const platform = PLATFORMS[post.platform] ? post.platform : (PLATFORMS[brief.platform] ? brief.platform : 'linkedin');
      const legacyParts = Array.isArray(post.parts) && post.parts.length > 1 && post.parts.every((part) => typeof part === 'string') ? post.parts.slice() : null;
      const format = legacyParts ? 'thread' : 'post';
      const content = normalizeSocialContent({
        type: 'social',
        format,
        platform,
        text: post.text,
        parts: legacyParts ? legacyParts.map((part, i) => ({ id: `p${i + 1}`, text: part })) : undefined,
        hashtags: [],
      });
      const firstLine = String(post.text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
      const title = (firstLine || `Post ${postIndex + 1}`).slice(0, 120);
      const postCreatedAt = Number.isFinite(post.createdAt) ? post.createdAt : createdAt;
      const postUpdatedAt = Number.isFinite(post.updatedAt) ? post.updatedAt : postCreatedAt;
      const legacyStatus = LEGACY_STATUSES.includes(post.status) ? post.status : 'draft';
      const revision = normalizeContentRevision({
        id: revId,
        documentId: docId,
        parentRevisionId: null,
        revisionNumber: 1,
        title,
        content,
        createdAt: postCreatedAt,
        createdBy: 'migration_v2',
        provenance: {
          source: 'v2_post',
          legacyPostId: postId,
          legacyStatus,
          sourceDraftId: typeof post.sourceDraftId === 'string' ? post.sourceDraftId : '',
          variantKey: typeof post.variantKey === 'string' ? post.variantKey : '',
          edited: Boolean(post.edited),
          baseText: typeof post.baseText === 'string' ? post.baseText : '',
          legacyScheduledAt: Number.isFinite(post.scheduledAt) ? post.scheduledAt : null,
          legacyLastAction: typeof post.lastAction === 'string' ? post.lastAction : '',
        },
      }, { now });
      revisions.push(revision);

      const scheduledAt = Number.isFinite(post.scheduledAt) ? post.scheduledAt : null;
      const wasWebhook = post.lastAction === 'webhook';
      const distributionStatus = wasWebhook ? 'unknown' : 'not_dispatched';
      const document = normalizeContentDocument({
        id: docId,
        projectId,
        brandId,
        type: 'social',
        format,
        title,
        platform,
        activeRevisionId: revId,
        revisionIds: [revId],
        editorialStatus: 'draft',
        legacyStatus,
        legacyPostId: postId,
        usage: {
          status: legacyStatus,
          count: Number.isFinite(post.usageCount) ? post.usageCount : 0,
          lastUsedAt: Number.isFinite(post.lastUsedAt) ? post.lastUsedAt : null,
          usedCta: typeof post.usedCta === 'string' ? post.usedCta : '',
          finalText: typeof post.finalText === 'string' ? post.finalText : '',
          lastAction: typeof post.lastAction === 'string' ? post.lastAction : '',
        },
        provenance: {
          source: 'migration_v2',
          legacyPostId: postId,
          legacyStatus,
          sourceDraftId: typeof post.sourceDraftId === 'string' ? post.sourceDraftId : '',
          variantKey: typeof post.variantKey === 'string' ? post.variantKey : '',
          edited: Boolean(post.edited),
          baseText: typeof post.baseText === 'string' ? post.baseText : '',
        },
        origin: 'migration_v2',
        createdAt: postCreatedAt,
        updatedAt: postUpdatedAt,
      }, { now });
      documents.push(document);

      const schedule = normalizeSchedulePublication({
        id: schedId,
        projectId,
        brandId,
        documentId: docId,
        revisionId: revId,
        platform,
        scheduledFor: scheduledAt,
        scheduleStatus: scheduledAt !== null ? 'scheduled' : 'unscheduled',
        distributionStatus,
        distribution: {
          status: distributionStatus,
          attemptCount: wasWebhook ? 1 : 0,
          externalId: '',
          permalink: '',
          lastError: '',
          lastAttemptAt: wasWebhook ? (Number.isFinite(post.lastUsedAt) ? post.lastUsedAt : null) : null,
          updatedAt: postUpdatedAt,
        },
        legacyScheduledAt: scheduledAt,
        legacyLastAction: typeof post.lastAction === 'string' ? post.lastAction : '',
        notes: wasWebhook ? 'Legacy webhook action recorded; delivery was never confirmed, so distribution status is unknown.' : '',
        origin: 'migration_v2',
        createdAt: postCreatedAt,
        updatedAt: postUpdatedAt,
      }, { now });
      schedules.push(schedule);

      // non-destructive additions to the preserved legacy post
      if (post.legacyStatus === undefined) post.legacyStatus = post.status;
      post.documentId = docId;
    }

    // ---- round-2 project.documents → canonical documents + revisions ----------
    // project.documents (and project.writerResults / project.aiDrafts) stay untouched in
    // the project; writer results and AI drafts are legacy working arrays, not documents.
    const rawDocumentEntries = Array.isArray(project.documents) ? project.documents : [];
    for (let docIndex = 0; docIndex < rawDocumentEntries.length; docIndex += 1) {
      const rawDoc = rawDocumentEntries[docIndex];
      if (!isPlainObject(rawDoc)) {
        quarantine.push({ path: `projects[${projectIndex}].documents[${docIndex}]`, projectId, reason: 'project_document_unmappable', record: cloneDeep(rawDoc) });
        continue;
      }
      const rawDocId = nonEmpty(rawDoc.id) ? rawDoc.id.trim().slice(0, 120) : '';
      const docAllocation = allocateLegacyDocId(rawDocId, projectId, docIndex, usedDocIds);
      const docId = docAllocation.id;
      if (!docAllocation.preserved) remappedDocumentIds.push({ projectId, legacyDocumentId: rawDocId, id: docId, reason: rawDocId ? 'collision' : 'missing_id' });

      const rawRevisions = Array.isArray(rawDoc.revisions) ? rawDoc.revisions : [];
      const rawRevEntries = [];
      rawRevisions.forEach((rawRev, revIndex) => {
        if (!isPlainObject(rawRev) || !isPlainObject(rawRev.content)) {
          quarantine.push({ path: `projects[${projectIndex}].documents[${docIndex}].revisions[${revIndex}]`, projectId, legacyDocumentId: rawDocId, reason: 'document_revision_unmappable', record: cloneDeep(rawRev) });
          return;
        }
        rawRevEntries.push({ raw: rawRev, index: revIndex });
      });

      // Allocate stable revision IDs first so parentRevisionId / activeRevisionId can be re-linked.
      const revIdByLegacyId = new Map();
      rawRevEntries.forEach((entry, ordinal) => {
        const rawRevId = nonEmpty(entry.raw.id) ? entry.raw.id.trim().slice(0, 120) : '';
        const allocation = allocateLegacyRevisionId(rawRevId, docId, ordinal + 1, usedRevisionIds);
        entry.canonicalId = allocation.id;
        entry.rawId = rawRevId;
        if (!allocation.preserved) remappedRevisionIds.push({ projectId, legacyDocumentId: rawDocId, legacyRevisionId: rawRevId, id: allocation.id, reason: rawRevId ? 'collision' : 'missing_id' });
        if (rawRevId && !revIdByLegacyId.has(rawRevId)) revIdByLegacyId.set(rawRevId, allocation.id);
      });

      const legacyActiveId = nonEmpty(rawDoc.activeRevisionId) ? rawDoc.activeRevisionId.trim().slice(0, 120) : '';
      let activeEntry = rawRevEntries.find((entry) => entry.rawId && entry.rawId === legacyActiveId);
      if (!activeEntry && rawRevEntries.length) activeEntry = rawRevEntries[rawRevEntries.length - 1];
      const activeRawContent = activeEntry && isPlainObject(activeEntry.raw.content) ? activeEntry.raw.content : null;
      const activeContent = activeRawContent ? normalizeContent(activeRawContent) : null;
      const docType = PROJECT_TYPES.includes(rawDoc.type) ? rawDoc.type : (activeContent && PROJECT_TYPES.includes(activeContent.type) ? activeContent.type : (project.type === 'blog' ? 'blog' : 'website'));
      const firstRevCreatedAt = rawRevEntries.length && Number.isFinite(rawRevEntries[0].raw.createdAt) ? rawRevEntries[0].raw.createdAt : null;
      const lastRevCreatedAt = rawRevEntries.length && Number.isFinite(rawRevEntries[rawRevEntries.length - 1].raw.createdAt) ? rawRevEntries[rawRevEntries.length - 1].raw.createdAt : null;
      const docCreatedAt = Number.isFinite(rawDoc.createdAt) ? rawDoc.createdAt : (firstRevCreatedAt !== null ? firstRevCreatedAt : createdAt);
      const docUpdatedAt = Number.isFinite(rawDoc.updatedAt) ? rawDoc.updatedAt : (lastRevCreatedAt !== null ? lastRevCreatedAt : docCreatedAt);

      const projectRevisions = [];
      const mappedRevIds = [];
      rawRevEntries.forEach((entry, ordinal) => {
        const rawRev = entry.raw;
        const rawRevId = entry.rawId;
        const content = normalizeContent(rawRev.content);
        const rawRevTitle = typeof rawRev.title === 'string' && rawRev.title.trim() ? rawRev.title.trim().slice(0, 400) : '';
        const rawDocTitle = typeof rawDoc.title === 'string' && rawDoc.title.trim() ? rawDoc.title.trim().slice(0, 400) : '';
        const title = rawRevTitle || content.title || rawDocTitle || 'Untitled';
        const rawGeneratedBy = isPlainObject(rawRev.generatedBy) ? rawRev.generatedBy : {};
        const runId = nonEmpty(rawRev.runId) ? rawRev.runId.trim() : (nonEmpty(rawGeneratedBy.runId) ? rawGeneratedBy.runId.trim() : '');
        const provider = nonEmpty(rawRev.provider) ? rawRev.provider.trim() : (nonEmpty(rawGeneratedBy.provider) ? rawGeneratedBy.provider.trim() : '');
        const model = nonEmpty(rawRev.model) ? rawRev.model.trim() : (nonEmpty(rawGeneratedBy.model) ? rawGeneratedBy.model.trim() : '');
        const createdBy = nonEmpty(rawRev.createdBy) ? rawRev.createdBy.trim() : (nonEmpty(rawGeneratedBy.agentId) ? rawGeneratedBy.agentId.trim() : 'migration_v2');
        const revCreatedAt = Number.isFinite(rawRev.createdAt) ? rawRev.createdAt : docCreatedAt;
        const rawParentId = nonEmpty(rawRev.parentRevisionId) ? rawRev.parentRevisionId.trim().slice(0, 120) : '';
        const parentRevisionId = rawParentId && revIdByLegacyId.has(rawParentId) ? revIdByLegacyId.get(rawParentId) : null;
        const customFields = customFieldsFrom(rawRev, ROUND2_REV_KNOWN_KEYS);
        const sourceRefs = refStrings(rawRev.sourceRefs ?? rawRev.refs ?? rawRev.citations);
        const warningsArr = warningStrings(rawRev.warnings);
        const provenance = {
          source: 'v2_project_document',
          legacyDocumentId: rawDocId,
          legacyDocumentIndex: docIndex,
          legacyRevisionId: rawRevId,
          legacyRevisionIndex: entry.index,
          legacyRevisionNumber: ordinal + 1,
          legacyParentRevisionId: rawParentId || null,
          legacyText: typeof rawRev.text === 'string' ? rawRev.text : null,
          legacyContent: cloneDeep(rawRev.content),
          legacyTitle: typeof rawRev.title === 'string' ? rawRev.title : null,
          legacyWarnings: Array.isArray(rawRev.warnings) ? cloneDeep(rawRev.warnings) : null,
          legacySourceRefs: rawRev.sourceRefs !== undefined ? cloneDeep(rawRev.sourceRefs) : (rawRev.refs !== undefined ? cloneDeep(rawRev.refs) : (rawRev.citations !== undefined ? cloneDeep(rawRev.citations) : null)),
          legacyClaims: rawRev.claims !== undefined ? cloneDeep(rawRev.claims) : null,
          legacyFindings: rawRev.findings !== undefined ? cloneDeep(rawRev.findings) : null,
          legacyContext: rawRev.context !== undefined ? cloneDeep(rawRev.context) : null,
          legacyValidation: rawRev.validation !== undefined ? cloneDeep(rawRev.validation) : null,
          legacyGeneratedBy: rawRev.generatedBy !== undefined ? cloneDeep(rawRev.generatedBy) : null,
          legacyStatus: rawDoc.status !== undefined ? rawDoc.status : null,
          legacyEditorialStatus: rawDoc.editorialStatus !== undefined ? rawDoc.editorialStatus : null,
          legacyUsageStatus: rawDoc.usageStatus !== undefined ? rawDoc.usageStatus : null,
          legacyActiveRevisionId: legacyActiveId || null,
          customFields,
        };
        const revision = normalizeContentRevision({
          id: entry.canonicalId,
          documentId: docId,
          parentRevisionId,
          revisionNumber: ordinal + 1,
          title,
          content,
          createdAt: revCreatedAt,
          createdBy,
          runId: runId || null,
          provider: provider || null,
          model: model || null,
          promptVersion: nonEmpty(rawRev.promptVersion) ? rawRev.promptVersion.trim() : null,
          registryVersion: nonEmpty(rawRev.registryVersion) ? rawRev.registryVersion.trim() : null,
          contextManifestId: nonEmpty(rawRev.contextManifestId) ? rawRev.contextManifestId.trim() : null,
          warnings: warningsArr,
          sourceRefs,
          provenance,
        }, { now });
        projectRevisions.push(revision);
        mappedRevIds.push(entry.canonicalId);
      });

      const rawEditorialStatus = EDITORIAL_STATUSES.includes(rawDoc.editorialStatus)
        ? rawDoc.editorialStatus
        : (EDITORIAL_STATUSES.includes(rawDoc.status) ? rawDoc.status : 'draft');
      // Round-2 editorial status is preserved from the client (draft / in_review / approved);
      // nothing is promoted or auto-approved. The default only applies when neither field is a
      // known editorial state.
      const rawLegacyStatus = LEGACY_STATUSES.includes(rawDoc.legacyStatus) ? rawDoc.legacyStatus : null;
      const rawUsageObj = isPlainObject(rawDoc.usage) ? rawDoc.usage : {};
      const rawUsageStatus = nonEmpty(rawDoc.usageStatus)
        ? rawDoc.usageStatus.trim().slice(0, 40)
        : (nonEmpty(rawUsageObj.status) ? rawUsageObj.status.trim().slice(0, 40) : 'unused');
      const docTitle = (typeof rawDoc.title === 'string' && rawDoc.title.trim() ? rawDoc.title.trim().slice(0, 400) : '')
        || (activeEntry ? (nonEmpty(activeEntry.raw.title) ? activeEntry.raw.title.trim().slice(0, 400) : (activeContent && activeContent.title ? activeContent.title : '')) : '')
        || 'Untitled';
      const activeRevisionId = activeEntry ? activeEntry.canonicalId : '';
      const customFields = customFieldsFrom(rawDoc, ROUND2_DOC_KNOWN_KEYS);
      const legacyRevisionIds = rawRevisions.map((rev) => (isPlainObject(rev) && nonEmpty(rev.id) ? rev.id.trim().slice(0, 120) : ''));
      const docProvenance = {
        source: 'v2_project_document',
        legacyDocumentId: rawDocId,
        legacyDocumentIndex: docIndex,
        legacyStatus: rawDoc.status !== undefined ? rawDoc.status : null,
        legacyEditorialStatus: rawDoc.editorialStatus !== undefined ? rawDoc.editorialStatus : null,
        legacyUsageStatus: rawDoc.usageStatus !== undefined ? rawDoc.usageStatus : null,
        legacyTitle: typeof rawDoc.title === 'string' ? rawDoc.title : null,
        legacyType: rawDoc.type !== undefined ? rawDoc.type : null,
        legacyFormat: rawDoc.format !== undefined ? rawDoc.format : null,
        legacyActiveRevisionId: legacyActiveId || null,
        legacyRevisionIds,
        legacyCreatedAt: rawDoc.createdAt !== undefined ? rawDoc.createdAt : null,
        legacyUpdatedAt: rawDoc.updatedAt !== undefined ? rawDoc.updatedAt : null,
        customFields,
      };
      const legacyDoc = {
        source: 'v2_project_document',
        documentId: rawDocId,
        index: docIndex,
        status: rawDoc.status ?? null,
        editorialStatus: rawDoc.editorialStatus ?? null,
        usageStatus: rawDoc.usageStatus ?? null,
        title: typeof rawDoc.title === 'string' ? rawDoc.title : null,
        type: rawDoc.type ?? null,
        format: rawDoc.format ?? null,
        createdAt: rawDoc.createdAt ?? null,
        updatedAt: rawDoc.updatedAt ?? null,
        activeRevisionId: legacyActiveId || null,
        revisionIds: legacyRevisionIds,
        customFields: cloneDeep(customFields),
      };
      const document = normalizeContentDocument({
        id: docId,
        projectId,
        brandId,
        type: docType,
        format: nonEmpty(rawDoc.format) ? rawDoc.format.trim().slice(0, 30) : (activeContent && nonEmpty(activeContent.format) ? activeContent.format : (docType === 'blog' ? 'article' : docType === 'website' ? 'page' : 'post')),
        title: docTitle,
        platform: null,
        activeRevisionId,
        revisionIds: mappedRevIds,
        editorialStatus: rawEditorialStatus,
        legacyStatus: rawLegacyStatus,
        usage: {
          status: LEGACY_STATUSES.includes(rawUsageStatus) ? rawUsageStatus : '',
          usageStatus: rawUsageStatus,
          count: rawUsageObj.count ?? rawDoc.usageCount ?? 0,
          lastUsedAt: rawUsageObj.lastUsedAt ?? rawDoc.lastUsedAt ?? null,
          usedCta: rawUsageObj.usedCta ?? rawDoc.usedCta ?? '',
          finalText: rawUsageObj.finalText ?? rawDoc.finalText ?? '',
          lastAction: rawUsageObj.lastAction ?? rawDoc.lastAction ?? '',
        },
        usageStatus: rawUsageStatus,
        provenance: docProvenance,
        origin: 'migration_v2',
        tags: rawDoc.tags,
        archivedAt: Number.isFinite(rawDoc.archivedAt) ? rawDoc.archivedAt : null,
        createdAt: docCreatedAt,
        updatedAt: docUpdatedAt,
      }, { now });
      const canonicalDocument = {
        ...document,
        ...customFields,
        provenance: docProvenance,
        legacy: legacyDoc,
        legacyDocumentId: rawDocId,
        legacyStatus: rawLegacyStatus,
        usageStatus: rawUsageStatus,
      };
      documents.push(canonicalDocument);
      if (projectRevisions.length) revisions.push(...projectRevisions);
      else {
        legacyDocumentsWithoutRevisions.push(docId);
        warnings.push({ code: 'legacy_document_without_revisions', message: `Round-2 project document "${rawDocId || docId}" had no usable revisions; the document metadata was preserved with no revisions.`, projectId, documentId: docId });
      }
    }
  }

  // Brand workspaces list every author/audience of their own projects only — profiles are
  // project-scoped and never shared across brands/workspaces.
  for (const workspace of brandWorkspaces) {
    const projectIds = Array.isArray(workspace.projectIds) ? workspace.projectIds : [];
    workspace.authorIds = authors.filter((item) => projectIds.includes(item.projectId)).map((item) => item.id);
    workspace.audienceIds = audiences.filter((item) => projectIds.includes(item.projectId)).map((item) => item.id);
  }

  const writerResultsPreserved = projects.reduce((sum, project) => sum + (Array.isArray(project.writerResults) ? project.writerResults.length : 0), 0);
  const aiDraftsPreserved = projects.reduce((sum, project) => sum + (Array.isArray(project.aiDrafts) ? project.aiDrafts.length : 0), 0);
  if (remappedAuthorIds.length || remappedAudienceIds.length) {
    warnings.push({ code: 'profile_ids_remapped', message: `${remappedAuthorIds.length} author and ${remappedAudienceIds.length} audience id(s) were re-scoped because a provided id was missing or duplicated; raw project authors/audiences are unchanged and legacy ids are kept on the canonical profiles (legacyAuthorId/legacyAudienceId).` });
  }
  if (remappedDocumentIds.length) {
    warnings.push({ code: 'document_ids_remapped', message: `${remappedDocumentIds.length} round-2 project document id(s) were missing or collided with a post-derived/other document id and were re-scoped; raw project.documents are unchanged and legacy ids are kept in provenance.legacyDocumentId.` });
  }
  if (remappedRevisionIds.length) {
    warnings.push({ code: 'revision_ids_remapped', message: `${remappedRevisionIds.length} round-2 revision id(s) were missing or collided and were re-scoped; legacy ids are kept in provenance.legacyRevisionId.` });
  }
  if (writerResultsPreserved || aiDraftsPreserved) {
    warnings.push({ code: 'working_arrays_preserved', message: `project.writerResults (${writerResultsPreserved}) and project.aiDrafts (${aiDraftsPreserved}) were preserved as legacy working arrays only; they were not turned into canonical documents or revisions and are never auto-approved.` });
  }

  // ---- result state + hashes ---------------------------------------------------
  const baseState = {
    ...original,
    version: STORE_VERSION,
    schemaVersion: SCHEMA_VERSION,
    activeProjectId: projects.some((p) => p.id === original.activeProjectId) ? original.activeProjectId : (projects[0]?.id || ''),
    page: typeof original.page === 'string' ? original.page : 'overview',
    projects,
    userProfiles,
    brandWorkspaces,
    authors,
    audiences,
    knowledge,
    examples,
    preferences,
    sources: Array.isArray(original.sources) ? original.sources : [],
    documents,
    revisions,
    schedules,
    runs: Array.isArray(original.runs) ? original.runs : [],
    feedback: Array.isArray(original.feedback) ? original.feedback : [],
    contextManifests: Array.isArray(original.contextManifests) ? original.contextManifests : [],
  };
  const sourceHash = hashObject(original);
  const resultHash = hashObject(baseState);

  const postDocumentsCount = documents.filter((doc) => !(isPlainObject(doc.provenance) && doc.provenance.source === 'v2_project_document')).length;
  const projectDocumentsCount = documents.filter((doc) => isPlainObject(doc.provenance) && doc.provenance.source === 'v2_project_document').length;
  const projectDocumentRevisionsCount = revisions.filter((revision) => isPlainObject(revision.provenance) && revision.provenance.source === 'v2_project_document').length;

  const counts = {
    projects: projects.length,
    postsPreserved: projects.reduce((sum, project) => sum + (Array.isArray(project.posts) ? project.posts.length : 0), 0),
    draftsPreserved: projects.reduce((sum, project) => sum + (Array.isArray(project.drafts) ? project.drafts.length : 0), 0),
    memoryPreserved: projects.reduce((sum, project) => sum + (Array.isArray(project.memory) ? project.memory.length : 0), 0),
    brandWorkspaces: brandWorkspaces.length,
    authors: authors.length,
    audiences: audiences.length,
    userProfiles: userProfiles.length,
    knowledge: knowledge.length,
    examples: examples.length,
    preferences: preferences.length,
    projectExamples: mappedExampleCount,
    projectPreferences: mappedPreferenceCount,
    sources: baseState.sources.length,
    documents: documents.length,
    revisions: revisions.length,
    schedules: schedules.length,
    postDocuments: postDocumentsCount,
    projectDocuments: projectDocumentsCount,
    projectDocumentRevisions: projectDocumentRevisionsCount,
    writerResultsPreserved,
    aiDraftsPreserved,
    memoryFindings: memoryFindings.length,
    quarantined: quarantine.length,
    postsWithDocuments: postDocumentsCount,
  };
  if (explicitBrandAssociation && brandWorkspaces.length < projects.length) {
    warnings.push({ code: 'explicit_brand_association', message: `brandId option associated ${projects.length} project(s) with ${brandWorkspaces.length} brand workspace(s); projects are never auto-merged without this option.` });
  }
  if (quarantine.length) warnings.push({ code: 'records_quarantined', message: `${quarantine.length} record(s) could not be mapped canonically and were preserved in migrationQuarantine and the original collections.` });

  const result = {
    ...baseState,
    migrationMeta: {
      migrationId: `mig-${sourceHash.slice(0, 12)}`,
      fromVersion: 2,
      toVersion: 3,
      schemaVersion: SCHEMA_VERSION,
      engine: 'shared/migrations.mjs',
      engineVersion: MIGRATION_ENGINE_VERSION,
      startedAt: timestamp,
      completedAt: timestamp,
      migratedAt: now,
      counts,
      sourceHash,
      resultHash,
      decisions: {
        brandAssociation: explicitBrandAssociation ? 'explicit brandId option (some projects may share a workspace)' : 'one BrandWorkspace per project; projects are never auto-merged',
        explicitBrandAssociation,
        authorName: options.authorName || '',
        documentsFromPosts: true,
        draftsBecomeDocuments: false,
        editorialStatusForMigratedDocuments: 'post-derived documents start as draft; round-2 project.documents keep the editorialStatus/status stored by the client (draft|in_review|approved) and are never auto-promoted',
        editorialStatusForPostDerivedDocuments: 'draft',
        editorialStatusForProjectDocuments: 'preserved from project.documents editorialStatus/status; falls back to draft only if neither is a known editorial state',
        projectDocuments: 'project.documents are mapped to canonical documents + immutable revisions; provided ids are preserved when globally unique, collisions get deterministic doc-<projectId>-legacy-<...> / rev-<docId>-<n> ids and legacy ids are kept in provenance; raw project.documents stay in the project',
        projectDocumentRevisions: 'revision content/text/title/parent/active links/source refs/run/provider/model/warnings/claims/findings/context/validation/generatedBy are mapped or kept in revision.provenance (legacyContent, legacyText, legacyClaims, …); raw text is not replaced by derived markdown',
        projectDocumentUsage: 'usageStatus is preserved verbatim as document.usageStatus and document.usage.usageStatus; document.usage.status holds only legacy draft|ready|used when the value is one of those, otherwise empty; raw status/editorialStatus/usageStatus are also in document.legacy and document.provenance',
        workingArrays: 'project.writerResults and project.aiDrafts are preserved unchanged in the project as legacy working arrays only; they are NOT mapped to canonical documents/revisions and are never auto-approved',
        userProfile: 'top-level store.userProfile (global round-9 User Intelligence Profile) maps into canonical userProfiles[0]: id = raw id → options.userId → "user-local", displayName fallback "Local user" (or options.userName), all optional profile fields preserved/capped, privacyClassification "local"; raw store.userProfile is preserved unchanged at the top level and as canonical userProfiles[0].legacy (+ provenance). Absent/null → the existing default "Local user" profile',
        examples: 'project.examples ({title,text}) are mapped to canonical top-level examples[] as approval:"approved", approvalBasis:"legacy-user-data", visibility:"internal", scoped to project/brand, origin:"migration_v2", with deterministic ids (pref/examples preserve a provided unique id); raw project.examples stay in the project; any pre-existing top-level examples[] are kept first',
        preferences: 'project.preferences ({rule} or string) are mapped to canonical top-level WritingPreference records: scope:"project", status:"approved", source:"legacy_v2", approvalBasis:"legacy-user-data", confidence:1, approvedAt=migration time, history recorded; kind is "avoid" only for an explicit "Avoid:" prefix, otherwise "prefer" (no implicit tone/format setting override); raw project.preferences stay in the project; any pre-existing top-level preferences[] are kept first',
        sources: 'no source is invented. A pre-existing top-level sources[] is preserved verbatim; project-level legacy research findings are not promoted to sources',
        profiles: 'project.authors / project.audiences are mapped to canonical authors/audiences scoped to their project when the arrays contain at least one object; otherwise one default profile is derived (author from project.style, audience stub from brief.audience). Raw arrays stay in the project; canonical profiles keep legacyAuthorId/legacyAudienceId + legacy raw snapshot',
        profileSelection: 'project.authorId / project.audienceId = mapped id of activeAuthorId / activeAudienceId (matched through legacy ids) or the first mapped profile / default-derived profile; activeAuthorId/activeAudienceId are rewritten only when a non-empty legacy id had to be re-scoped; empty/absent active ids are left as stored',
        profileIds: 'provided author/audience ids are preserved when globally unique; missing or duplicated ids get deterministic project-scoped ids (author-<projectId>-<raw|index>, audience-<projectId>-<raw|index>); default-derived ids stay author-<projectId>/audience-<projectId> when free',
        legacyUsagePreservedAs: 'legacyStatus + usage',
        legacyPostsPreserved: true,
        legacyDocumentsWithoutRevisions,
        memoryApprovalBasis: 'legacy-user-data',
        seededMemoryOrigin: 'derived_seed',
        scheduling: 'scheduledAt → scheduled/unscheduled; lastAction=webhook → distribution unknown, otherwise not_dispatched',
        sourceRefsMigrated: false,
      },
      memoryFindings,
      warnings,
      backup: { included: options.embedBackup !== false, key: MIGRATION_BACKUP_KEY },
      quarantine: { key: MIGRATION_QUARANTINE_KEY, count: quarantine.length },
    },
    migrationQuarantine: { count: quarantine.length, records: quarantine },
    migrationBackup: options.embedBackup === false
      ? { kind: 'none', reason: 'embedBackup:false', capturedAt: timestamp, fromVersion: 2, sourceHash }
      : { kind: 'v2_snapshot', fromVersion: 2, capturedAt: timestamp, sourceHash, store: cloneDeep(original) },
  };
  return result;
}

/* -------------------------------------------------------------------------- */
/* validation                                                                 */
/* -------------------------------------------------------------------------- */

function deepEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function countActual(store) {
  const projects = Array.isArray(store.projects) ? store.projects : [];
  const projectDocs = Array.isArray(store.documents) ? store.documents.filter(isPlainObject) : [];
  const projectRevs = Array.isArray(store.revisions) ? store.revisions.filter(isPlainObject) : [];
  const isLegacyProjectDocument = (item) => isPlainObject(item.provenance) && item.provenance.source === 'v2_project_document';
  return {
    projects: projects.length,
    postsPreserved: projects.reduce((sum, p) => sum + (Array.isArray(p.posts) ? p.posts.length : 0), 0),
    draftsPreserved: projects.reduce((sum, p) => sum + (Array.isArray(p.drafts) ? p.drafts.length : 0), 0),
    memoryPreserved: projects.reduce((sum, p) => sum + (Array.isArray(p.memory) ? p.memory.length : 0), 0),
    brandWorkspaces: Array.isArray(store.brandWorkspaces) ? store.brandWorkspaces.length : 0,
    authors: Array.isArray(store.authors) ? store.authors.length : 0,
    audiences: Array.isArray(store.audiences) ? store.audiences.length : 0,
    userProfiles: Array.isArray(store.userProfiles) ? store.userProfiles.length : 0,
    knowledge: Array.isArray(store.knowledge) ? store.knowledge.length : 0,
    examples: Array.isArray(store.examples) ? store.examples.length : 0,
    preferences: Array.isArray(store.preferences) ? store.preferences.length : 0,
    projectExamples: Array.isArray(store.examples)
      ? store.examples.filter((item) => isPlainObject(item) && isPlainObject(item.provenance) && item.provenance.source === 'project.examples').length
      : 0,
    projectPreferences: Array.isArray(store.preferences)
      ? store.preferences.filter((item) => isPlainObject(item) && item.source === 'legacy_v2').length
      : 0,
    sources: Array.isArray(store.sources) ? store.sources.length : 0,
    documents: Array.isArray(store.documents) ? store.documents.length : 0,
    revisions: Array.isArray(store.revisions) ? store.revisions.length : 0,
    schedules: Array.isArray(store.schedules) ? store.schedules.length : 0,
    postDocuments: projectDocs.filter((item) => !isLegacyProjectDocument(item)).length,
    projectDocuments: projectDocs.filter(isLegacyProjectDocument).length,
    projectDocumentRevisions: projectRevs.filter(isLegacyProjectDocument).length,
    writerResultsPreserved: projects.reduce((sum, p) => sum + (isPlainObject(p) && Array.isArray(p.writerResults) ? p.writerResults.length : 0), 0),
    aiDraftsPreserved: projects.reduce((sum, p) => sum + (isPlainObject(p) && Array.isArray(p.aiDrafts) ? p.aiDrafts.length : 0), 0),
  };
}

function semanticState(store) {
  const copy = cloneDeep(store);
  delete copy[MIGRATION_META_KEY];
  delete copy[MIGRATION_BACKUP_KEY];
  delete copy[MIGRATION_QUARANTINE_KEY];
  return copy;
}

/**
 * authorId / audienceId / activeAuthorId / activeAudienceId may legitimately be rewritten
 * to the canonical selected profile id (e.g. when a provided profile id was duplicated and
 * therefore re-scoped). Only that exact canonical selection is allowed; any other change is
 * still reported as a preservation failure.
 */
function isAllowedSelectionRemap(field, newValue, target, migrated) {
  if (!['authorId', 'activeAuthorId', 'audienceId', 'activeAudienceId'].includes(field)) return false;
  const isAuthor = field === 'authorId' || field === 'activeAuthorId';
  const selected = isAuthor ? target.authorId : target.audienceId;
  const collection = isAuthor ? migrated.authors : migrated.audiences;
  return newValue === selected
    && Array.isArray(collection)
    && collection.some((item) => isPlainObject(item) && item.id === selected && item.projectId === target.id);
}

/**
 * Verify a migration result against the original v2 store (when supplied) and its own
 * metadata. Checks field-by-field preservation, counts, hashes, backup integrity,
 * document/revision links and knowledge coverage. Does not mutate anything.
 *
 * Signatures:
 *   validateMigration(migrated)            // original is taken from migrationBackup.store
 *   validateMigration(original, migrated)
 *
 * A `resultHash` mismatch is a warning (e.g. the store was edited after migration) unless
 * `options.strictHash` is true. All structural/preservation failures are errors.
 *
 * @returns {{valid:boolean, errors:object[], warnings:object[], counts:object, hashes:object, summary:string}}
 */
export function validateMigration(originalOrMigrated, maybeMigrated, options = {}) {
  const errors = [];
  const warnings = [];
  let original;
  let migrated;
  if (maybeMigrated === undefined) {
    migrated = originalOrMigrated;
    original = isPlainObject(migrated) && isPlainObject(migrated.migrationBackup) ? migrated.migrationBackup.store : null;
  } else {
    original = originalOrMigrated;
    migrated = maybeMigrated;
  }
  const err = (code, message, extra) => errors.push({ code, message, ...(extra || {}) });
  const warn = (code, message, extra) => warnings.push({ code, message, ...(extra || {}) });
  if (!isPlainObject(migrated)) {
    return { valid: false, errors: [{ code: 'invalid_migrated_store', message: 'Migrated store is not an object' }], warnings, counts: {}, hashes: {}, summary: 'invalid input' };
  }
  if (migrated.version !== 3 || migrated.schemaVersion !== SCHEMA_VERSION) err('not_v3', `Expected version 3 / schemaVersion ${SCHEMA_VERSION}; got ${String(migrated.version)} / ${String(migrated.schemaVersion)}`);
  const meta = isPlainObject(migrated.migrationMeta) ? migrated.migrationMeta : null;
  if (!meta) err('missing_migration_meta', 'migrationMeta is missing');
  else {
    if (meta.fromVersion !== 2) err('invalid_from_version', `migrationMeta.fromVersion is ${String(meta.fromVersion)}; expected 2`);
    if (meta.toVersion !== 3) err('invalid_to_version', `migrationMeta.toVersion is ${String(meta.toVersion)}; expected 3`);
    if (!meta.startedAt || !meta.completedAt) err('missing_migration_timestamps', 'migrationMeta.startedAt/completedAt are required');
  }
  if (!Array.isArray(migrated.projects)) {
    err('missing_projects', 'migrated.projects must be an array');
    return { valid: false, errors, warnings, counts: {}, hashes: {}, summary: 'invalid migrated store' };
  }

  // ---- original preservation --------------------------------------------------
  let backupMatches = null;
  if (isPlainObject(original)) {
    if (original.version !== 2) warn('original_not_v2', `Original store version is ${String(original.version)} (expected 2); preservation checks still run.`);
    if (meta) {
      const expectedSourceHash = hashObject(original);
      if (meta.sourceHash !== expectedSourceHash) err('source_hash_mismatch', 'migrationMeta.sourceHash does not match the supplied original store');
    }
    if (Array.isArray(original.projects)) {
      if (original.projects.length !== migrated.projects.length) err('project_count_changed', `Original had ${original.projects.length} projects; migrated has ${migrated.projects.length}`);
      for (const origProject of original.projects) {
        if (!isPlainObject(origProject)) continue;
        const target = migrated.projects.find((p) => isPlainObject(p) && p.id === origProject.id);
        if (!target) { err('project_missing', `Project "${String(origProject.id)}" is missing from the migrated store`); continue; }
        for (const key of Object.keys(origProject)) {
          if (key === 'posts') {
            const origPosts = Array.isArray(origProject.posts) ? origProject.posts : [];
            const targetPosts = Array.isArray(target.posts) ? target.posts : [];
            if (origPosts.length !== targetPosts.length) { err('posts_count_changed', `Project "${origProject.id}" post count changed (${origPosts.length} → ${targetPosts.length})`); continue; }
            origPosts.forEach((origPost, index) => {
              const targetPost = targetPosts[index];
              if (!isPlainObject(origPost)) return;
              if (!isPlainObject(targetPost)) { err('post_type_changed', `Project "${origProject.id}" post[${index}] is no longer an object`); return; }
              for (const postKey of Object.keys(origPost)) {
                if (!deepEqual(origPost[postKey], targetPost[postKey])) err('post_field_changed', `Project "${origProject.id}" post "${String(origPost.id)}" field "${postKey}" changed`, { projectId: origProject.id, postId: origPost.id, field: postKey });
              }
            });
          } else if (!deepEqual(origProject[key], target[key])) {
            if (isAllowedSelectionRemap(key, target[key], target, migrated)) continue;
            err('project_field_changed', `Project "${origProject.id}" field "${key}" was not preserved verbatim`, { projectId: origProject.id, field: key });
          }
        }
      }
    }
    for (const key of Object.keys(original)) {
      if (['version', 'projects'].includes(key)) continue;
      if (['sources', 'examples', 'preferences'].includes(key) && Array.isArray(original[key])) {
        // These top-level collections may grow with migrated project-level records; every
        // pre-existing entry must still be present, in order, unchanged.
        const origArr = original[key];
        const targetArr = Array.isArray(migrated[key]) ? migrated[key] : [];
        if (targetArr.length < origArr.length || !origArr.every((item, index) => deepEqual(item, targetArr[index]))) {
          err('top_level_field_changed', `Top-level field "${key}" did not preserve its existing entries`, { field: key });
        }
        continue;
      }
      if (!deepEqual(original[key], migrated[key])) err('top_level_field_changed', `Top-level field "${key}" was not preserved`, { field: key });
    }
    if (isPlainObject(migrated.migrationBackup) && migrated.migrationBackup.kind === 'v2_snapshot') {
      backupMatches = deepEqual(migrated.migrationBackup.store, original);
      if (!backupMatches) err('backup_mismatch', 'migrationBackup.store is not a faithful copy of the original v2 store');
    } else if (meta && meta.backup && meta.backup.included !== false) {
      err('backup_missing', 'migrationBackup.store is missing although migrationMeta.backup.included is not false');
    }
  } else if (meta && meta.backup && meta.backup.included !== false) {
    warn('original_unavailable', 'Original v2 store was not supplied and no v2 backup exists; preservation against the original could not be verified.');
  }

  // ---- round-9 global User Intelligence Profile ---------------------------------
  // Raw top-level `userProfile` preservation is already covered by the top-level loop
  // above (the original key is spread through unchanged). Here we verify the canonical
  // userProfiles[0] mapping against the raw profile: id/displayName/optional fields,
  // local privacy, and the full `legacy` raw snapshot.
  const migratedUserProfiles = Array.isArray(migrated.userProfiles) ? migrated.userProfiles : [];
  const primaryUserProfile = isPlainObject(migratedUserProfiles[0]) ? migratedUserProfiles[0] : null;
  if (!primaryUserProfile) {
    err('user_profile_missing', 'migrated.userProfiles[0] is missing');
  } else {
    if (!nonEmpty(primaryUserProfile.id)) err('user_profile_missing_id', 'migrated.userProfiles[0].id is required');
    if (primaryUserProfile.privacyClassification !== 'local') {
      err('invalid_privacy_classification', `migrated.userProfiles[0].privacyClassification must be "local"; got ${String(primaryUserProfile.privacyClassification)}`);
    }
    const rawStoredProfile = isPlainObject(migrated.userProfile) ? migrated.userProfile : null;
    if (rawStoredProfile) {
      if (!isPlainObject(primaryUserProfile.legacy)) {
        err('user_profile_legacy_missing', 'migrated.userProfiles[0].legacy is missing although the raw top-level userProfile exists');
      } else if (!deepEqual(primaryUserProfile.legacy, rawStoredProfile)) {
        err('user_profile_legacy_mismatch', 'migrated.userProfiles[0].legacy is not a faithful copy of the raw top-level userProfile');
      }
      const rawId = nonEmpty(rawStoredProfile.id) ? String(rawStoredProfile.id).trim() : '';
      if (rawId && primaryUserProfile.id !== rawId) {
        err('user_profile_id_mismatch', `migrated.userProfiles[0].id "${String(primaryUserProfile.id)}" differs from the raw userProfile id "${rawId}"`);
      }
      const rawDisplayName = nonEmpty(rawStoredProfile.displayName)
        ? rawStoredProfile.displayName
        : (nonEmpty(rawStoredProfile.name) ? rawStoredProfile.name : '');
      if (rawDisplayName) {
        const expectedDisplayName = String(rawDisplayName).trim().slice(0, USER_PROFILE_FIELD_LIMITS.displayName);
        if (primaryUserProfile.displayName !== expectedDisplayName) {
          err('user_profile_field_mismatch', 'migrated.userProfiles[0].displayName does not match the raw userProfile', { field: 'displayName' });
        }
      } else if (!nonEmpty(primaryUserProfile.displayName)) {
        err('user_profile_field_mismatch', 'migrated.userProfiles[0].displayName must fall back to a non-empty label', { field: 'displayName' });
      }
      for (const field of Object.keys(USER_PROFILE_FIELD_LIMITS)) {
        if (field === 'displayName') continue;
        const rawValue = rawStoredProfile[field];
        const expected = typeof rawValue === 'string' ? rawValue.trim().slice(0, USER_PROFILE_FIELD_LIMITS[field]) : '';
        if ((primaryUserProfile[field] ?? '') !== expected) {
          err('user_profile_field_mismatch', `migrated.userProfiles[0].${field} does not preserve the raw userProfile field`, { field });
        }
      }
    }
  }

  // ---- counts + hashes ---------------------------------------------------------
  const actual = countActual(migrated);
  if (meta && isPlainObject(meta.counts)) {
    for (const key of Object.keys(actual)) {
      if (meta.counts[key] !== actual[key]) err('count_mismatch', `migrationMeta.counts.${key}=${String(meta.counts[key])} but actual is ${actual[key]}`, { field: key });
    }
  }
  const recomputedResultHash = hashObject(semanticState(migrated));
  const storedResultHash = meta ? meta.resultHash : undefined;
  if (meta && storedResultHash !== recomputedResultHash) {
    if (options.strictHash === true) err('result_hash_mismatch', 'migrationMeta.resultHash does not match the current store state');
    else warn('result_changed_after_migration', 'migrationMeta.resultHash differs from the current state (the store was probably edited after migration).');
  }
  const hashes = {
    sourceHash: meta ? meta.sourceHash : '',
    suppliedSourceHash: isPlainObject(original) ? hashObject(original) : '',
    resultHash: storedResultHash || '',
    recomputedResultHash,
    backupMatchesSource: backupMatches,
  };
  const quarantineCount = isPlainObject(migrated.migrationQuarantine) && Array.isArray(migrated.migrationQuarantine.records)
    ? migrated.migrationQuarantine.records.length
    : 0;
  if (meta && isPlainObject(meta.counts) && meta.counts.quarantined !== undefined && meta.counts.quarantined !== quarantineCount) {
    err('count_mismatch', `migrationMeta.counts.quarantined=${String(meta.counts.quarantined)} but migrationQuarantine has ${quarantineCount} record(s)`, { field: 'quarantined' });
  }

  // ---- brand association -------------------------------------------------------
  const explicit = meta && meta.decisions && meta.decisions.explicitBrandAssociation === true;
  const brandIdToProjects = new Map();
  for (const project of migrated.projects) {
    if (!isPlainObject(project)) { err('invalid_project', 'A migrated project is not an object'); continue; }
    if (!nonEmpty(project.id)) err('project_missing_id', 'A migrated project has no id');
    if (!nonEmpty(project.brandId)) { err('project_missing_brand_id', `Project "${String(project.id)}" has no brandId`); continue; }
    if (!brandIdToProjects.has(project.brandId)) brandIdToProjects.set(project.brandId, []);
    brandIdToProjects.get(project.brandId).push(project.id);
  }
  if (!explicit) {
    for (const [brandId, projectIds] of brandIdToProjects) {
      if (projectIds.length > 1) err('projects_auto_merged', `Projects ${projectIds.join(', ')} share brand "${brandId}" without an explicit brandId option`, { brandId, projectIds });
    }
  }
  for (const [brandId, projectIds] of brandIdToProjects) {
    const workspace = (migrated.brandWorkspaces || []).find((item) => isPlainObject(item) && item.id === brandId);
    if (!workspace) err('brand_workspace_missing', `No BrandWorkspace exists for brand "${brandId}"`);
    else for (const projectId of projectIds) if (!Array.isArray(workspace.projectIds) || !workspace.projectIds.includes(projectId)) warn('brand_workspace_project_not_listed', `BrandWorkspace "${brandId}" does not list project "${projectId}" in projectIds`);
  }
  for (const workspace of migrated.brandWorkspaces || []) {
    if (!workspace || !Array.isArray(workspace.projectIds) || !workspace.projectIds.length) err('empty_brand_workspace', `BrandWorkspace "${String(workspace && workspace.id)}" lists no projects`);
    else for (const projectId of workspace.projectIds) if (!migrated.projects.some((p) => p.id === projectId)) err('brand_workspace_unknown_project', `BrandWorkspace "${workspace.id}" references unknown project "${projectId}"`);
  }

  // ---- authors / audiences ------------------------------------------------------
  const authorList = (Array.isArray(migrated.authors) ? migrated.authors : []).filter(isPlainObject);
  const audienceList = (Array.isArray(migrated.audiences) ? migrated.audiences : []).filter(isPlainObject);
  const authorById = new Map();
  for (const item of authorList) {
    if (!nonEmpty(item.id)) { err('author_missing_id', 'A canonical AuthorProfile has no id'); continue; }
    if (authorById.has(item.id)) err('duplicate_author_id', `Duplicate author id "${item.id}"`);
    else authorById.set(item.id, item);
    const owner = migrated.projects.find((project) => isPlainObject(project) && project.id === item.projectId);
    if (!owner) err('author_project_missing', `AuthorProfile "${item.id}" is not scoped to a migrated project (projectId="${String(item.projectId)}")`);
    else if (owner.brandId && item.brandId && owner.brandId !== item.brandId) err('author_brand_scope_mismatch', `AuthorProfile "${item.id}" brand "${item.brandId}" differs from its project's brand "${owner.brandId}"`, { authorId: item.id });
  }
  const audienceById = new Map();
  for (const item of audienceList) {
    if (!nonEmpty(item.id)) { err('audience_missing_id', 'A canonical AudienceProfile has no id'); continue; }
    if (audienceById.has(item.id)) err('duplicate_audience_id', `Duplicate audience id "${item.id}"`);
    else audienceById.set(item.id, item);
    const owner = migrated.projects.find((project) => isPlainObject(project) && project.id === item.projectId);
    if (!owner) err('audience_project_missing', `AudienceProfile "${item.id}" is not scoped to a migrated project (projectId="${String(item.projectId)}")`);
    else if (owner.brandId && item.brandId && owner.brandId !== item.brandId) err('audience_brand_scope_mismatch', `AudienceProfile "${item.id}" brand "${item.brandId}" differs from its project's brand "${owner.brandId}"`, { audienceId: item.id });
  }
  for (const project of migrated.projects) {
    if (!isPlainObject(project)) continue;
    const author = authorById.get(project.authorId);
    const audience = audienceById.get(project.audienceId);
    if (!author) err('author_profile_missing', `No AuthorProfile "${String(project.authorId)}" for project "${project.id}"`);
    else if (author.projectId !== project.id) err('author_selection_scope_mismatch', `Project "${project.id}" selects author "${author.id}" which belongs to project "${String(author.projectId)}"`);
    if (!audience) err('audience_profile_missing', `No AudienceProfile "${String(project.audienceId)}" for project "${project.id}"`);
    else if (audience.projectId !== project.id) err('audience_selection_scope_mismatch', `Project "${project.id}" selects audience "${audience.id}" which belongs to project "${String(audience.projectId)}"`);

    const rawAuthors = Array.isArray(project.authors) ? project.authors.filter(isPlainObject) : [];
    const rawAudiences = Array.isArray(project.audiences) ? project.audiences.filter(isPlainObject) : [];
    const canonicalAuthors = authorList.filter((item) => item.projectId === project.id);
    const canonicalAudiences = audienceList.filter((item) => item.projectId === project.id);
    if (canonicalAuthors.length !== (rawAuthors.length || 1)) {
      err('author_profile_count_mismatch', `Project "${project.id}" has ${rawAuthors.length} raw author(s), so ${rawAuthors.length || 1} canonical AuthorProfile(s) were expected; found ${canonicalAuthors.length}`);
    }
    if (canonicalAudiences.length !== (rawAudiences.length || 1)) {
      err('audience_profile_count_mismatch', `Project "${project.id}" has ${rawAudiences.length} raw audience(s), so ${rawAudiences.length || 1} canonical AudienceProfile(s) were expected; found ${canonicalAudiences.length}`);
    }
    if (rawAuthors.length) {
      const legacyIds = canonicalAuthors.map((item) => item.legacyAuthorId || '');
      for (const raw of rawAuthors) {
        if (nonEmpty(raw.id) && !legacyIds.includes(raw.id.trim())) err('author_profile_not_mapped', `Raw author "${raw.id.trim()}" of project "${project.id}" has no canonical AuthorProfile carrying that legacy id`);
      }
      if (nonEmpty(project.activeAuthorId) && project.activeAuthorId !== project.authorId) {
        err('active_author_selection_mismatch', `Project "${project.id}" activeAuthorId "${project.activeAuthorId}" differs from its canonical authorId "${project.authorId}"`);
      }
    }
    if (rawAudiences.length) {
      const legacyIds = canonicalAudiences.map((item) => item.legacyAudienceId || '');
      for (const raw of rawAudiences) {
        if (nonEmpty(raw.id) && !legacyIds.includes(raw.id.trim())) err('audience_profile_not_mapped', `Raw audience "${raw.id.trim()}" of project "${project.id}" has no canonical AudienceProfile carrying that legacy id`);
      }
      if (nonEmpty(project.activeAudienceId) && project.activeAudienceId !== project.audienceId) {
        err('active_audience_selection_mismatch', `Project "${project.id}" activeAudienceId "${project.activeAudienceId}" differs from its canonical audienceId "${project.audienceId}"`);
      }
    }
  }

  // ---- memory → knowledge coverage ---------------------------------------------
  const knowledgeById = new Map((migrated.knowledge || []).filter(isPlainObject).map((item) => [item.id, item]));
  for (const project of migrated.projects) {
    if (!isPlainObject(project)) continue;
    const memoryList = Array.isArray(project.memory) ? project.memory : [];
    for (let index = 0; index < memoryList.length; index += 1) {
      const mem = memoryList[index];
      if (!isPlainObject(mem)) continue;
      const title = typeof mem.title === 'string' ? mem.title.trim() : '';
      const detail = typeof mem.detail === 'string' ? mem.detail.trim() : '';
      if (!title && !detail) continue; // quarantined by design, preserved in memory
      const expectedId = expectedKnowledgeId(project.id, mem, index);
      const record = knowledgeById.get(expectedId);
      if (!record) { err('memory_not_mapped', `Memory entry "${title || expectedId}" of project "${project.id}" has no KnowledgeRecord "${expectedId}"`); continue; }
      if (record.projectId !== project.id) err('knowledge_project_mismatch', `KnowledgeRecord "${expectedId}" is scoped to "${record.projectId}" instead of "${project.id}"`);
      if (!['approved', 'pending'].includes(record.approval)) err('knowledge_bad_approval', `KnowledgeRecord "${expectedId}" has approval "${record.approval}"`);
      if (record.origin === 'derived_seed' && !record.seeded) err('seeded_flag_missing', `Seeded KnowledgeRecord "${expectedId}" is not flagged seeded`);
    }
  }
  for (const record of migrated.knowledge || []) {
    if (isPlainObject(record) && record.approval === 'approved' && record.approvalBasis !== 'legacy-user-data') {
      warn('approved_without_basis', `Approved migrated KnowledgeRecord "${String(record.id)}" has approvalBasis "${String(record.approvalBasis)}"`);
    }
  }

  // ---- documents / revisions / schedules ---------------------------------------
  const revisionById = new Map((migrated.revisions || []).filter(isPlainObject).map((item) => [item.id, item]));
  const docIds = new Set();
  const projectDocumentByLegacyIndex = new Map();
  for (const doc of migrated.documents || []) {
    if (!isPlainObject(doc)) { err('invalid_document', 'A migrated document is not an object'); continue; }
    if (docIds.has(doc.id)) err('duplicate_document_id', `Duplicate document id "${doc.id}"`);
    docIds.add(doc.id);
    const isProjectDocument = isPlainObject(doc.provenance) && doc.provenance.source === 'v2_project_document';
    if (!EDITORIAL_STATUSES.includes(doc.editorialStatus)) err('invalid_editorial_status', `Document "${doc.id}" has invalid editorialStatus "${String(doc.editorialStatus)}"`);
    // Post-derived documents must start as draft. Round-2 project.documents legitimately keep
    // the client editorialStatus (draft / in_review / approved) — they are user-owned legacy data.
    if (!isProjectDocument && doc.editorialStatus !== 'draft') warn('migrated_document_not_draft', `Migrated document "${doc.id}" has editorialStatus "${doc.editorialStatus}" (expected conservative "draft")`);
    if (isProjectDocument) {
      const key = `${doc.projectId}|${String(doc.provenance.legacyDocumentIndex)}`;
      if (projectDocumentByLegacyIndex.has(key)) err('project_document_index_duplicate', `More than one canonical document claims project "${doc.projectId}" legacy document index ${String(doc.provenance.legacyDocumentIndex)}`);
      else projectDocumentByLegacyIndex.set(key, doc);
      if (!migrated.projects.some((project) => isPlainObject(project) && project.id === doc.projectId)) err('project_document_unknown_project', `Round-2 project document "${doc.id}" references unknown project "${String(doc.projectId)}"`);
    }
    if (!Array.isArray(doc.revisionIds)) { err('invalid_revision_ids', `Document "${doc.id}" revisionIds must be an array`); continue; }
    if (!doc.revisionIds.length) {
      if (isProjectDocument) warn('legacy_document_without_revisions', `Round-2 project document "${doc.id}" has no revisions (metadata only)`);
      else { err('document_without_revisions', `Document "${doc.id}" has no revisions`); continue; }
    } else {
      if (!doc.revisionIds.includes(doc.activeRevisionId)) err('active_revision_missing', `Document "${doc.id}" activeRevisionId is not in revisionIds`);
      for (const revisionId of doc.revisionIds) {
        const revision = revisionById.get(revisionId);
        if (!revision) { err('revision_missing', `Document "${doc.id}" references missing revision "${revisionId}"`); continue; }
        if (revision.documentId !== doc.id) err('revision_document_mismatch', `Revision "${revisionId}" documentId is "${revision.documentId}", expected "${doc.id}"`);
        if (revision.contentHash !== hashObject({ title: revision.title || '', content: revision.content })) err('revision_hash_mismatch', `Revision "${revisionId}" contentHash does not match its content`);
      }
    }
    if (doc.legacyPostId) {
      const project = migrated.projects.find((p) => p.id === doc.projectId);
      const post = project && Array.isArray(project.posts) ? project.posts.find((item) => isPlainObject(item) && item.id === doc.legacyPostId) : null;
      if (!post) err('legacy_post_missing', `Document "${doc.id}" references missing legacy post "${doc.legacyPostId}"`);
      else if (post.documentId !== doc.id) err('legacy_post_document_link_missing', `Legacy post "${post.id}" is not linked back to document "${doc.id}"`);
    }
    if (doc.legacyStatus !== null && doc.legacyStatus !== undefined) {
      if (!LEGACY_STATUSES.includes(doc.legacyStatus)) err('invalid_legacy_status', `Document "${doc.id}" has invalid legacyStatus "${String(doc.legacyStatus)}"`);
    }
  }

  // ---- round-2 project.documents coverage --------------------------------------
  for (const project of migrated.projects) {
    if (!isPlainObject(project)) continue;
    const rawDocs = Array.isArray(project.documents) ? project.documents : [];
    rawDocs.forEach((rawDoc, docIndex) => {
      if (!isPlainObject(rawDoc)) return; // quarantined as project_document_unmappable; raw preserved in project
      const canonical = projectDocumentByLegacyIndex.get(`${project.id}|${docIndex}`);
      if (!canonical) { err('project_document_missing', `Round-2 project.documents[${docIndex}] of project "${project.id}" (id "${String(rawDoc.id)}") has no canonical document`); return; }
      const rawId = nonEmpty(rawDoc.id) ? rawDoc.id.trim().slice(0, 120) : '';
      if ((canonical.provenance.legacyDocumentId || '') !== rawId) err('project_document_provenance_mismatch', `Canonical document "${canonical.id}" legacyDocumentId does not match raw project.documents[${docIndex}] id "${rawId}"`);
      const expectedEditorial = EDITORIAL_STATUSES.includes(rawDoc.editorialStatus) ? rawDoc.editorialStatus : (EDITORIAL_STATUSES.includes(rawDoc.status) ? rawDoc.status : 'draft');
      if (canonical.editorialStatus !== expectedEditorial) err('project_document_editorial_status_mismatch', `Canonical document "${canonical.id}" editorialStatus "${canonical.editorialStatus}" differs from the client status "${expectedEditorial}"`);
      const expectedUsageStatus = nonEmpty(rawDoc.usageStatus)
        ? rawDoc.usageStatus.trim().slice(0, 40)
        : (isPlainObject(rawDoc.usage) && nonEmpty(rawDoc.usage.status) ? rawDoc.usage.status.trim().slice(0, 40) : 'unused');
      if ((canonical.usageStatus || '') !== expectedUsageStatus) err('project_document_usage_status_mismatch', `Canonical document "${canonical.id}" usageStatus "${String(canonical.usageStatus)}" differs from the raw usageStatus "${expectedUsageStatus}"`);
      const expectedRevs = (Array.isArray(rawDoc.revisions) ? rawDoc.revisions : []).filter((rev) => isPlainObject(rev) && isPlainObject(rev.content));
      const canonicalRevs = (Array.isArray(canonical.revisionIds) ? canonical.revisionIds : []).map((id) => revisionById.get(id)).filter(Boolean);
      if (canonicalRevs.length !== expectedRevs.length) err('project_document_revision_count_mismatch', `Canonical document "${canonical.id}" has ${canonicalRevs.length} revision(s); raw project.documents[${docIndex}] has ${expectedRevs.length} usable revision(s)`);
      const legacyRevIds = new Set(canonicalRevs.map((rev) => (isPlainObject(rev.provenance) ? String(rev.provenance.legacyRevisionId || '') : '')));
      for (const rawRev of expectedRevs) {
        const rawRevId = nonEmpty(rawRev.id) ? rawRev.id.trim().slice(0, 120) : '';
        if (rawRevId && !legacyRevIds.has(rawRevId)) { err('project_document_revision_missing', `Raw revision "${rawRevId}" of project.documents[${docIndex}] has no canonical revision carrying that legacy id`); break; }
      }
      if (canonical.legacyStatus !== null && canonical.legacyStatus !== undefined && !LEGACY_STATUSES.includes(canonical.legacyStatus)) {
        err('invalid_legacy_status', `Document "${canonical.id}" has invalid legacyStatus "${String(canonical.legacyStatus)}"`);
      }
    });
  }

  const expectedPostDocs = migrated.projects.reduce((sum, project) => {
    if (!isPlainObject(project)) return sum;
    const posts = Array.isArray(project.posts) ? project.posts : [];
    return sum + posts.filter((post) => isPlainObject(post) && nonEmpty(post.id) && typeof post.text === 'string').length;
  }, 0);
  const quarantinedPosts = (migrated.migrationQuarantine && Array.isArray(migrated.migrationQuarantine.records) ? migrated.migrationQuarantine.records : []).filter((item) => item && item.reason === 'duplicate_post_id').length;
  const rawProjectDocsCount = migrated.projects.reduce((sum, project) => sum + (isPlainObject(project) && Array.isArray(project.documents) ? project.documents.filter(isPlainObject).length : 0), 0);
  const allDocs = (Array.isArray(migrated.documents) ? migrated.documents : []).filter(isPlainObject);
  const actualProjectDocs = allDocs.filter((doc) => isPlainObject(doc.provenance) && doc.provenance.source === 'v2_project_document').length;
  const actualPostDocs = allDocs.length - actualProjectDocs;
  if (actualProjectDocs !== rawProjectDocsCount) {
    err('project_documents_count_mismatch', `Expected ${rawProjectDocsCount} canonical document(s) for round-2 project.documents; found ${actualProjectDocs}`);
  }
  if (actualPostDocs + quarantinedPosts !== expectedPostDocs) {
    err('documents_count_mismatch', `Expected ${expectedPostDocs} post-derived document(s); found ${actualPostDocs} (+${quarantinedPosts} quarantined duplicate posts)`);
  }
  for (const schedule of migrated.schedules || []) {
    if (!isPlainObject(schedule)) { err('invalid_schedule', 'A migrated schedule is not an object'); continue; }
    if (!docIds.has(schedule.documentId)) err('schedule_document_missing', `Schedule "${schedule.id}" references missing document "${schedule.documentId}"`);
    if (!['scheduled', 'unscheduled'].includes(schedule.scheduleStatus)) err('schedule_status_unexpected', `Migrated schedule "${schedule.id}" has scheduleStatus "${schedule.scheduleStatus}"`);
    if (!['unknown', 'not_dispatched'].includes(schedule.distributionStatus)) err('distribution_status_unexpected', `Migrated schedule "${schedule.id}" has distributionStatus "${schedule.distributionStatus}"`);
  }

  // ---- project.examples / project.preferences → approved canonical records ------
  const exampleList = (Array.isArray(migrated.examples) ? migrated.examples : []).filter(isPlainObject);
  const preferenceList = (Array.isArray(migrated.preferences) ? migrated.preferences : []).filter(isPlainObject);
  for (const project of migrated.projects) {
    if (!isPlainObject(project)) continue;
    const rawExamples = Array.isArray(project.examples) ? project.examples : [];
    rawExamples.forEach((raw, index) => {
      if (!isPlainObject(raw)) return;
      const title = typeof raw.title === 'string' ? raw.title.trim() : '';
      const text = typeof raw.text === 'string' ? raw.text.trim() : '';
      if (!title && !text) return;
      const canonical = exampleList.find((item) => isPlainObject(item.provenance) && item.provenance.source === 'project.examples' && item.projectId === project.id && item.provenance.legacyIndex === index);
      if (!canonical) { err('project_example_missing', `project.examples[${index}] of project "${project.id}" has no canonical example`); return; }
      if (canonical.approval !== 'approved' || canonical.approvalBasis !== 'legacy-user-data') err('project_example_not_approved', `Canonical example "${String(canonical.id)}" must be approval:"approved" with approvalBasis:"legacy-user-data"`);
      if (canonical.projectId !== project.id) err('project_example_scope_mismatch', `Canonical example "${String(canonical.id)}" is not scoped to project "${project.id}"`);
    });
    const rawPreferences = Array.isArray(project.preferences) ? project.preferences : [];
    rawPreferences.forEach((raw, index) => {
      const rule = typeof raw === 'string' ? raw.trim() : (isPlainObject(raw) && typeof raw.rule === 'string' ? raw.rule.trim() : '');
      if (!rule) return;
      const canonical = preferenceList.find((item) => isPlainObject(item.provenance) && item.provenance.source === 'project.preferences' && item.projectId === project.id && item.provenance.legacyIndex === index);
      if (!canonical) { err('project_preference_missing', `project.preferences[${index}] of project "${project.id}" has no canonical WritingPreference`); return; }
      if (canonical.status !== 'approved' || canonical.approvalBasis !== 'legacy-user-data') err('project_preference_not_approved', `Canonical preference "${String(canonical.id)}" must be status:"approved" with approvalBasis:"legacy-user-data"`);
      if (canonical.projectId !== project.id || canonical.scope !== 'project') err('project_preference_scope_mismatch', `Canonical preference "${String(canonical.id)}" must be project-scoped to "${project.id}"`);
    });
  }

  const summary = errors.length
    ? `Migration validation failed with ${errors.length} error(s) and ${warnings.length} warning(s).`
    : `Migration valid: ${actual.projects} project(s), ${actual.documents} document(s), ${actual.knowledge} knowledge record(s), ${actual.postsPreserved} preserved post(s); ${warnings.length} warning(s).`;
  return { valid: errors.length === 0, errors, warnings, counts: { ...actual, quarantined: quarantineCount }, hashes, summary };
}
