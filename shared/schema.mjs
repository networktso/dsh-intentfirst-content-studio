/**
 * IntentFirst Content Studio — canonical data model (v3 schema).
 *
 * Pure ESM, no external dependencies, no Node-only imports: this module is the reference
 * layer for the Host, the Studio client and the test suite. Types are documented with
 * JSDoc; there is no TypeScript build step.
 *
 * Design rules:
 *  - Records have stable string IDs and a `schemaVersion`.
 *  - Normalizers are total and defensive: they repair malformed input, never throw.
 *  - Validators return `{ valid, errors, warnings }` where errors/warnings are objects
 *    `{ code, message, field? }`; they never throw and never mutate.
 *  - Document revisions are immutable values; `createContentRevision` deep-freezes them
 *    and records a content hash over title + canonical content.
 *  - Platform limits are a configured BASELINE carried from IntentFirst Content Studio v1.0, not live
 *    platform policy (`verifiedAt: null`, `isCurrentPlatformPolicy: false`).
 *
 * @module shared/schema
 */

export const SCHEMA_VERSION = '3.0.0';
export const STORE_VERSION = 3;

/* -------------------------------------------------------------------------- */
/* IDs, cloning, hashing                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Create a locally unique, sortable-enough prefixed ID. Deterministic when `now` and
 * `random` are supplied (tests, migrations that want reproducibility).
 * @param {string} [prefix]
 * @param {{ now?: number, random?: () => number }} [options]
 * @returns {string}
 */
export function createId(prefix = 'id', options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const rand = typeof options.random === 'function' ? options.random : Math.random;
  const randPart = Math.floor(rand() * 0xffffffff).toString(36).padStart(6, '0').slice(0, 6);
  return `${prefix}-${now.toString(36)}-${randPart}`;
}

/** @param {unknown} value @returns {boolean} */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * Deep clone that works in browsers and Node (structuredClone when present, JSON fallback).
 * JSON fallback drops `undefined` values, matching what survives localStorage.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneDeep(value) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch { /* fall through to JSON */ }
  }
  return JSON.parse(JSON.stringify(value));
}

/** Deep-freeze a value (returns it). Safe for primitives. */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) {
    try { deepFreeze(value[key]); } catch { /* ignore getters */ }
  }
  try { Object.freeze(value); } catch { /* ignore */ }
  return value;
}

/**
 * Deterministic stringify: object keys sorted, `undefined`/function/symbol values omitted
 * from objects and turned into `null` in arrays, Dates as ISO strings. Used for hashing.
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  const seen = new WeakSet();
  const canon = (val) => {
    if (val === null) return null;
    const t = typeof val;
    if (t === 'string' || t === 'boolean') return val;
    if (t === 'number') return Number.isFinite(val) ? val : null;
    if (t === 'bigint') return val.toString();
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
    if (val instanceof Date) return val.toISOString();
    if (Array.isArray(val)) {
      return val.map((item) => {
        const c = canon(item);
        return c === undefined ? null : c;
      });
    }
    if (t === 'object') {
      if (seen.has(val)) throw new TypeError('stableStringify: circular structure');
      seen.add(val);
      const out = {};
      for (const key of Object.keys(val).sort()) {
        const c = canon(val[key]);
        if (c !== undefined) out[key] = c;
      }
      seen.delete(val);
      return out;
    }
    return undefined;
  };
  return JSON.stringify(canon(value)) ?? 'null';
}

/**
 * Non-cryptographic 64-bit FNV-1a hash rendered as 16 hex chars. Used for content
 * integrity and migration hashes only — never for security or authentication.
 * @param {string} input
 * @returns {string}
 */
export function hashString(input) {
  const text = String(input);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Stable hash of any JSON-ish value. @param {unknown} value @returns {string} */
export function hashObject(value) {
  return hashString(stableStringify(value));
}

/* -------------------------------------------------------------------------- */
/* Small coercion helpers                                                     */
/* -------------------------------------------------------------------------- */

function text(value, max = 4000) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function trimmed(value, max = 4000) {
  return text(value, max).trim();
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function stringList(value, { maxItems = 200, maxLen = 500 } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function tagList(value) {
  if (Array.isArray(value)) return stringList(value, { maxItems: 60, maxLen: 80 });
  if (typeof value === 'string') {
    return stringList(value.split(/[,\n]/).map((s) => s.trim()), { maxItems: 60, maxLen: 80 });
  }
  return [];
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function intIn(value, fallback, min, max) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function nullableInt(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function timestamp(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function nowFrom(options) {
  return timestamp(options && options.now, Date.now());
}

function idFrom(raw, prefix, options) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 120);
  return createId(prefix, { now: nowFrom(options), random: options && options.random });
}

function validationResult(errors = [], warnings = []) {
  return { valid: errors.length === 0, errors, warnings };
}

function err(errors, code, message, extra) {
  errors.push({ code, message, ...(extra || {}) });
}

function warn(warnings, code, message, extra) {
  warnings.push({ code, message, ...(extra || {}) });
}

function checkBaseRecord(record, kind, errors, warnings) {
  if (!isPlainObject(record)) {
    err(errors, 'not_an_object', `${kind} must be an object`, { field: '' });
    return false;
  }
  if (typeof record.id !== 'string' || !record.id.trim()) {
    err(errors, 'missing_id', `${kind}.id is required`, { field: 'id' });
  }
  if (record.schemaVersion === undefined) {
    warn(warnings, 'missing_schema_version', `${kind}.schemaVersion is missing`, { field: 'schemaVersion' });
  } else if (record.schemaVersion !== SCHEMA_VERSION) {
    warn(warnings, 'schema_version_mismatch', `${kind}.schemaVersion is ${record.schemaVersion}; expected ${SCHEMA_VERSION}`, { field: 'schemaVersion' });
  }
  return true;
}

function checkTimestamps(record, errors, warnings) {
  if (!Number.isFinite(record.createdAt)) {
    err(errors, 'invalid_created_at', 'createdAt must be a finite epoch-millisecond number', { field: 'createdAt' });
  }
  if (!Number.isFinite(record.updatedAt)) {
    err(errors, 'invalid_updated_at', 'updatedAt must be a finite epoch-millisecond number', { field: 'updatedAt' });
  }
  if (Number.isFinite(record.createdAt) && Number.isFinite(record.updatedAt) && record.updatedAt < record.createdAt) {
    warn(warnings, 'updated_before_created', 'updatedAt is earlier than createdAt', { field: 'updatedAt' });
  }
}

/* -------------------------------------------------------------------------- */
/* Enumerations                                                               */
/* -------------------------------------------------------------------------- */

export const PROJECT_TYPES = Object.freeze(['social', 'website', 'blog']);
export const CONTENT_TYPES = PROJECT_TYPES;
export const GOALS = Object.freeze(['announce', 'educate', 'engage', 'promote', 'story']);
export const TONES = Object.freeze(['expert', 'friendly', 'bold', 'playful', 'minimal']);
export const POVS = Object.freeze(['i', 'we', 'neutral']);
export const SENTENCES = Object.freeze(['short', 'balanced', 'long']);
export const VARIANTS = Object.freeze(['direct', 'value', 'conversation']);
export const LENGTHS = Object.freeze(['short', 'medium', 'long']);
export const BRIEF_FORMATS = Object.freeze(['post', 'thread', 'page', 'article']);
export const LEGACY_STATUSES = Object.freeze(['draft', 'ready', 'used']);
export const EDITORIAL_STATUSES = Object.freeze(['idea', 'brief', 'draft', 'in_review', 'approved', 'archived']);
export const SCHEDULE_STATUSES = Object.freeze(['unscheduled', 'scheduled', 'cancelled', 'overdue']);
export const DISTRIBUTION_STATUSES = Object.freeze([
  'not_dispatched', 'queued', 'dispatching', 'accepted', 'published', 'failed', 'unknown',
]);
export const RESEARCH_MODES = Object.freeze(['strict_brand', 'approved_sources', 'research_assisted']);
export const PAGE_IDS = Object.freeze(['overview', 'composer', 'library', 'calendar', 'memory', 'style', 'cta', 'agents', 'accounts']);

/**
 * The seven knowledge layers from the consolidated specification:
 *   1. user intelligence          → `user`
 *   2. brand intelligence         → `brand`   (includes product/offer facts, proof points,
 *                                              restrictions and compliance rules)
 *   3. audience intelligence      → `audience`
 *   4. writing intelligence       → `writing` (author voice, style, persona, samples)
 *   5. platform/format intelligence → `platformFormat`
 *   6. historical intelligence    → `historical` (past content, performance, research/evidence)
 *   7. task intelligence          → `task`    (current brief, project-specific task facts)
 *
 * `normalizeKnowledgeLayer` also maps early working aliases (product→brand,
 * compliance→brand, author→writing, evidence→historical, project→task) so migration
 * fixtures and host code written against the draft names keep working.
 */
export const KNOWLEDGE_LAYERS = Object.freeze([
  'user', 'brand', 'audience', 'writing', 'platformFormat', 'historical', 'task',
]);
export const KNOWLEDGE_LAYER_LABELS = Object.freeze({
  user: 'User intelligence',
  brand: 'Brand intelligence',
  audience: 'Audience intelligence',
  writing: 'Writing intelligence',
  platformFormat: 'Platform / format intelligence',
  historical: 'Historical intelligence',
  task: 'Task intelligence',
});
export const KNOWLEDGE_LAYER_ALIASES = Object.freeze({
  product: 'brand', compliance: 'brand', brand: 'brand',
  author: 'writing', voice: 'writing', style: 'writing', writing: 'writing',
  platform: 'platformFormat', platformformat: 'platformFormat', format: 'platformFormat',
  evidence: 'historical', history: 'historical', research: 'historical', historical: 'historical',
  project: 'task', brief: 'task', task: 'task',
  user: 'user', audience: 'audience',
});
export const KNOWLEDGE_KINDS = Object.freeze(['fact', 'restriction', 'proof', 'preference', 'example', 'other']);
export const APPROVAL_STATUSES = Object.freeze(['approved', 'pending', 'rejected']);
export const VISIBILITY_LEVELS = Object.freeze(['public', 'internal', 'private']);
export const KNOWLEDGE_LIFECYCLE = Object.freeze(['active', 'archived', 'superseded']);
export const SOURCE_STATUSES = Object.freeze(['supplied', 'fetched', 'search_only', 'unavailable', 'other']);
export const SOURCE_TYPES = Object.freeze(['web', 'internal', 'user', 'research', 'other']);
export const SOURCE_TRUST_TIERS = Object.freeze(['high', 'medium', 'low', 'unverified']);
export const PREFERENCE_SCOPES = Object.freeze(['project', 'author', 'brand', 'global']);
export const PREFERENCE_STATUSES = Object.freeze(['proposed', 'approved', 'rejected', 'rolled_back', 'retired']);
export const PREFERENCE_KINDS = Object.freeze(['avoid', 'prefer', 'tone', 'structure', 'format', 'lexical', 'cta', 'other']);
export const FEEDBACK_SIGNALS = Object.freeze([
  'edit', 'approve', 'reject', 'rewrite', 'rating', 'comment', 'publish', 'unpublish',
  'preference_support', 'preference_against', 'other',
]);
export const FEEDBACK_TARGETS = Object.freeze(['revision', 'document', 'run', 'preference', 'other']);
export const AGENT_RUN_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout']);
export const AGENT_RUN_KINDS = Object.freeze(['generate', 'rewrite', 'plan', 'research', 'validate', 'other']);
export const SECTION_TYPES = Object.freeze([
  'hero', 'benefits', 'pain_points', 'services', 'process', 'use_cases', 'evidence', 'faq', 'cta', 'other',
]);
export const PAGE_TYPES = Object.freeze([
  'homepage', 'service', 'product', 'landing', 'about', 'faq', 'case_study', 'comparison', 'location', 'other',
]);
export const BLOCK_TYPES = Object.freeze(['heading', 'paragraph', 'list', 'quote', 'code']);

/**
 * Maximum text length (characters) of one approved writing example / sample, aligned with
 * the Studio client's `MAX_SAMPLE_TEXT` (20,000). Migration and Context Builder
 * normalization must not clip an allowed sample below this; a fixed 12,000 limit
 * silently lost the tail of long samples. (This applies to example/sample text only;
 * website section bodies keep their own 12,000-character normalization limit.)
 */
export const MAX_EXAMPLE_TEXT = 20000;

/**
 * Precedence order, highest authority first. Used by the Context Builder to resolve
 * contested settings and to report conflicts. `rank` 1 beats rank 7.
 */
export const PRECEDENCE_LAYERS = Object.freeze([
  { id: 'host_policy', rank: 1, label: 'Host / policy', description: 'Operator, legal or host-enforced rules. Cannot be overridden by task, brand, author or preferences.' },
  { id: 'brand_mandatory', rank: 2, label: 'Mandatory brand restrictions / facts', description: 'Mandatory brand workspace restrictions and hard facts; beat platform, task and defaults.' },
  { id: 'platform_hard_rules', rank: 3, label: 'Platform hard rules', description: 'Character limits, thread support, hashtag caps and required formats for the resolved platform.' },
  { id: 'task_overrides', rank: 4, label: 'Explicit task overrides', description: 'Values explicitly supplied in the brief/task: tone, audience, CTA, emoji, hashtags, maxChars.' },
  { id: 'author_project_defaults', rank: 5, label: 'Author / project defaults', description: 'Author profile and project style values.' },
  { id: 'preferences', rank: 6, label: 'Approved writing preferences', description: 'Approved learning proposals scoped to the project/author/brand.' },
  { id: 'model_defaults', rank: 7, label: 'Model / agent defaults', description: 'Fallback model/agent behaviour when nothing above specifies a value.' },
]);
export const PRECEDENCE_IDS = Object.freeze(PRECEDENCE_LAYERS.map((layer) => layer.id));
const PRECEDENCE_ALIASES = Object.freeze({
  host: 'host_policy', policy: 'host_policy', host_policy: 'host_policy',
  brand: 'brand_mandatory', brand_mandatory: 'brand_mandatory', brand_restriction: 'brand_mandatory',
  platform: 'platform_hard_rules', platform_hard_rules: 'platform_hard_rules',
  task: 'task_overrides', brief: 'task_overrides', task_overrides: 'task_overrides',
  author: 'author_project_defaults', project: 'author_project_defaults', defaults: 'author_project_defaults',
  author_project_defaults: 'author_project_defaults',
  preference: 'preferences', preferences: 'preferences',
  model: 'model_defaults', model_defaults: 'model_defaults',
});

/** Map an alias to a precedence layer id. @param {unknown} layer @param {string} [fallback] */
export function normalizePrecedenceLayer(layer, fallback = 'brand_mandatory') {
  if (typeof layer !== 'string') return fallback;
  return PRECEDENCE_ALIASES[layer.trim().toLowerCase()] || fallback;
}

/** @param {string} id */
export function precedenceRank(id) {
  const layer = PRECEDENCE_LAYERS.find((item) => item.id === normalizePrecedenceLayer(id, id));
  return layer ? layer.rank : 99;
}

/* -------------------------------------------------------------------------- */
/* Platform registry (configured baseline — NOT live platform policy)         */
/* -------------------------------------------------------------------------- */

export const PLATFORM_POLICY_VERSION = 'platform-baseline-1';
export const PLATFORM_POLICY_SOURCE_NOTE = 'Configured baseline carried from the IntentFirst Content Studio v1.0 client settings. It has not been verified against current platform policy; re-verify limits and formats before publishing.';

function platform(id, label, limit, hashtagCap, supportsThreads, allowedFormats, extra = {}) {
  return Object.freeze({
    id,
    label,
    limit,
    charLimit: limit,
    hashtagCap,
    hashtags: hashtagCap,
    thread: supportsThreads,
    supportsThreads,
    allowedFormats: Object.freeze(allowedFormats),
    verifiedAt: null,
    isCurrentPlatformPolicy: false,
    baselineConfigured: true,
    policyVersion: PLATFORM_POLICY_VERSION,
    sourceNote: PLATFORM_POLICY_SOURCE_NOTE,
    ...extra,
  });
}

export const PLATFORMS = Object.freeze({
  linkedin: platform('linkedin', 'LinkedIn', 3000, 4, false, ['post']),
  x: platform('x', 'X', 280, 1, true, ['post', 'thread'], { perPartLimit: 280 }),
  instagram: platform('instagram', 'Instagram', 2200, 8, false, ['post']),
  facebook: platform('facebook', 'Facebook', 5000, 3, false, ['post']),
  tiktok: platform('tiktok', 'TikTok', 2200, 5, false, ['post']),
  threads: platform('threads', 'Threads', 500, 3, false, ['post']),
});
export const PLATFORM_IDS = Object.freeze(Object.keys(PLATFORMS));

/** @param {unknown} id @returns {typeof PLATFORMS[keyof typeof PLATFORMS] | null} */
export function getPlatform(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PLATFORMS, id) ? PLATFORMS[id] : null;
}

/* -------------------------------------------------------------------------- */
/* Style + v2-compatible brief helpers                                        */
/* -------------------------------------------------------------------------- */

export const DEFAULT_STYLE = Object.freeze({
  tone: 'friendly',
  pov: 'we',
  persona: '',
  sentenceLength: 'balanced',
  emoji: true,
  hashtags: true,
  hashtagLimit: 0,
  bannedWords: '',
  signature: '',
  voiceSample: '',
});

export const EMPTY_BRIEF = Object.freeze({
  platform: 'linkedin',
  goal: 'announce',
  tone: 'friendly',
  topic: '',
  keyMessage: '',
  audience: '',
  cta: '',
  hashtags: true,
  emoji: true,
});

/** Legacy-compatible style normalizer (same defaults/clamps as the v2 client). */
export function normalizeStyle(raw) {
  const s = isPlainObject(raw) ? raw : {};
  return {
    tone: TONES.includes(s.tone) ? s.tone : DEFAULT_STYLE.tone,
    pov: POVS.includes(s.pov) ? s.pov : DEFAULT_STYLE.pov,
    persona: text(s.persona, 600),
    sentenceLength: SENTENCES.includes(s.sentenceLength) ? s.sentenceLength : DEFAULT_STYLE.sentenceLength,
    emoji: s.emoji !== false,
    hashtags: s.hashtags !== false,
    hashtagLimit: intIn(s.hashtagLimit, 0, 0, 8),
    bannedWords: text(s.bannedWords, 400),
    signature: text(s.signature, 160),
    voiceSample: text(s.voiceSample, 4000),
  };
}

/**
 * Parse the v2 `bannedWords` field ("comma or newline separated") into trimmed unique terms.
 * @param {string|string[]|null|undefined} value
 * @returns {string[]}
 */
export function parseBannedWords(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\n]/) : [];
  return stringList(raw.map((item) => (typeof item === 'string' ? item.trim() : '')), { maxItems: 100, maxLen: 120 });
}

/**
 * Canonical Brief. The Host-API `brief` fields are all preserved; `format`, `length`,
 * `count`, `instruction`, overrides and IDs are added for the context builder.
 * Missing fields are left empty so the context builder can report them — normalization
 * never invents a topic, audience or purpose.
 */
export function normalizeBrief(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const platform = PLATFORMS[r.platform] ? r.platform : (r.platform ? 'linkedin' : (options.platform && PLATFORMS[options.platform] ? options.platform : 'linkedin'));
  const formatRaw = typeof r.format === 'string' ? r.format.trim().toLowerCase() : '';
  const format = BRIEF_FORMATS.includes(formatRaw) ? formatRaw : 'post';
  return {
    id: idFrom(r.id, 'brief', options),
    schemaVersion: SCHEMA_VERSION,
    projectId: pickString(r.projectId, options.projectId),
    agentId: pickString(r.agentId, options.agentId),
    platform,
    format,
    goal: GOALS.includes(r.goal) ? r.goal : 'announce',
    tone: TONES.includes(r.tone) ? r.tone : 'friendly',
    topic: trimmed(r.topic, 600),
    keyMessage: trimmed(r.keyMessage ?? r.message, 2000),
    audience: trimmed(r.audience, 600),
    cta: trimmed(r.cta, 600),
    instruction: trimmed(r.instruction ?? r.task ?? r.writerTask, 8000),
    length: LENGTHS.includes(r.length) ? r.length : 'medium',
    count: intIn(r.count, 3, 1, 10),
    hashtags: r.hashtags !== false,
    emoji: r.emoji !== false,
    hashtagLimit: nullableInt(r.hashtagLimit, 0, 8),
    maxChars: nullableInt(r.maxChars, 1, 100000),
    audienceId: pickString(r.audienceId),
    authorId: pickString(r.authorId),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}

/* -------------------------------------------------------------------------- */
/* UserProfile                                                                */
/* -------------------------------------------------------------------------- */

/**
 * @typedef {Object} UserProfile
 * @property {string} id
 * @property {string} schemaVersion
 * @property {string} displayName
 * @property {string} email
 * @property {string} role
 * @property {string} background
 * @property {string} expertise
 * @property {string} languages
 * @property {string} communicationPreferences
 * @property {string} approvedViewpoints
 * @property {string} approvedExperiences
 * @property {string} restrictions
 * @property {'local'} privacyClassification
 * @property {string} [origin]
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * Round-9 User Intelligence Profile: optional user-authored fields (all strings, default
 * ''). `role` already existed; the others are additive. These describe the person using
 * the Studio (never inferred); per-project Author voices remain separate records.
 */
export const USER_PROFILE_OPTIONAL_FIELDS = Object.freeze([
  'role', 'background', 'expertise', 'languages', 'communicationPreferences',
  'approvedViewpoints', 'approvedExperiences', 'restrictions',
]);

/** Character caps shared by normalization and validation for UserProfile text fields. */
export const USER_PROFILE_FIELD_LIMITS = Object.freeze({
  displayName: 200,
  email: 320,
  role: 120,
  background: 4000,
  expertise: 2000,
  languages: 300,
  communicationPreferences: 1500,
  approvedViewpoints: 4000,
  approvedExperiences: 4000,
  restrictions: 2000,
});

export function normalizeUserProfile(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const limits = USER_PROFILE_FIELD_LIMITS;
  return {
    id: idFrom(r.id, 'user', options),
    schemaVersion: SCHEMA_VERSION,
    displayName: trimmed(r.displayName ?? r.name, limits.displayName) || 'Local user',
    email: trimmed(r.email, limits.email),
    role: trimmed(r.role, limits.role),
    origin: trimmed(r.origin, 60) || 'user',
    background: trimmed(r.background, limits.background),
    expertise: trimmed(r.expertise, limits.expertise),
    languages: trimmed(r.languages, limits.languages),
    communicationPreferences: trimmed(r.communicationPreferences, limits.communicationPreferences),
    approvedViewpoints: trimmed(r.approvedViewpoints, limits.approvedViewpoints),
    approvedExperiences: trimmed(r.approvedExperiences, limits.approvedExperiences),
    restrictions: trimmed(r.restrictions, limits.restrictions),
    // The User Intelligence Profile is local-only by design; a caller can never widen it.
    privacyClassification: 'local',
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}

export function validateUserProfile(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'UserProfile', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.displayName)) err(errors, 'missing_display_name', 'UserProfile.displayName is required', { field: 'displayName' });
  if (record.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email)) {
    warn(warnings, 'invalid_email', 'UserProfile.email does not look like an email address', { field: 'email' });
  }
  // Optional profile strings: undefined is allowed for legacy records, but a present value
  // must be a string within its documented cap. Unknown fields are ignored (never copied
  // by normalizeUserProfile); normalization clips, validation reports the raw overflow.
  for (const field of Object.keys(USER_PROFILE_FIELD_LIMITS)) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      err(errors, 'invalid_user_profile_field', `UserProfile.${field} must be a string`, { field });
      continue;
    }
    const max = USER_PROFILE_FIELD_LIMITS[field];
    if (value.length > max) {
      err(errors, 'user_profile_field_too_long', `UserProfile.${field} is ${value.length} characters; the maximum is ${max}`, { field, max, length: value.length });
    }
  }
  if (record.privacyClassification !== undefined && record.privacyClassification !== 'local') {
    err(errors, 'invalid_privacy_classification', 'UserProfile.privacyClassification must be "local"', { field: 'privacyClassification' });
  }
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* Restrictions + brand voice                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Normalize one restriction. Accepts a plain string (mandatory brand rule) or
 * `{ id?, text|rule|detail|statement, layer?, mandatory?, key?, value?, source? }`.
 * `layer` is one of the PRECEDENCE_IDS; aliases like `host`, `brand`, `task` map over.
 * A structured `key` + `value` (e.g. `{key:'tone', value:'expert'}`) is a machine-readable
 * hard rule used by precedence resolution; free-text rules are checked for keywords.
 */
export function normalizeRestriction(raw, options = {}) {
  const index = Number.isFinite(options.index) ? options.index : 0;
  const defaultLayer = normalizePrecedenceLayer(options.defaultLayer, 'brand_mandatory');
  const prefix = typeof options.prefix === 'string' ? options.prefix : 'rule';
  if (typeof raw === 'string') {
    const clean = raw.trim().slice(0, 1000);
    if (!clean) return null;
    return {
      id: `${prefix}-${index + 1}`,
      schemaVersion: SCHEMA_VERSION,
      text: clean,
      mandatory: true,
      layer: defaultLayer,
      precedence: defaultLayer,
      key: null,
      value: null,
      source: trimmed(options.source, 80) || defaultLayer,
    };
  }
  if (!isPlainObject(raw)) return null;
  const body = pickString(raw.text, raw.rule, raw.detail, raw.statement, raw.message).trim().slice(0, 1000);
  const key = trimmed(raw.key, 60) || null;
  if (!body && !key) return null;
  const layer = normalizePrecedenceLayer(raw.layer || raw.precedence, defaultLayer);
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 120) : `${prefix}-${index + 1}`,
    schemaVersion: SCHEMA_VERSION,
    text: body || `${key}: ${raw.value}`,
    mandatory: raw.mandatory !== false && raw.enforcement !== 'advisory',
    layer,
    precedence: layer,
    key,
    value: raw.value !== undefined ? cloneDeep(raw.value) : null,
    source: trimmed(raw.source, 80) || (layer === 'host_policy' ? 'host_policy' : layer === 'brand_mandatory' ? 'brand_workspace' : layer),
  };
}

export function normalizeRestrictions(list, options = {}) {
  if (!Array.isArray(list)) return [];
  const prefix = typeof options.prefix === 'string' ? options.prefix : 'rule';
  const out = [];
  const seen = new Set();
  list.forEach((item, index) => {
    const normalized = normalizeRestriction(item, { ...options, index, prefix });
    if (!normalized) return;
    const dedupeKey = `${normalized.layer}|${normalized.text.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(normalized);
  });
  return out;
}

function normalizeVoice(raw) {
  const s = normalizeStyle(raw);
  return {
    tone: s.tone, pov: s.pov, persona: s.persona, sentenceLength: s.sentenceLength,
    emoji: s.emoji, hashtags: s.hashtags, hashtagLimit: s.hashtagLimit,
    bannedWords: s.bannedWords, signature: s.signature, voiceSample: s.voiceSample,
  };
}

function normalizeSocialLinks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const platformId = PLATFORMS[item.platform] ? item.platform : '';
    let url = trimmed(item.url, 500);
    if (!platformId || !url) continue;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try { new URL(url); } catch { continue; }
    const key = `${platformId}|${url.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : createId('link'), platform: platformId, url });
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* BrandWorkspace                                                             */
/* -------------------------------------------------------------------------- */

export function normalizeBrandWorkspace(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  return {
    id: idFrom(r.id, 'brand', options),
    schemaVersion: SCHEMA_VERSION,
    name: trimmed(r.name, 200) || 'Brand',
    description: trimmed(r.description, 2000),
    purpose: trimmed(r.purpose, 1000),
    website: trimmed(r.website, 500),
    industry: trimmed(r.industry, 200),
    positioning: trimmed(r.positioning, 1000),
    valueProps: stringList(r.valueProps, { maxItems: 30, maxLen: 300 }),
    voice: normalizeVoice(r.voice ?? r.style),
    restrictions: normalizeRestrictions(r.restrictions, { defaultLayer: 'brand_mandatory', source: 'brand_workspace', prefix: 'brand-rule' }),
    socialLinks: normalizeSocialLinks(r.socialLinks),
    ownerId: pickString(r.ownerId),
    projectIds: stringList(r.projectIds, { maxItems: 500, maxLen: 120 }),
    authorIds: stringList(r.authorIds, { maxItems: 500, maxLen: 120 }),
    audienceIds: stringList(r.audienceIds, { maxItems: 500, maxLen: 120 }),
    origin: trimmed(r.origin, 60) || 'user',
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createBrandWorkspace = normalizeBrandWorkspace;

export function validateBrandWorkspace(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'BrandWorkspace', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.name)) err(errors, 'missing_name', 'BrandWorkspace.name is required', { field: 'name' });
  if (record.website) {
    try {
      const url = new URL(record.website);
      if (!/^https?:$/.test(url.protocol)) warn(warnings, 'unusual_website_scheme', 'BrandWorkspace.website should be http(s)', { field: 'website' });
    } catch {
      warn(warnings, 'invalid_website', 'BrandWorkspace.website is not a valid URL', { field: 'website' });
    }
  }
  if (!Array.isArray(record.restrictions)) err(errors, 'invalid_restrictions', 'BrandWorkspace.restrictions must be an array', { field: 'restrictions' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* AuthorProfile / AudienceProfile                                            */
/* -------------------------------------------------------------------------- */

export function normalizeAuthorProfile(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const voice = normalizeStyle(r);
  return {
    id: idFrom(r.id, 'author', options),
    schemaVersion: SCHEMA_VERSION,
    brandId: pickString(r.brandId, options.brandId),
    projectId: pickString(r.projectId, options.projectId),
    name: trimmed(r.name, 200),
    role: trimmed(r.role, 200),
    background: trimmed(r.background, 2000),
    voiceTraits: trimmed(r.voiceTraits, 1000),
    signatureNotes: trimmed(r.signatureNotes, 600),
    tone: voice.tone,
    pov: voice.pov,
    persona: trimmed(r.persona, 600),
    sentenceLength: voice.sentenceLength,
    emoji: voice.emoji,
    hashtags: voice.hashtags,
    hashtagLimit: voice.hashtagLimit,
    bannedWords: voice.bannedWords,
    signature: voice.signature,
    voiceSample: voice.voiceSample,
    origin: trimmed(r.origin, 60) || 'user',
    derivedFrom: trimmed(r.derivedFrom, 120),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createAuthorProfile = normalizeAuthorProfile;

export function validateAuthorProfile(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'AuthorProfile', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.name) && !trimmed(record.voiceTraits) && !trimmed(record.background) && !trimmed(record.voiceSample)) {
    warn(warnings, 'empty_author_profile', 'AuthorProfile has no name, background, voiceTraits or voiceSample', { field: 'name' });
  }
  if (record.tone !== undefined && !TONES.includes(record.tone)) err(errors, 'invalid_tone', `AuthorProfile.tone must be one of ${TONES.join(', ')}`, { field: 'tone' });
  if (record.pov !== undefined && !POVS.includes(record.pov)) err(errors, 'invalid_pov', `AuthorProfile.pov must be one of ${POVS.join(', ')}`, { field: 'pov' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

export function normalizeAudienceProfile(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  return {
    id: idFrom(r.id, 'audience', options),
    schemaVersion: SCHEMA_VERSION,
    brandId: pickString(r.brandId, options.brandId),
    projectId: pickString(r.projectId, options.projectId),
    name: trimmed(r.name, 200),
    persona: trimmed(r.persona ?? r.description, 1000),
    painPoints: trimmed(r.painPoints ?? r.pains, 2000),
    desiredOutcome: trimmed(r.desiredOutcome ?? r.goals, 1000),
    segments: stringList(r.segments, { maxItems: 20, maxLen: 200 }),
    demographics: trimmed(r.demographics, 1000),
    locale: trimmed(r.locale, 40),
    origin: trimmed(r.origin, 60) || 'user',
    derivedFrom: trimmed(r.derivedFrom, 120),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createAudienceProfile = normalizeAudienceProfile;

export function validateAudienceProfile(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'AudienceProfile', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.name) && !trimmed(record.persona) && !trimmed(record.painPoints)) {
    warn(warnings, 'empty_audience_profile', 'AudienceProfile has no name, persona or painPoints', { field: 'name' });
  }
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* KnowledgeRecord                                                            */
/* -------------------------------------------------------------------------- */

function normalizeApproval(raw) {
  if (APPROVAL_STATUSES.includes(raw.approval)) return raw.approval;
  if (raw.approved === true) return 'approved';
  if (raw.approved === false) return 'rejected';
  return 'pending';
}

function normalizeVisibility(raw) {
  return VISIBILITY_LEVELS.includes(raw.visibility) ? raw.visibility : 'internal';
}

function normalizeApprovedForPublic(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null; // unspecified
}

export function normalizeKnowledgeLayer(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (KNOWLEDGE_LAYERS.includes(v)) return v;
  return KNOWLEDGE_LAYER_ALIASES[v] || 'brand';
}

/**
 * Canonical knowledge record. `approval` is conservative: absent/unrecognized means
 * `pending`, so only records explicitly marked approved enter a context package.
 * Accepts `category` as a legacy alias for `layer`, `text`/`body` as aliases for `detail`.
 */
export function normalizeKnowledgeRecord(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const approval = normalizeApproval(r);
  return {
    id: idFrom(r.id, 'kn', options),
    schemaVersion: SCHEMA_VERSION,
    brandId: pickString(r.brandId, options.brandId),
    projectId: pickString(r.projectId, options.projectId),
    layer: normalizeKnowledgeLayer(r.layer ?? r.category),
    kind: KNOWLEDGE_KINDS.includes(r.kind) ? r.kind : (normalizeKnowledgeLayer(r.layer ?? r.category) === 'brand' && /restrict|prohibit|compliance|legal/i.test(String(r.kind || '')) ? 'restriction' : 'fact'),
    title: trimmed(r.title ?? r.name, 300),
    detail: trimmed(r.detail ?? r.text ?? r.body ?? r.content, 6000),
    tags: tagList(r.tags ?? r.keywords),
    approval,
    approvalBasis: trimmed(r.approvalBasis, 80),
    visibility: normalizeVisibility(r),
    approvedForPublic: normalizeApprovedForPublic(r.approvedForPublic),
    lifecycle: KNOWLEDGE_LIFECYCLE.includes(r.lifecycle) ? r.lifecycle : (r.archived === true ? 'archived' : 'active'),
    useInDrafts: r.useInDrafts !== false,
    pinned: r.pinned === true,
    origin: trimmed(r.origin, 60) || 'user',
    seeded: r.seeded === true,
    seedField: trimmed(r.seedField, 80),
    derivedFrom: trimmed(r.derivedFrom, 120),
    duplicateOf: trimmed(r.duplicateOf, 120),
    conflictsWith: trimmed(r.conflictsWith, 120),
    needsReview: r.needsReview === true,
    sourceRefs: stringList(r.sourceRefs, { maxItems: 50, maxLen: 500 }),
    audienceIds: stringList(r.audienceIds, { maxItems: 50, maxLen: 120 }),
    authorIds: stringList(r.authorIds, { maxItems: 50, maxLen: 120 }),
    version: intIn(r.version, 1, 1, 1000000),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createKnowledgeRecord = normalizeKnowledgeRecord;

export function validateKnowledgeRecord(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'KnowledgeRecord', errors, warnings)) return validationResult(errors, warnings);
  if (!KNOWLEDGE_LAYERS.includes(record.layer)) err(errors, 'invalid_layer', `KnowledgeRecord.layer must be one of ${KNOWLEDGE_LAYERS.join(', ')}`, { field: 'layer' });
  if (!APPROVAL_STATUSES.includes(record.approval)) err(errors, 'invalid_approval', `KnowledgeRecord.approval must be one of ${APPROVAL_STATUSES.join(', ')}`, { field: 'approval' });
  if (!VISIBILITY_LEVELS.includes(record.visibility)) err(errors, 'invalid_visibility', `KnowledgeRecord.visibility must be one of ${VISIBILITY_LEVELS.join(', ')}`, { field: 'visibility' });
  if (!trimmed(record.title) && !trimmed(record.detail)) err(errors, 'empty_knowledge', 'KnowledgeRecord needs a title or detail', { field: 'title' });
  if (!Array.isArray(record.tags)) err(errors, 'invalid_tags', 'KnowledgeRecord.tags must be an array', { field: 'tags' });
  if (!Array.isArray(record.sourceRefs)) err(errors, 'invalid_source_refs', 'KnowledgeRecord.sourceRefs must be an array', { field: 'sourceRefs' });
  if (record.visibility === 'private') warn(warnings, 'private_knowledge', 'Private knowledge is excluded from context unless explicitly allowed', { field: 'visibility' });
  if (record.approval !== 'approved') warn(warnings, 'not_approved', `KnowledgeRecord.approval is ${record.approval}; it will not be used for generation`, { field: 'approval' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* Source                                                                     */
/* -------------------------------------------------------------------------- */

export function normalizeSource(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const approval = normalizeApproval(r);
  return {
    id: idFrom(r.id, 'src', options),
    schemaVersion: SCHEMA_VERSION,
    brandId: pickString(r.brandId, options.brandId),
    projectId: pickString(r.projectId, options.projectId),
    title: trimmed(r.title, 400),
    url: trimmed(r.url, 2048),
    publisher: trimmed(r.publisher ?? r.siteName, 200),
    author: trimmed(r.author, 200),
    publishedAt: r.publishedAt ?? null,
    accessedAt: timestamp(r.accessedAt, null),
    retrievedAt: timestamp(r.retrievedAt, null),
    excerpt: trimmed(r.excerpt ?? r.snippet ?? r.summary, 4000),
    status: SOURCE_STATUSES.includes(r.status) ? r.status : 'supplied',
    sourceType: SOURCE_TYPES.includes(r.sourceType) ? r.sourceType : 'web',
    trustTier: SOURCE_TRUST_TIERS.includes(r.trustTier) ? r.trustTier : 'unverified',
    approval,
    approvalBasis: trimmed(r.approvalBasis, 80),
    approvedForPublic: normalizeApprovedForPublic(r.approvedForPublic),
    visibility: normalizeVisibility(r),
    tags: tagList(r.tags),
    sourceRefs: stringList(r.sourceRefs, { maxItems: 50, maxLen: 500 }),
    origin: trimmed(r.origin, 60) || 'user',
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createSource = normalizeSource;

export function validateSource(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'Source', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.title) && !trimmed(record.url)) err(errors, 'empty_source', 'Source needs a title or url', { field: 'title' });
  if (record.url) {
    try {
      const url = new URL(record.url);
      if (!/^https?:$/.test(url.protocol)) err(errors, 'invalid_url_scheme', 'Source.url must be http(s)', { field: 'url' });
    } catch {
      err(errors, 'invalid_url', 'Source.url is not a valid URL', { field: 'url' });
    }
  } else if (record.sourceType !== 'internal' && record.sourceType !== 'user') {
    warn(warnings, 'missing_url', 'Source has no URL and is not marked internal/user', { field: 'url' });
  }
  if (!APPROVAL_STATUSES.includes(record.approval)) err(errors, 'invalid_approval', `Source.approval must be one of ${APPROVAL_STATUSES.join(', ')}`, { field: 'approval' });
  if (!VISIBILITY_LEVELS.includes(record.visibility)) err(errors, 'invalid_visibility', `Source.visibility must be one of ${VISIBILITY_LEVELS.join(', ')}`, { field: 'visibility' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* Project (canonical + v2-compatible legacy collections preserved)           */
/* -------------------------------------------------------------------------- */

function normalizeDrafts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const draft of list) {
    if (!isPlainObject(draft) || typeof draft.id !== 'string' || typeof draft.text !== 'string') continue;
    const parts = Array.isArray(draft.parts) && draft.parts.length > 1 && draft.parts.every((part) => typeof part === 'string')
      ? draft.parts.slice()
      : undefined;
    out.push({ ...cloneDeep(draft), variantKey: typeof draft.variantKey === 'string' ? draft.variantKey : 'variant.direct', platform: PLATFORMS[draft.platform] ? draft.platform : 'linkedin', parts });
  }
  return out;
}

function normalizePosts(list) {
  if (!Array.isArray(list)) return [];
  const now = Date.now();
  const out = [];
  for (const post of list) {
    if (!isPlainObject(post) || typeof post.id !== 'string' || typeof post.text !== 'string') continue;
    const parts = Array.isArray(post.parts) && post.parts.length > 1 && post.parts.every((part) => typeof part === 'string')
      ? post.parts.slice()
      : undefined;
    out.push({
      id: post.id,
      sourceDraftId: typeof post.sourceDraftId === 'string' ? post.sourceDraftId : '',
      text: post.text,
      parts,
      platform: PLATFORMS[post.platform] ? post.platform : 'linkedin',
      variantKey: typeof post.variantKey === 'string' ? post.variantKey : 'variant.direct',
      edited: Boolean(post.edited),
      baseText: typeof post.baseText === 'string' ? post.baseText : undefined,
      status: LEGACY_STATUSES.includes(post.status) ? post.status : 'draft',
      createdAt: Number.isFinite(post.createdAt) ? post.createdAt : now,
      updatedAt: Number.isFinite(post.updatedAt) ? post.updatedAt : now,
      lastUsedAt: Number.isFinite(post.lastUsedAt) ? post.lastUsedAt : null,
      usageCount: Number.isFinite(post.usageCount) ? post.usageCount : 0,
      scheduledAt: Number.isFinite(post.scheduledAt) ? post.scheduledAt : null,
      usedCta: typeof post.usedCta === 'string' ? post.usedCta : '',
      finalText: typeof post.finalText === 'string' ? post.finalText : '',
      lastAction: typeof post.lastAction === 'string' ? post.lastAction : '',
    });
  }
  return out;
}

function normalizeMemory(list, options = {}) {
  if (!Array.isArray(list)) return [];
  const now = nowFrom(options);
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || (typeof item.title !== 'string' && typeof item.detail !== 'string')) continue;
    out.push({
      id: item.id,
      title: typeof item.title === 'string' ? item.title : '',
      detail: typeof item.detail === 'string' ? item.detail : '',
      useInDrafts: item.useInDrafts !== false,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : now,
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
    });
  }
  return out;
}

function normalizeCtas(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const cta of list) {
    if (!isPlainObject(cta) || typeof cta.id !== 'string' || typeof cta.text !== 'string') continue;
    out.push({
      id: cta.id,
      label: typeof cta.label === 'string' && cta.label.trim() ? cta.label : cta.text.slice(0, 40),
      text: cta.text,
      url: typeof cta.url === 'string' ? cta.url : '',
    });
  }
  return out;
}

function normalizeBrand(raw) {
  const b = isPlainObject(raw) ? raw : {};
  return { website: text(b.website, 500), industry: text(b.industry, 200) };
}

function normalizeAccounts(raw) {
  const out = {};
  for (const id of PLATFORM_IDS) {
    const account = isPlainObject(raw) && isPlainObject(raw[id]) ? raw[id] : {};
    out[id] = { handle: text(account.handle, 160), webhookUrl: text(account.webhookUrl, 1000) };
  }
  return out;
}

/**
 * Canonical Project. Keeps the v2 project fields (brief, drafts, posts, memory, style,
 * ctas, brand, accounts, generatedBrief, socialLinks, writerTask, purpose) so the Studio
 * can keep rendering a canonical project, and adds the v3 links (`brandId`, `authorId`,
 * `audienceId`, `schemaVersion`). Migration itself does NOT call this on original
 * projects — it preserves the original objects and only adds the new link fields.
 */
export function normalizeProject(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const type = PROJECT_TYPES.includes(r.type) ? r.type : 'social';
  const style = normalizeStyle(r.style);
  const brief = normalizeBrief(isPlainObject(r.brief) ? r.brief : {}, { now, platform: style.tone ? undefined : undefined });
  return {
    id: idFrom(r.id, 'project', options),
    schemaVersion: SCHEMA_VERSION,
    brandId: pickString(r.brandId, options.brandId),
    authorId: pickString(r.authorId, options.authorId),
    audienceId: pickString(r.audienceId, options.audienceId),
    name: trimmed(r.name, 200) || 'New project',
    description: trimmed(r.description, 2000),
    type,
    platform: type === 'social' ? (PLATFORMS[r.platform] ? r.platform : brief.platform) : null,
    purpose: trimmed(r.purpose, 1000),
    socialLinks: normalizeSocialLinks(r.socialLinks),
    writerTask: trimmed(r.writerTask, 8000),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
    brief,
    drafts: normalizeDrafts(r.drafts),
    generatedBrief: typeof r.generatedBrief === 'string' ? r.generatedBrief : null,
    posts: normalizePosts(r.posts),
    memory: normalizeMemory(r.memory, { now }),
    style,
    ctas: normalizeCtas(r.ctas),
    brand: normalizeBrand(r.brand),
    accounts: normalizeAccounts(r.accounts),
    origin: trimmed(r.origin, 60) || 'user',
  };
}
export const createProject = normalizeProject;

export function validateProject(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'Project', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.name)) err(errors, 'missing_name', 'Project.name is required', { field: 'name' });
  if (!PROJECT_TYPES.includes(record.type)) err(errors, 'invalid_type', `Project.type must be one of ${PROJECT_TYPES.join(', ')}`, { field: 'type' });
  if (typeof record.brandId !== 'string' || !record.brandId) warn(warnings, 'missing_brand_id', 'Project.brandId is not set', { field: 'brandId' });
  if (!isPlainObject(record.brief)) err(errors, 'invalid_brief', 'Project.brief must be an object', { field: 'brief' });
  if (!Array.isArray(record.posts)) err(errors, 'invalid_posts', 'Project.posts must be an array', { field: 'posts' });
  if (!Array.isArray(record.memory)) err(errors, 'invalid_memory', 'Project.memory must be an array', { field: 'memory' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* Content payloads: normalize + stable IDs + derivation                      */
/* -------------------------------------------------------------------------- */

const STABLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/**
 * Assign stable IDs to an array of content items. Existing valid, unique IDs are
 * preserved exactly (never renumbered); missing/invalid/duplicate IDs get the first
 * free `${prefix}${n}` (n starts at 1). Deterministic.
 * @template {{id?: string}} T
 * @param {T[]} items
 * @param {{ prefix: string, idField?: string }} options
 * @returns {{ items: T[], assigned: Array<{index:number,id:string}>, duplicates: string[] }}
 */
export function assignStableIds(items, { prefix = 'id', idField = 'id' } = {}) {
  if (!Array.isArray(items)) return { items: [], assigned: [], duplicates: [] };
  const used = new Set();
  const work = items.map((item) => (isPlainObject(item) ? { ...item } : { [idField]: undefined }));
  // First pass: keep every valid, unique existing ID and RESERVE it so generated IDs
  // can never steal it from a later item.
  const keep = new Array(work.length).fill(false);
  const duplicates = [];
  work.forEach((item, index) => {
    const id = typeof item[idField] === 'string' ? item[idField].trim() : '';
    if (id && STABLE_ID_RE.test(id) && !used.has(id)) {
      used.add(id);
      item[idField] = id;
      keep[index] = true;
    } else {
      if (id && used.has(id)) duplicates.push(id);
    }
  });
  const assigned = [];
  let cursor = 1;
  for (let index = 0; index < work.length; index += 1) {
    if (keep[index]) continue;
    let candidate = `${prefix}${cursor}`;
    while (used.has(candidate)) { cursor += 1; candidate = `${prefix}${cursor}`; }
    used.add(candidate);
    work[index][idField] = candidate;
    assigned.push({ index, id: candidate });
    cursor += 1;
  }
  return { items: work, assigned, duplicates };
}

/** @param {unknown} value */
export function normalizeHashtags(value) {
  let raw = [];
  if (Array.isArray(value)) raw = value;
  else if (typeof value === 'string') raw = value.split(/\s+/);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    let tag = item.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '');
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${tag}`);
    if (out.length >= 60) break;
  }
  return out;
}

/** Extract hashtags from text in order of first appearance. @param {unknown} text */
export function extractHashtags(textValue) {
  const s = typeof textValue === 'string' ? textValue : '';
  const matches = s.match(/(?:^|[\s(])#[\p{L}\p{N}_]+/gu) || [];
  const out = [];
  const seen = new Set();
  for (const m of matches) {
    const tag = m.trim().replace(/^\(/, '').replace(/[^\p{L}\p{N}_#]/gu, '');
    if (!tag || tag === '#') continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

const THREAD_PREFIX_RE = /^\((\d+)\s*\/\s*(\d+)\)\s*/;

/**
 * Renumber the derived `(i/n) ` prefix on thread parts. Parts without any prefix are
 * left untouched (no prefix is invented). Existing IDs are never changed. This is a
 * presentation/derivation rule: the numbering is derived from the part's position and
 * the current part count, so inserting/removing a part renumbers only the prefixes.
 * @param {{id:string,text:string}[]} parts
 */
export function renumberThreadParts(parts) {
  if (!Array.isArray(parts)) return { parts: [], renumbered: false };
  const anyPrefix = parts.some((part) => THREAD_PREFIX_RE.test(part.text || ''));
  if (!anyPrefix) return { parts: parts.map((part) => ({ ...part })), renumbered: false };
  const total = parts.length;
  let renumbered = false;
  const next = parts.map((part, index) => {
    const source = typeof part.text === 'string' ? part.text : '';
    const m = source.match(THREAD_PREFIX_RE);
    const body = m ? source.replace(THREAD_PREFIX_RE, '') : source;
    const prefix = `(${index + 1}/${total}) `;
    const updated = prefix + body;
    if (updated !== source) renumbered = true;
    return { ...part, text: updated };
  });
  return { parts: next, renumbered };
}

function normalizeParts(rawParts, rawText) {
  let list = Array.isArray(rawParts) ? rawParts : [];
  if (!list.length && typeof rawText === 'string' && rawText.trim()) {
    list = rawText.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  }
  const objects = list.map((part, index) => {
    if (typeof part === 'string') return { text: part };
    return isPlainObject(part) ? { id: part.id, text: typeof part.text === 'string' ? part.text : '' } : { text: '' };
  });
  return assignStableIds(objects, { prefix: 'p' }).items.map((part) => ({ id: part.id, text: part.text }));
}

/** Canonical social content. Post: `{type,format:'post',platform,text,hashtags}`. Thread: adds `parts:[{id,text}]` and derives `text` by joining parts with `\n\n`. */
export function normalizeSocialContent(raw) {
  const r = isPlainObject(raw) ? raw : {};
  const platform = PLATFORMS[r.platform] ? r.platform : 'linkedin';
  const rawParts = Array.isArray(r.parts) ? r.parts : [];
  const explicitFormat = typeof r.format === 'string' ? r.format.trim().toLowerCase() : '';
  const format = explicitFormat === 'thread' || (!explicitFormat && rawParts.length > 1) ? 'thread' : 'post';
  if (format === 'thread') {
    let parts = normalizeParts(rawParts, r.text);
    const renumbered = renumberThreadParts(parts);
    parts = renumbered.parts;
    const textValue = parts.map((part) => part.text).join('\n\n');
    return {
      type: 'social',
      format: 'thread',
      platform,
      text: textValue,
      parts,
      hashtags: normalizeHashtags([...(Array.isArray(r.hashtags) ? r.hashtags : []), ...extractHashtags(textValue)]),
    };
  }
  const textValue = typeof r.text === 'string' ? r.text : '';
  return {
    type: 'social',
    format: 'post',
    platform,
    text: textValue,
    hashtags: normalizeHashtags([...(Array.isArray(r.hashtags) ? r.hashtags : []), ...extractHashtags(textValue)]),
  };
}

function normalizeLinkList(list, { prefix = null } = {}) {
  if (!Array.isArray(list)) return [];
  const objs = list.filter(isPlainObject).map((item) => ({
    ...(prefix ? { id: item.id } : {}),
    label: trimmed(item.label ?? item.text, 300),
    url: trimmed(item.url ?? item.href, 2048),
    ...(item.description !== undefined ? { description: trimmed(item.description, 1000) } : {}),
  }));
  if (!prefix) return objs;
  return assignStableIds(objs, { prefix }).items;
}

/** Canonical website page content. Section IDs are stable (`s1…`, existing IDs preserved); FAQ IDs are stable (`f1…`). */
export function normalizeWebsiteContent(raw) {
  const r = isPlainObject(raw) ? raw : {};
  const rawSections = Array.isArray(r.sections) ? r.sections.filter(isPlainObject) : [];
  const sections = assignStableIds(rawSections.map((section) => ({
    id: section.id,
    type: trimmed(section.type, 40).toLowerCase() || 'other',
    heading: trimmed(section.heading ?? section.title, 400),
    body: trimmed(section.body ?? section.text ?? section.content, 12000),
    cta: trimmed(section.cta, 300),
  })), { prefix: 's' }).items;
  const rawFaqs = Array.isArray(r.faqs) ? r.faqs.filter(isPlainObject) : [];
  const faqs = assignStableIds(rawFaqs.map((faq) => ({
    id: faq.id,
    question: trimmed(faq.question ?? faq.q, 400),
    answer: trimmed(faq.answer ?? faq.a, 6000),
  })), { prefix: 'f' }).items;
  return {
    type: 'website',
    format: 'page',
    title: trimmed(r.title, 300),
    slug: trimmed(r.slug, 240),
    pageType: trimmed(r.pageType ?? r.page_type, 40).toLowerCase() || 'other',
    metaTitle: trimmed(r.metaTitle ?? r.seoTitle, 300),
    metaDescription: trimmed(r.metaDescription ?? r.description, 1000),
    sections,
    faqs,
    internalLinks: normalizeLinkList(r.internalLinks),
    warnings: stringList(r.warnings, { maxItems: 50, maxLen: 1000 }),
  };
}

function normalizeReferences(list) {
  if (!Array.isArray(list)) return [];
  const objs = list.filter(isPlainObject).map((ref) => ({
    id: ref.id,
    title: trimmed(ref.title ?? ref.label, 400),
    url: trimmed(ref.url ?? ref.href, 2048),
    sourceId: trimmed(ref.sourceId, 120),
    note: trimmed(ref.note, 1000),
  }));
  return assignStableIds(objs, { prefix: 'r' }).items;
}

/** Canonical blog article content. Block IDs are stable (`b1…`); `outline` is derived from heading blocks when any exist. */
export function normalizeBlogContent(raw) {
  const r = isPlainObject(raw) ? raw : {};
  const rawBlocks = Array.isArray(r.blocks) ? r.blocks.filter(isPlainObject) : [];
  const blocks = assignStableIds(rawBlocks.map((block) => {
    const type = trimmed(block.type, 30).toLowerCase() || 'paragraph';
    const out = {
      id: block.id,
      type,
      text: typeof block.text === 'string' ? block.text.trim() : '',
    };
    if (type === 'heading') out.level = intIn(block.level, 2, 1, 6);
    if (type === 'list') {
      out.items = Array.isArray(block.items)
        ? block.items.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
        : String(out.text || '').split(/\n+/).map((item) => item.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean);
      out.text = out.items.join('\n');
    }
    if (type === 'code') {
      out.text = typeof block.text === 'string' ? block.text : '';
      out.language = trimmed(block.language, 40).toLowerCase();
    }
    return out;
  }), { prefix: 'b' }).items;
  const derivedOutline = blocks
    .filter((block) => block.type === 'heading')
    .map((block) => ({ id: block.id, heading: block.text, level: block.level }));
  let outline = derivedOutline;
  if (!derivedOutline.length && Array.isArray(r.outline)) {
    outline = assignStableIds(r.outline.filter(isPlainObject).map((item) => ({
      id: item.id,
      heading: trimmed(item.heading ?? item.text, 400),
      level: intIn(item.level, 2, 1, 6),
    })), { prefix: 'h' }).items;
  }
  return {
    type: 'blog',
    format: 'article',
    title: trimmed(r.title, 300),
    slug: trimmed(r.slug, 240),
    excerpt: trimmed(r.excerpt, 1000),
    seoTitle: trimmed(r.seoTitle ?? r.metaTitle, 300),
    metaDescription: trimmed(r.metaDescription, 1000),
    outline,
    blocks,
    references: normalizeReferences(r.references),
    internalLinks: normalizeLinkList(r.internalLinks),
    warnings: stringList(r.warnings, { maxItems: 50, maxLen: 1000 }),
  };
}

/** Normalize any canonical content payload by `type` (inferred when absent). */
export function normalizeContent(raw) {
  const r = isPlainObject(raw) ? raw : {};
  let type = PROJECT_TYPES.includes(r.type) ? r.type : '';
  if (!type) {
    if (Array.isArray(r.sections) || Array.isArray(r.faqs) || r.pageType !== undefined) type = 'website';
    else if (Array.isArray(r.blocks) || Array.isArray(r.references)) type = 'blog';
    else type = 'social';
  }
  if (type === 'website') return normalizeWebsiteContent(r);
  if (type === 'blog') return normalizeBlogContent(r);
  return normalizeSocialContent(r);
}

/* -------------------------------------------------------------------------- */
/* Text derivations                                                           */
/* -------------------------------------------------------------------------- */

/** Grapheme-aware character count (falls back to code points). Baseline for limits. */
export function countChars(value) {
  const s = typeof value === 'string' ? value : String(value ?? '');
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      const segmenter = countChars._segmenter || (countChars._segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' }));
      let count = 0;
      for (const _ of segmenter.segment(s)) count += 1;
      return count;
    } catch { /* fall through */ }
  }
  return Array.from(s).length;
}

/** Escape every HTML-significant character. This is the only sanitizer used by exports. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escape-only sanitizer. It does NOT allow-list rich HTML: every tag becomes text.
 * Use it for untrusted strings embedded in HTML; never emit model HTML unescaped.
 */
export function sanitizeHtml(value) {
  return escapeHtml(String(value ?? '').replace(/\u0000/g, ''));
}

/** Safe href for exported links: http(s), mailto, tel, root-relative only; otherwise '#'. */
export function safeHref(value) {
  const url = trimmed(value, 2048);
  if (!url) return '#';
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  if (/^(https?:|mailto:|tel:)/i.test(url)) {
    try { new URL(url); return url; } catch { return '#'; }
  }
  return '#';
}

function plainBlockText(block) {
  if (block.type === 'list') return (block.items || []).map((item) => `- ${item}`).join('\n');
  return block.text || '';
}

/** Plain-text rendering derived from the authoritative structured content. */
export function derivePlainText(content) {
  const c = normalizeContent(content);
  if (c.type === 'social') return c.text;
  if (c.type === 'website') {
    const parts = [];
    if (c.title) parts.push(c.title);
    for (const section of c.sections) {
      if (section.heading) parts.push(section.heading);
      if (section.body) parts.push(section.body);
      if (section.cta) parts.push(section.cta);
    }
    for (const faq of c.faqs) parts.push(`${faq.question}\n${faq.answer}`);
    return parts.filter(Boolean).join('\n\n');
  }
  const parts = [];
  if (c.title) parts.push(c.title);
  if (c.excerpt) parts.push(c.excerpt);
  for (const block of c.blocks) {
    const value = plainBlockText(block);
    if (value) parts.push(value);
  }
  return parts.filter(Boolean).join('\n\n');
}

function codeFence(textValue, language) {
  const value = String(textValue ?? '');
  const longest = (value.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language || ''}\n${value}\n${fence}`;
}

/** Markdown rendering derived from the authoritative structured content. */
export function deriveMarkdown(content) {
  const c = normalizeContent(content);
  if (c.type === 'social') return c.text;
  if (c.type === 'website') {
    const lines = [];
    if (c.title) lines.push(`# ${c.title}`);
    for (const section of c.sections) {
      if (section.heading) lines.push(`## ${section.heading}`);
      if (section.body) lines.push(section.body);
      if (section.cta) lines.push(`**${section.cta}**`);
    }
    if (c.faqs.length) {
      lines.push('## Frequently asked questions');
      for (const faq of c.faqs) lines.push(`### ${faq.question}`, faq.answer);
    }
    if (c.internalLinks.length) {
      lines.push('## Links');
      for (const link of c.internalLinks) lines.push(`- [${link.label || link.url}](${link.url})`);
    }
    return lines.filter((line) => line !== '').join('\n\n');
  }
  const lines = [];
  if (c.title) lines.push(`# ${c.title}`);
  if (c.excerpt) lines.push(`> ${c.excerpt}`);
  for (const block of c.blocks) {
    if (block.type === 'heading') {
      const level = Math.min(6, Math.max(2, block.level || 2));
      lines.push(`${'#'.repeat(level)} ${block.text}`);
    } else if (block.type === 'paragraph') {
      if (block.text) lines.push(block.text);
    } else if (block.type === 'list') {
      if (block.items && block.items.length) lines.push(block.items.map((item) => `- ${item}`).join('\n'));
    } else if (block.type === 'quote') {
      if (block.text) lines.push(block.text.split(/\n/).map((line) => `> ${line}`).join('\n'));
    } else if (block.type === 'code') {
      lines.push(codeFence(block.text, block.language));
    } else if (block.text) {
      lines.push(block.text);
    }
  }
  if (c.references.length) {
    lines.push('## References');
    c.references.forEach((ref, index) => {
      const label = ref.title || ref.url || ref.sourceId || `Reference ${index + 1}`;
      lines.push(`${index + 1}. ${ref.url ? `[${label}](${ref.url})` : label}`);
    });
  }
  if (c.internalLinks.length) {
    lines.push('## Links');
    for (const link of c.internalLinks) lines.push(`- [${link.label || link.url}](${link.url})`);
  }
  return lines.filter((line) => line !== '').join('\n\n');
}

function textBlockToHtml(value) {
  return escapeHtml(value).replace(/\r?\n/g, '<br>\n');
}

function linkListToHtml(links, className) {
  if (!links.length) return '';
  const items = links.map((link) => `<li><a href="${escapeHtml(safeHref(link.url))}" rel="noopener noreferrer">${escapeHtml(link.label || link.url)}</a></li>`).join('');
  return `<ul class="${className}">${items}</ul>`;
}

/**
 * Self-contained, fully escaped HTML fragment for a content payload. Every model/user
 * string goes through `escapeHtml`; hrefs go through `safeHref`. No script, style or
 * raw HTML from content is ever emitted.
 */
export function deriveHtml(content) {
  const c = normalizeContent(content);
  const type = c.type;
  if (type === 'social') {
    const parts = c.format === 'thread' && Array.isArray(c.parts)
      ? `<section class="thread">${c.parts.map((part) => `<div class="thread-part" data-part-id="${escapeHtml(part.id)}"><p>${textBlockToHtml(part.text)}</p></div>`).join('\n')}</section>`
      : `<div class="post-text"><p>${textBlockToHtml(c.text)}</p></div>`;
    return `<article class="social-writer-export" data-content-type="social" data-format="${escapeHtml(c.format)}" data-platform="${escapeHtml(c.platform)}">\n${parts}\n</article>`;
  }
  if (type === 'website') {
    const lines = ['<article class="social-writer-export" data-content-type="website" data-format="page">'];
    lines.push('<header>');
    lines.push(`<h1>${escapeHtml(c.title)}</h1>`);
    if (c.metaDescription) lines.push(`<p class="meta-description">${escapeHtml(c.metaDescription)}</p>`);
    lines.push('</header>');
    for (const section of c.sections) {
      lines.push(`<section data-section-id="${escapeHtml(section.id)}" data-section-type="${escapeHtml(section.type)}">`);
      if (section.heading) lines.push(`<h2>${escapeHtml(section.heading)}</h2>`);
      if (section.body) lines.push(`<p>${textBlockToHtml(section.body)}</p>`);
      if (section.cta) lines.push(`<p class="cta">${escapeHtml(section.cta)}</p>`);
      lines.push('</section>');
    }
    if (c.faqs.length) {
      lines.push('<section class="faqs" data-section-type="faq"><h2>Frequently asked questions</h2>');
      for (const faq of c.faqs) {
        lines.push(`<details data-faq-id="${escapeHtml(faq.id)}"><summary>${escapeHtml(faq.question)}</summary><p>${escapeHtml(faq.answer)}</p></details>`);
      }
      lines.push('</section>');
    }
    lines.push(linkListToHtml(c.internalLinks, 'internal-links'));
    lines.push('</article>');
    return lines.join('\n');
  }
  const lines = ['<article class="social-writer-export" data-content-type="blog" data-format="article">'];
  lines.push('<header>');
  lines.push(`<h1>${escapeHtml(c.title)}</h1>`);
  if (c.excerpt) lines.push(`<p class="excerpt">${escapeHtml(c.excerpt)}</p>`);
  lines.push('</header>');
  for (const block of c.blocks) {
    const idAttr = ` data-block-id="${escapeHtml(block.id)}"`;
    if (block.type === 'heading') {
      const level = Math.min(6, Math.max(2, block.level || 2));
      lines.push(`<h${level}${idAttr}>${escapeHtml(block.text)}</h${level}>`);
    } else if (block.type === 'paragraph') {
      lines.push(`<p${idAttr}>${textBlockToHtml(block.text)}</p>`);
    } else if (block.type === 'list') {
      const items = (block.items || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('');
      lines.push(`<ul${idAttr}>${items}</ul>`);
    } else if (block.type === 'quote') {
      lines.push(`<blockquote${idAttr}><p>${textBlockToHtml(block.text)}</p></blockquote>`);
    } else if (block.type === 'code') {
      const cls = block.language ? ` class="language-${escapeHtml(block.language)}"` : '';
      lines.push(`<pre${idAttr}><code${cls}>${escapeHtml(block.text)}</code></pre>`);
    } else {
      lines.push(`<p${idAttr}>${textBlockToHtml(block.text)}</p>`);
    }
  }
  if (c.references.length) {
    lines.push('<section class="references"><h2>References</h2><ol>');
    for (const ref of c.references) {
      const label = escapeHtml(ref.title || ref.url || ref.sourceId || 'Reference');
      const href = ref.url ? ` href="${escapeHtml(safeHref(ref.url))}"` : '';
      lines.push(`<li>${ref.url ? `<a${href} rel="noopener noreferrer">${label}</a>` : label}</li>`);
    }
    lines.push('</ol></section>');
  }
  lines.push(linkListToHtml(c.internalLinks, 'internal-links'));
  lines.push('</article>');
  return lines.join('\n');
}

/** Export bundle: markdown/html/plain derived from content, plus canonical JSON. */
export function deriveContentExports(content) {
  const canonical = normalizeContent(content);
  return {
    type: canonical.type,
    format: canonical.format,
    title: canonical.type === 'social' ? '' : canonical.title || '',
    markdown: deriveMarkdown(canonical),
    html: deriveHtml(canonical),
    plain: derivePlainText(canonical),
    json: JSON.stringify(canonical, null, 2),
  };
}

/** Structural content checks shared by revisions and editorial validators. */
export function validateContentShape(content) {
  const errors = [];
  const warnings = [];
  const c = normalizeContent(content);
  if (!content || typeof content !== 'object') {
    err(errors, 'not_an_object', 'Content must be an object');
    return validationResult(errors, warnings);
  }
  if (c.type === 'social') {
    if (!PLATFORMS[c.platform]) err(errors, 'unknown_platform', `Unknown platform: ${String(c.platform)}`, { field: 'platform' });
    if (c.format === 'thread') {
      if (!Array.isArray(c.parts) || c.parts.length < 2) err(errors, 'thread_needs_parts', 'A thread needs at least two parts', { field: 'parts' });
      const ids = new Set();
      for (const part of c.parts || []) {
        if (ids.has(part.id)) err(errors, 'duplicate_part_id', `Duplicate thread part id: ${part.id}`, { field: 'parts' });
        ids.add(part.id);
        if (!part.text || !part.text.trim()) err(errors, 'empty_part', `Thread part ${part.id} is empty`, { field: 'parts' });
      }
      if ((c.parts || []).map((p) => p.text).join('\n\n') !== c.text) {
        warn(warnings, 'thread_text_not_derived', 'Thread text is not the parts joined by a blank line; text is derived from parts', { field: 'text' });
      }
    } else if (!c.text || !c.text.trim()) {
      err(errors, 'empty_content', 'Post text is empty', { field: 'text' });
    }
  } else if (c.type === 'website') {
    if (!c.title) err(errors, 'missing_title', 'Website content needs a title', { field: 'title' });
    if (!c.sections.length) err(errors, 'missing_sections', 'Website content needs at least one section', { field: 'sections' });
    const ids = new Set();
    for (const section of c.sections) {
      if (ids.has(section.id)) err(errors, 'duplicate_section_id', `Duplicate section id: ${section.id}`, { field: 'sections' });
      ids.add(section.id);
      if (!section.heading && !section.body) err(errors, 'empty_section', `Section ${section.id} has no heading or body`, { field: 'sections' });
    }
  } else if (c.type === 'blog') {
    if (!c.title) err(errors, 'missing_title', 'Blog content needs a title', { field: 'title' });
    if (!c.blocks.length) err(errors, 'missing_blocks', 'Blog content needs at least one block', { field: 'blocks' });
    const ids = new Set();
    for (const block of c.blocks) {
      if (ids.has(block.id)) err(errors, 'duplicate_block_id', `Duplicate block id: ${block.id}`, { field: 'blocks' });
      ids.add(block.id);
      if (block.type === 'list') {
        if (!block.items || !block.items.length) err(errors, 'empty_list', `List block ${block.id} has no items`, { field: 'blocks' });
      } else if (typeof block.text !== 'string' || !block.text.trim()) {
        err(errors, 'empty_block', `Block ${block.id} (${block.type}) is empty`, { field: 'blocks' });
      }
    }
  }
  return { ...validationResult(errors, warnings), content: c };
}

/* -------------------------------------------------------------------------- */
/* ContentDocument / ContentRevision                                          */
/* -------------------------------------------------------------------------- */

/** Canonical editorial document. Editorial status is independent of scheduling, distribution and legacy usage. */
export function normalizeContentDocument(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const type = PROJECT_TYPES.includes(r.type) ? r.type : 'social';
  const legacyStatus = LEGACY_STATUSES.includes(r.legacyStatus) ? r.legacyStatus : (LEGACY_STATUSES.includes(r.status) ? r.status : null);
  const usageRaw = isPlainObject(r.usage) ? r.usage : {};
  const legacyUsageStatus = LEGACY_STATUSES.includes(usageRaw.status) ? usageRaw.status : (legacyStatus || '');
  // Round-2 project.documents use a usageStatus ('unused' / 'used'). Keep it verbatim on
  // the canonical document (top level + inside usage) while `usage.status` stays the
  // legacy draft|ready|used compatibility field. Post-derived documents fall back to
  // their legacy usage status so the field is always populated deterministically.
  const usageStatusValue = trimmed(r.usageStatus ?? usageRaw.usageStatus, 40) || (LEGACY_STATUSES.includes(legacyUsageStatus) ? legacyUsageStatus : '');
  const revisionIds = stringList(r.revisionIds, { maxItems: 1000, maxLen: 120 });
  const activeRevisionId = typeof r.activeRevisionId === 'string' && r.activeRevisionId.trim() ? r.activeRevisionId.trim() : (revisionIds[0] || '');
  if (activeRevisionId && !revisionIds.includes(activeRevisionId)) revisionIds.unshift(activeRevisionId);
  return {
    id: idFrom(r.id, 'doc', options),
    schemaVersion: SCHEMA_VERSION,
    projectId: pickString(r.projectId, options.projectId),
    brandId: pickString(r.brandId, options.brandId),
    type,
    format: trimmed(r.format, 30) || (type === 'website' ? 'page' : type === 'blog' ? 'article' : 'post'),
    title: trimmed(r.title, 400) || 'Untitled',
    platform: PLATFORMS[r.platform] ? r.platform : null,
    activeRevisionId,
    revisionIds,
    editorialStatus: EDITORIAL_STATUSES.includes(r.editorialStatus) ? r.editorialStatus : 'draft',
    legacyStatus,
    usageStatus: usageStatusValue,
    legacyPostId: trimmed(r.legacyPostId, 120),
    usage: {
      status: legacyUsageStatus,
      usageStatus: usageStatusValue,
      count: intIn(usageRaw.count ?? r.usageCount, 0, 0, 1000000),
      lastUsedAt: timestamp(usageRaw.lastUsedAt ?? r.lastUsedAt, null),
      usedCta: trimmed(usageRaw.usedCta ?? r.usedCta, 1000),
      finalText: trimmed(usageRaw.finalText ?? r.finalText, 20000),
      lastAction: trimmed(usageRaw.lastAction ?? r.lastAction, 60),
    },
    provenance: isPlainObject(r.provenance) ? cloneDeep(r.provenance) : { source: trimmed(r.origin, 60) || 'user' },
    tags: tagList(r.tags),
    origin: trimmed(r.origin, 60) || 'user',
    archivedAt: timestamp(r.archivedAt, null),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createContentDocument = normalizeContentDocument;

export function validateContentDocument(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'ContentDocument', errors, warnings)) return validationResult(errors, warnings);
  if (!PROJECT_TYPES.includes(record.type)) err(errors, 'invalid_type', `ContentDocument.type must be one of ${PROJECT_TYPES.join(', ')}`, { field: 'type' });
  if (!EDITORIAL_STATUSES.includes(record.editorialStatus)) err(errors, 'invalid_editorial_status', `ContentDocument.editorialStatus must be one of ${EDITORIAL_STATUSES.join(', ')}`, { field: 'editorialStatus' });
  if (!Array.isArray(record.revisionIds)) err(errors, 'invalid_revision_ids', 'ContentDocument.revisionIds must be an array', { field: 'revisionIds' });
  if (record.legacyStatus !== null && record.legacyStatus !== undefined && !LEGACY_STATUSES.includes(record.legacyStatus)) {
    err(errors, 'invalid_legacy_status', `ContentDocument.legacyStatus must be one of ${LEGACY_STATUSES.join(', ')} or null`, { field: 'legacyStatus' });
  }
  if (record.revisionIds && record.revisionIds.length && !record.revisionIds.includes(record.activeRevisionId)) {
    err(errors, 'active_revision_missing', 'ContentDocument.activeRevisionId is not in revisionIds', { field: 'activeRevisionId' });
  }
  if (record.editorialStatus === 'archived' && record.archivedAt === null) {
    warn(warnings, 'archived_without_timestamp', 'Archived document has no archivedAt timestamp', { field: 'archivedAt' });
  }
  if (record.editorialStatus !== 'archived' && record.archivedAt) {
    warn(warnings, 'archived_at_on_active_document', 'archivedAt is set but editorialStatus is not archived', { field: 'archivedAt' });
  }
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/**
 * Immutable content revision. `title` + canonical `content` are authoritative; plain
 * text, markdown and the content hash are derived and checked. Deep-frozen on creation.
 * Editing content requires creating a NEW revision — never mutate this object.
 */
export function normalizeContentRevision(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const content = normalizeContent(r.content);
  const title = trimmed(r.title, 400);
  const createdAt = timestamp(r.createdAt, now);
  const derivedPlain = derivePlainText(content);
  const derivedMarkdown = deriveMarkdown(content);
  const revision = {
    id: idFrom(r.id, 'rev', options),
    schemaVersion: SCHEMA_VERSION,
    documentId: pickString(r.documentId, options.documentId),
    parentRevisionId: r.parentRevisionId ? trimmed(r.parentRevisionId, 120) : null,
    revisionNumber: intIn(r.revisionNumber, 1, 1, 1000000),
    title,
    content,
    plainText: typeof r.plainText === 'string' && r.plainText === derivedPlain ? derivedPlain : derivedPlain,
    markdown: typeof r.markdown === 'string' && r.markdown === derivedMarkdown ? derivedMarkdown : derivedMarkdown,
    contentHash: hashObject({ title, content }),
    createdAt,
    updatedAt: createdAt,
    createdBy: trimmed(r.createdBy, 120) || 'local-user',
    runId: trimmed(r.runId, 120) || null,
    provider: trimmed(r.provider, 120) || null,
    model: trimmed(r.model, 160) || null,
    promptVersion: trimmed(r.promptVersion, 60) || null,
    registryVersion: trimmed(r.registryVersion, 60) || null,
    contextManifestId: trimmed(r.contextManifestId, 120) || null,
    warnings: stringList(r.warnings, { maxItems: 100, maxLen: 1000 }),
    sourceRefs: stringList(r.sourceRefs, { maxItems: 100, maxLen: 500 }),
    provenance: isPlainObject(r.provenance) ? cloneDeep(r.provenance) : {},
    immutable: true,
  };
  return deepFreeze(revision);
}
export const createContentRevision = normalizeContentRevision;

export function validateContentRevision(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'ContentRevision', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.documentId)) err(errors, 'missing_document_id', 'ContentRevision.documentId is required', { field: 'documentId' });
  const shape = validateContentShape(record.content);
  for (const issue of shape.errors) errors.push(issue);
  for (const issue of shape.warnings) warnings.push(issue);
  if (record.immutable !== true) err(errors, 'not_marked_immutable', 'ContentRevision.immutable must be true', { field: 'immutable' });
  if (record.content) {
    const expectedHash = hashObject({ title: record.title || '', content: normalizeContent(record.content) });
    if (record.contentHash !== expectedHash) {
      err(errors, 'content_hash_mismatch', 'ContentRevision.contentHash does not match title+content (revision was modified?)', { field: 'contentHash' });
    }
    if (record.plainText !== derivePlainText(record.content)) warn(warnings, 'plain_text_out_of_sync', 'ContentRevision.plainText differs from derived plain text', { field: 'plainText' });
    if (record.markdown !== deriveMarkdown(record.content)) warn(warnings, 'markdown_out_of_sync', 'ContentRevision.markdown differs from derived markdown', { field: 'markdown' });
  }
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* ContextManifest                                                            */
/* -------------------------------------------------------------------------- */

export function normalizeContextManifest(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const budget = isPlainObject(r.budget) ? cloneDeep(r.budget) : { maxTokens: null, estimatedTokens: 0 };
  return {
    id: idFrom(r.id ?? r.manifestId, 'ctx', options),
    schemaVersion: SCHEMA_VERSION,
    projectId: pickString(r.projectId, options.projectId),
    brandId: pickString(r.brandId, options.brandId),
    // Round 9: id of the User Intelligence Profile used for this context ('' when none).
    userProfileId: pickString(r.userProfileId),
    agentId: pickString(r.agentId, options.agentId),
    runId: trimmed(r.runId, 120) || null,
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
    selectedIds: stringList(r.selectedIds, { maxItems: 2000, maxLen: 160 }),
    selected: isPlainObject(r.selected) ? cloneDeep(r.selected) : { knowledge: [], examples: [], preferences: [], evidence: [], restrictions: [], userProfile: [] },
    omitted: Array.isArray(r.omitted) ? r.omitted.filter(isPlainObject).map((item) => ({
      kind: trimmed(item.kind, 40) || 'unknown',
      id: trimmed(item.id, 160),
      reason: trimmed(item.reason, 80) || 'ineligible',
      ...(item.detail !== undefined ? { detail: trimmed(item.detail, 300) } : {}),
      ...(item.estimatedTokens !== undefined ? { estimatedTokens: intIn(item.estimatedTokens, 0, 0, 1000000) } : {}),
    })) : [],
    promptVersion: trimmed(r.promptVersion, 60),
    registryVersion: trimmed(r.registryVersion, 60),
    researchMode: RESEARCH_MODES.includes(r.researchMode) ? r.researchMode : 'strict_brand',
    budget,
    missingFields: Array.isArray(r.missingFields) ? cloneDeep(r.missingFields) : [],
    conflicts: Array.isArray(r.conflicts) ? cloneDeep(r.conflicts) : [],
    warnings: Array.isArray(r.warnings) ? cloneDeep(r.warnings) : [],
    inputHash: trimmed(r.inputHash, 64) || '',
  };
}
export const createContextManifest = normalizeContextManifest;

export function validateContextManifest(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'ContextManifest', errors, warnings)) return validationResult(errors, warnings);
  if (!Array.isArray(record.selectedIds)) err(errors, 'invalid_selected_ids', 'ContextManifest.selectedIds must be an array', { field: 'selectedIds' });
  if (record.userProfileId !== undefined && typeof record.userProfileId !== 'string') err(errors, 'invalid_user_profile_id', 'ContextManifest.userProfileId must be a string', { field: 'userProfileId' });
  if (!Array.isArray(record.omitted)) err(errors, 'invalid_omitted', 'ContextManifest.omitted must be an array', { field: 'omitted' });
  if (!RESEARCH_MODES.includes(record.researchMode)) err(errors, 'invalid_research_mode', `ContextManifest.researchMode must be one of ${RESEARCH_MODES.join(', ')}`, { field: 'researchMode' });
  if (!record.promptVersion) err(errors, 'missing_prompt_version', 'ContextManifest.promptVersion is required', { field: 'promptVersion' });
  if (!record.registryVersion) err(errors, 'missing_registry_version', 'ContextManifest.registryVersion is required', { field: 'registryVersion' });
  if (!isPlainObject(record.budget)) err(errors, 'invalid_budget', 'ContextManifest.budget must be an object', { field: 'budget' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* AgentRun                                                                   */
/* -------------------------------------------------------------------------- */

export function normalizeAgentRun(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const startedAt = timestamp(r.startedAt ?? r.createdAt, now);
  return {
    id: idFrom(r.id, 'run', options),
    schemaVersion: SCHEMA_VERSION,
    requestId: trimmed(r.requestId, 120),
    projectId: pickString(r.projectId, options.projectId),
    brandId: pickString(r.brandId, options.brandId),
    agentId: pickString(r.agentId, options.agentId),
    kind: AGENT_RUN_KINDS.includes(r.kind) ? r.kind : 'generate',
    status: AGENT_RUN_STATUSES.includes(r.status) ? r.status : 'queued',
    researchMode: RESEARCH_MODES.includes(r.researchMode) ? r.researchMode : 'strict_brand',
    promptVersion: trimmed(r.promptVersion, 60),
    registryVersion: trimmed(r.registryVersion, 60),
    contextManifestId: trimmed(r.contextManifestId, 120),
    provider: trimmed(r.provider, 120),
    model: trimmed(r.model, 160),
    startedAt,
    completedAt: timestamp(r.completedAt, null),
    latencyMs: nullableInt(r.latencyMs, 0, 3600000),
    usage: isPlainObject(r.usage) ? {
      inputTokens: nullableInt(r.usage.inputTokens, 0, 100000000),
      outputTokens: nullableInt(r.usage.outputTokens, 0, 100000000),
    } : null,
    error: isPlainObject(r.error) ? { code: trimmed(r.error.code, 80) || 'error', message: trimmed(r.error.message, 1000) } : null,
    warnings: stringList(r.warnings, { maxItems: 100, maxLen: 1000 }),
    documentIds: stringList(r.documentIds, { maxItems: 100, maxLen: 120 }),
    revisionIds: stringList(r.revisionIds, { maxItems: 100, maxLen: 120 }),
    createdAt: timestamp(r.createdAt, startedAt),
    updatedAt: timestamp(r.updatedAt, timestamp(r.completedAt, startedAt)),
  };
}
export const createAgentRun = normalizeAgentRun;

export function validateAgentRun(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'AgentRun', errors, warnings)) return validationResult(errors, warnings);
  if (!AGENT_RUN_STATUSES.includes(record.status)) err(errors, 'invalid_status', `AgentRun.status must be one of ${AGENT_RUN_STATUSES.join(', ')}`, { field: 'status' });
  if (!AGENT_RUN_KINDS.includes(record.kind)) err(errors, 'invalid_kind', `AgentRun.kind must be one of ${AGENT_RUN_KINDS.join(', ')}`, { field: 'kind' });
  if (!AGENT_RUN_STATUSES.includes(record.status)) err(errors, 'invalid_status', 'AgentRun.status is invalid', { field: 'status' });
  if (record.status === 'completed' && record.completedAt === null) warn(warnings, 'completed_without_timestamp', 'Completed AgentRun has no completedAt', { field: 'completedAt' });
  if (record.status === 'failed' && !record.error) warn(warnings, 'failed_without_error', 'Failed AgentRun has no error object', { field: 'error' });
  if (record.error && !record.error.code) err(errors, 'invalid_error', 'AgentRun.error needs a code', { field: 'error' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* FeedbackEvent                                                              */
/* -------------------------------------------------------------------------- */

export function normalizeFeedbackEvent(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const rating = r.rating === null || r.rating === undefined || r.rating === '' ? null : intIn(r.rating, null, 1, 5);
  return {
    id: idFrom(r.id, 'fb', options),
    schemaVersion: SCHEMA_VERSION,
    projectId: pickString(r.projectId, options.projectId),
    brandId: pickString(r.brandId, options.brandId),
    documentId: trimmed(r.documentId, 120),
    revisionId: trimmed(r.revisionId, 120),
    runId: trimmed(r.runId, 120),
    authorId: trimmed(r.authorId, 120),
    signal: FEEDBACK_SIGNALS.includes(r.signal) ? r.signal : 'other',
    target: FEEDBACK_TARGETS.includes(r.target) ? r.target : 'revision',
    rating,
    reason: trimmed(r.reason, 1000),
    comment: trimmed(r.comment, 2000),
    rule: trimmed(r.rule ?? r.suggestedRule ?? r.preferenceRule, 500),
    before: trimmed(r.before, 20000),
    after: trimmed(r.after, 20000),
    actor: trimmed(r.actor, 120) || 'local-user',
    source: trimmed(r.source, 60) || 'user',
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createFeedbackEvent = normalizeFeedbackEvent;

export function validateFeedbackEvent(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'FeedbackEvent', errors, warnings)) return validationResult(errors, warnings);
  if (!FEEDBACK_SIGNALS.includes(record.signal)) err(errors, 'invalid_signal', `FeedbackEvent.signal must be one of ${FEEDBACK_SIGNALS.join(', ')}`, { field: 'signal' });
  if (!FEEDBACK_TARGETS.includes(record.target)) err(errors, 'invalid_target', `FeedbackEvent.target must be one of ${FEEDBACK_TARGETS.join(', ')}`, { field: 'target' });
  if (record.rating !== null && record.rating !== undefined && !(Number.isInteger(record.rating) && record.rating >= 1 && record.rating <= 5)) {
    err(errors, 'invalid_rating', 'FeedbackEvent.rating must be an integer 1–5 or null', { field: 'rating' });
  }
  if (!trimmed(record.reason) && !trimmed(record.comment) && !trimmed(record.rule) && !trimmed(record.before) && !trimmed(record.after)) {
    warn(warnings, 'empty_feedback', 'FeedbackEvent carries no reason, comment, rule or text diff', { field: 'reason' });
  }
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* WritingPreference                                                          */
/* -------------------------------------------------------------------------- */

export function normalizeWritingPreference(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const scope = PREFERENCE_SCOPES.includes(r.scope) ? r.scope : (r.projectId || options.projectId ? 'project' : r.authorId || options.authorId ? 'author' : 'project');
  const status = PREFERENCE_STATUSES.includes(r.status) ? r.status : 'proposed';
  const history = Array.isArray(r.history) ? r.history.filter(isPlainObject).map((entry) => ({
    status: PREFERENCE_STATUSES.includes(entry.status) ? entry.status : 'proposed',
    at: timestamp(entry.at, now),
    actor: trimmed(entry.actor, 120) || 'local-user',
    reason: trimmed(entry.reason, 500),
  })) : [];
  return {
    id: idFrom(r.id, 'pref', options),
    schemaVersion: SCHEMA_VERSION,
    rule: trimmed(r.rule ?? r.text, 500),
    kind: PREFERENCE_KINDS.includes(r.kind) ? r.kind : 'prefer',
    scope,
    projectId: pickString(r.projectId, options.projectId),
    authorId: pickString(r.authorId, options.authorId),
    brandId: pickString(r.brandId, options.brandId),
    status,
    confidence: typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? Math.max(0, Math.min(1, r.confidence)) : 0,
    supportCount: intIn(r.supportCount, 0, 0, 1000000),
    againstCount: intIn(r.againstCount, 0, 0, 1000000),
    distinctTargets: intIn(r.distinctTargets, 0, 0, 1000000),
    feedbackIds: stringList(r.feedbackIds, { maxItems: 1000, maxLen: 120 }),
    source: trimmed(r.source, 60) || 'feedback',
    approvalBasis: trimmed(r.approvalBasis, 80),
    visibility: normalizeVisibility(r),
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
    approvedAt: timestamp(r.approvedAt, null),
    approvedBy: trimmed(r.approvedBy, 120),
    decidedAt: timestamp(r.decidedAt, null),
    decisionReason: trimmed(r.decisionReason, 500),
    previousStatus: PREFERENCE_STATUSES.includes(r.previousStatus) ? r.previousStatus : null,
    history,
  };
}
export const createWritingPreference = normalizeWritingPreference;

export function validateWritingPreference(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'WritingPreference', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.rule)) err(errors, 'missing_rule', 'WritingPreference.rule is required', { field: 'rule' });
  if (!PREFERENCE_SCOPES.includes(record.scope)) err(errors, 'invalid_scope', `WritingPreference.scope must be one of ${PREFERENCE_SCOPES.join(', ')}`, { field: 'scope' });
  if (!PREFERENCE_STATUSES.includes(record.status)) err(errors, 'invalid_status', `WritingPreference.status must be one of ${PREFERENCE_STATUSES.join(', ')}`, { field: 'status' });
  if (record.scope === 'project' && !trimmed(record.projectId)) err(errors, 'missing_project_id', 'A project-scoped preference needs projectId', { field: 'projectId' });
  if (record.scope === 'author' && !trimmed(record.authorId)) err(errors, 'missing_author_id', 'An author-scoped preference needs authorId', { field: 'authorId' });
  if (record.scope === 'brand' && !trimmed(record.brandId)) err(errors, 'missing_brand_id', 'A brand-scoped preference needs brandId', { field: 'brandId' });
  if (!(record.confidence >= 0 && record.confidence <= 1)) err(errors, 'invalid_confidence', 'WritingPreference.confidence must be between 0 and 1', { field: 'confidence' });
  if (record.status === 'approved' && record.approvedAt === null) warn(warnings, 'approved_without_timestamp', 'Approved preference has no approvedAt', { field: 'approvedAt' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* SchedulePublication                                                        */
/* -------------------------------------------------------------------------- */

export function emptyDistribution(status = 'not_dispatched', now = Date.now()) {
  return {
    status: DISTRIBUTION_STATUSES.includes(status) ? status : 'not_dispatched',
    attemptCount: 0,
    externalId: '',
    permalink: '',
    lastError: '',
    lastAttemptAt: null,
    updatedAt: now,
  };
}

export function normalizeSchedulePublication(raw, options = {}) {
  const r = isPlainObject(raw) ? raw : {};
  const now = nowFrom(options);
  const scheduledFor = timestamp(r.scheduledFor ? r.scheduledFor : r.scheduledAt, null);
  const scheduleStatus = SCHEDULE_STATUSES.includes(r.scheduleStatus)
    ? r.scheduleStatus
    : scheduledFor !== null ? 'scheduled' : 'unscheduled';
  const distRaw = isPlainObject(r.distribution) ? r.distribution : {};
  const distStatus = DISTRIBUTION_STATUSES.includes(distRaw.status)
    ? distRaw.status
    : DISTRIBUTION_STATUSES.includes(r.distributionStatus) ? r.distributionStatus : 'not_dispatched';
  const distribution = {
    status: distStatus,
    attemptCount: intIn(distRaw.attemptCount ?? r.attemptCount, 0, 0, 1000000),
    externalId: trimmed(distRaw.externalId, 300),
    permalink: trimmed(distRaw.permalink, 2048),
    lastError: trimmed(distRaw.lastError, 1000),
    lastAttemptAt: timestamp(distRaw.lastAttemptAt, null),
    updatedAt: timestamp(distRaw.updatedAt, now),
  };
  return {
    id: idFrom(r.id, 'sched', options),
    schemaVersion: SCHEMA_VERSION,
    projectId: pickString(r.projectId, options.projectId),
    brandId: pickString(r.brandId, options.brandId),
    documentId: trimmed(r.documentId, 120),
    revisionId: trimmed(r.revisionId, 120),
    platform: PLATFORMS[r.platform] ? r.platform : null,
    scheduledFor,
    timezone: trimmed(r.timezone, 80),
    scheduleStatus,
    distributionStatus: distribution.status,
    distribution,
    cancelledAt: timestamp(r.cancelledAt, null),
    publishedAt: timestamp(r.publishedAt, null),
    legacyScheduledAt: timestamp(r.legacyScheduledAt ?? r.scheduledAt, null),
    legacyLastAction: trimmed(r.legacyLastAction, 60),
    notes: trimmed(r.notes, 1000),
    origin: trimmed(r.origin, 60) || 'user',
    createdAt: timestamp(r.createdAt, now),
    updatedAt: timestamp(r.updatedAt, timestamp(r.createdAt, now)),
  };
}
export const createSchedulePublication = normalizeSchedulePublication;

export function validateSchedulePublication(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'SchedulePublication', errors, warnings)) return validationResult(errors, warnings);
  if (!trimmed(record.documentId)) err(errors, 'missing_document_id', 'SchedulePublication.documentId is required', { field: 'documentId' });
  if (!SCHEDULE_STATUSES.includes(record.scheduleStatus)) err(errors, 'invalid_schedule_status', `scheduleStatus must be one of ${SCHEDULE_STATUSES.join(', ')}`, { field: 'scheduleStatus' });
  if (!DISTRIBUTION_STATUSES.includes(record.distributionStatus)) err(errors, 'invalid_distribution_status', `distributionStatus must be one of ${DISTRIBUTION_STATUSES.join(', ')}`, { field: 'distributionStatus' });
  if (record.scheduleStatus === 'scheduled' && record.scheduledFor === null) err(errors, 'scheduled_without_time', 'A scheduled publication needs scheduledFor', { field: 'scheduledFor' });
  if (record.scheduleStatus === 'unscheduled' && record.scheduledFor !== null) warn(warnings, 'unscheduled_with_time', 'scheduleStatus is unscheduled but scheduledFor is set', { field: 'scheduledFor' });
  if (isPlainObject(record.distribution) && record.distribution.status !== record.distributionStatus) {
    err(errors, 'distribution_status_mismatch', 'distribution.status and distributionStatus differ', { field: 'distributionStatus' });
  }
  if (record.distributionStatus === 'published' && record.publishedAt === null) warn(warnings, 'published_without_timestamp', 'distributionStatus is published but publishedAt is null', { field: 'publishedAt' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/* -------------------------------------------------------------------------- */
/* Explicit-record factory aliases + generic dispatch                         */
/* -------------------------------------------------------------------------- */

export {
  normalizeUserProfile as createUserProfile,
  normalizeBrief as createBrief,
};

/** Map of kind → validator. */
export const VALIDATORS = Object.freeze({
  UserProfile: validateUserProfile,
  BrandWorkspace: validateBrandWorkspace,
  Project: validateProject,
  AuthorProfile: validateAuthorProfile,
  AudienceProfile: validateAudienceProfile,
  KnowledgeRecord: validateKnowledgeRecord,
  Source: validateSource,
  Brief: validateBrief,
  ContentDocument: validateContentDocument,
  ContentRevision: validateContentRevision,
  ContextManifest: validateContextManifest,
  AgentRun: validateAgentRun,
  FeedbackEvent: validateFeedbackEvent,
  WritingPreference: validateWritingPreference,
  SchedulePublication: validateSchedulePublication,
});

/** Validate a normalized Brief. */
export function validateBrief(record) {
  const errors = [];
  const warnings = [];
  if (!checkBaseRecord(record, 'Brief', errors, warnings)) return validationResult(errors, warnings);
  if (record.platform !== undefined && !PLATFORMS[record.platform]) err(errors, 'invalid_platform', `Brief.platform must be one of ${PLATFORM_IDS.join(', ')}`, { field: 'platform' });
  if (record.goal !== undefined && !GOALS.includes(record.goal)) err(errors, 'invalid_goal', `Brief.goal must be one of ${GOALS.join(', ')}`, { field: 'goal' });
  if (record.tone !== undefined && !TONES.includes(record.tone)) err(errors, 'invalid_tone', `Brief.tone must be one of ${TONES.join(', ')}`, { field: 'tone' });
  if (record.format !== undefined && !BRIEF_FORMATS.includes(record.format)) err(errors, 'invalid_format', `Brief.format must be one of ${BRIEF_FORMATS.join(', ')}`, { field: 'format' });
  if (!trimmed(record.topic)) warn(warnings, 'missing_topic', 'Brief.topic is empty', { field: 'topic' });
  checkTimestamps(record, errors, warnings);
  return validationResult(errors, warnings);
}

/**
 * Validate any canonical record by kind. Throws for an unknown kind (programmer error);
 * otherwise returns `{valid, errors, warnings}` and never throws for bad record data.
 * @param {keyof typeof VALIDATORS | string} kind
 * @param {unknown} record
 */
export function validateRecord(kind, record) {
  const validator = VALIDATORS[kind];
  if (typeof validator !== 'function') throw new Error(`validateRecord: unknown record kind "${kind}"`);
  return validator(record);
}

/** Throw a SchemaValidationError when `validateRecord(kind, record)` is invalid. */
export function assertValidRecord(kind, record) {
  const result = validateRecord(kind, record);
  if (!result.valid) {
    const error = new Error(`${kind} failed validation: ${result.errors.map((item) => item.code).join(', ')}`);
    error.name = 'SchemaValidationError';
    error.code = 'schema_validation_failed';
    error.kind = kind;
    error.errors = result.errors;
    error.warnings = result.warnings;
    throw error;
  }
  return result;
}

/** Two-way field defaults for assertions in tests / host normalization. */
export const RECORD_KINDS = Object.freeze(Object.keys(VALIDATORS));
