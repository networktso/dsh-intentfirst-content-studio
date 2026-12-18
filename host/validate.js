/** Request validation for the IntentFirst Content Studio Host routes. Pure functions; no I/O. */

import {
  AGENT_IDS, FUNNEL_STAGES, GOALS, LENGTHS, LIMITS, PAGE_TYPES, PLATFORMS, POVS, PROJECT_TYPES,
  RESEARCH_MODES, SECRET_KEY_PATTERN, SENTENCE_LENGTHS, SOCIAL_AGENTS, TONES, WRITING_FRAMEWORKS,
} from './config.js'
import { HostError } from './errors.js'
import {
  defaultPlatformsFor, isCalendarDate, isValidTimeZone,
} from './plan-utils.js'
import { isPlainObject, safeUrl } from './util.js'

/** Throw a 400 invalid_request HostError. */
function fail(message) {
  throw new HostError(400, 'invalid_request', message)
}

/** Require a plain object (undefined is an error unless a default is provided). */
function objectField(value, field, { defaultValue } = {}) {
  if (value === undefined || value === null) {
    if (defaultValue !== undefined) return defaultValue
    fail(`${field} must be an object.`)
  }
  if (!isPlainObject(value)) fail(`${field} must be an object.`)
  return value
}

/** Optional trimmed string with a length cap. */
function stringField(value, field, { max = 500, defaultValue = '' } = {}) {
  if (value === undefined || value === null) return defaultValue
  if (typeof value !== 'string') fail(`${field} must be a string.`)
  const text = value.trim()
  if (text.length > max) fail(`${field} is too long (max ${max} characters).`)
  return text
}

/** Optional boolean. */
function boolField(value, field, defaultValue) {
  if (value === undefined || value === null) return defaultValue
  if (typeof value !== 'boolean') fail(`${field} must be a boolean.`)
  return value
}

/** Optional boolean that stays undefined when absent (used for optional profile defaults). */
function optionalBoolField(value, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') fail(`${field} must be a boolean.`)
  return value
}

/** Optional enum; values are compared lowercased. */
function enumField(value, field, allowed, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue
  if (typeof value !== 'string') fail(`${field} must be a string.`)
  const normalized = value.trim().toLowerCase()
  if (!allowed.includes(normalized)) fail(`${field} must be one of: ${allowed.join(', ')}.`)
  return normalized
}

/** Optional non-negative integer within bounds. */
function intField(value, field, { min, max, defaultValue }) {
  if (value === undefined || value === null) return defaultValue
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(`${field} must be an integer.`)
  if (value < min || value > max) fail(`${field} must be between ${min} and ${max}.`)
  return value
}

/** Optional bounded integer that stays undefined when absent. */
function optionalIntField(value, field, min, max) {
  if (value === undefined || value === null) return undefined
  return intField(value, field, { min, max, defaultValue: undefined })
}

/** Optional array with an item cap. */
function arrayField(value, field, { max, defaultValue = [] } = {}) {
  if (value === undefined || value === null) return defaultValue
  if (!Array.isArray(value)) fail(`${field} must be an array.`)
  if (value.length > max) fail(`${field} may contain at most ${max} items.`)
  return value
}

/** Whitelist the project fields that may enter a prompt. Never copies unknown/secret keys. */
export function sanitizeProject(raw, field = 'context.project') {
  const source = objectField(raw, field, { defaultValue: {} })
  const brandRaw = objectField(source.brand, `${field}.brand`, { defaultValue: {} })
  const socialLinks = arrayField(source.socialLinks, `${field}.socialLinks`, { max: LIMITS.maxSocialLinks }).map((item, i) => {
    if (!isPlainObject(item)) fail(`${field}.socialLinks[${i}] must be an object.`)
    return {
      platform: stringField(item.platform, `${field}.socialLinks[${i}].platform`, { max: 30 }),
      url: stringField(item.url, `${field}.socialLinks[${i}].url`, { max: 1000 }),
    }
  })
  return {
    name: stringField(source.name, `${field}.name`, { max: 200 }),
    description: stringField(source.description, `${field}.description`, { max: 2000 }),
    purpose: stringField(source.purpose, `${field}.purpose`, { max: 1000 }),
    type: enumField(source.type, `${field}.type`, PROJECT_TYPES, ''),
    brand: {
      website: stringField(brandRaw.website, `${field}.brand.website`, { max: 500 }),
      industry: stringField(brandRaw.industry, `${field}.brand.industry`, { max: 200 }),
    },
    socialLinks,
    // Round 5: raw project time zone (used only for plan start-date defaults; not sent to prompts).
    timeZone: stringField(source.timeZone, `${field}.timeZone`, { max: 80 }),
  }
}

/** Whitelist brand memory entries. */
export function sanitizeMemory(raw, field = 'context.memory') {
  return arrayField(raw, field, { max: LIMITS.maxMemory }).map((item, i) => {
    if (!isPlainObject(item)) fail(`${field}[${i}] must be an object.`)
    return {
      title: stringField(item.title, `${field}[${i}].title`, { max: 300 }),
      detail: stringField(item.detail, `${field}[${i}].detail`, { max: 6000 }),
      useInDrafts: boolField(item.useInDrafts, `${field}[${i}].useInDrafts`, true),
    }
  })
}

/** Whitelist sources supplied in the request context. */
export function sanitizeSources(raw, field = 'context.sources', max = LIMITS.maxContextSources) {
  return arrayField(raw, field, { max }).map((item, i) => {
    if (!isPlainObject(item)) fail(`${field}[${i}] must be an object.`)
    const url = stringField(item.url, `${field}[${i}].url`, { max: 2048 })
    if (url !== '' && safeUrl(url) === undefined) {
      fail(`${field}[${i}].url must be an http(s), mailto: or tel: URL.`)
    }
    return {
      title: stringField(item.title, `${field}[${i}].title`, { max: 400 }),
      url,
      excerpt: stringField(item.excerpt, `${field}[${i}].excerpt`, { max: 4000 }),
    }
  })
}

/** Whitelist the project style rules used by the writing prompt. */
export function sanitizeStyle(raw, field = 'context.style') {
  const source = objectField(raw, field, { defaultValue: {} })
  return {
    tone: stringField(source.tone, `${field}.tone`, { max: 40 }),
    pov: enumField(source.pov, `${field}.pov`, POVS, 'neutral'),
    persona: stringField(source.persona, `${field}.persona`, { max: 600 }),
    sentenceLength: enumField(source.sentenceLength, `${field}.sentenceLength`, SENTENCE_LENGTHS, 'balanced'),
    emoji: boolField(source.emoji, `${field}.emoji`, true),
    hashtags: boolField(source.hashtags, `${field}.hashtags`, true),
    hashtagLimit: intField(source.hashtagLimit, `${field}.hashtagLimit`, { min: 0, max: 30, defaultValue: 0 }),
    bannedWords: stringField(source.bannedWords, `${field}.bannedWords`, { max: 1000 }),
    signature: stringField(source.signature, `${field}.signature`, { max: 500 }),
    voiceSample: stringField(source.voiceSample, `${field}.voiceSample`, { max: LIMITS.maxVoiceSample }),
  }
}

/**
 * Whitelist author and audience context. Round 3 extends these with the canonical
 * AuthorProfile/AudienceProfile fields the client now sends (id, POV/style defaults,
 * signature notes, audience name/locale/segments). Unknown keys are still dropped.
 */
export function sanitizeAuthor(raw) {
  const source = objectField(raw, 'context.author', { defaultValue: {} })
  return {
    id: stringField(source.id, 'context.author.id', { max: 128 }),
    name: stringField(source.name, 'context.author.name', { max: 200 }),
    role: stringField(source.role, 'context.author.role', { max: 200 }),
    background: stringField(source.background, 'context.author.background', { max: 2000 }),
    voiceTraits: stringField(source.voiceTraits, 'context.author.voiceTraits', { max: 1000 }),
    persona: stringField(source.persona, 'context.author.persona', { max: 600 }),
    signatureNotes: stringField(source.signatureNotes, 'context.author.signatureNotes', { max: 1000 }),
    pov: enumField(source.pov, 'context.author.pov', POVS, ''),
    tone: enumField(source.tone, 'context.author.tone', TONES, ''),
    sentenceLength: enumField(source.sentenceLength, 'context.author.sentenceLength', SENTENCE_LENGTHS, ''),
    emoji: optionalBoolField(source.emoji, 'context.author.emoji'),
    hashtags: optionalBoolField(source.hashtags, 'context.author.hashtags'),
    hashtagLimit: optionalIntField(source.hashtagLimit, 'context.author.hashtagLimit', 0, 30),
    bannedWords: stringField(source.bannedWords, 'context.author.bannedWords', { max: 1000 }),
    signature: stringField(source.signature, 'context.author.signature', { max: 500 }),
    voiceSample: stringField(source.voiceSample, 'context.author.voiceSample', { max: LIMITS.maxVoiceSample }),
  }
}

/** Whitelist audience context. */
export function sanitizeAudience(raw) {
  const source = objectField(raw, 'context.audience', { defaultValue: {} })
  const rawSegments = arrayField(source.segments, 'context.audience.segments', { max: 20 })
  const segments = rawSegments.map((item, i) => {
    if (typeof item !== 'string') fail(`context.audience.segments[${i}] must be a string.`)
    const text = item.trim()
    if (text.length > 200) fail(`context.audience.segments[${i}] is too long (max 200 characters).`)
    return text
  }).filter(Boolean)
  return {
    id: stringField(source.id, 'context.audience.id', { max: 128 }),
    name: stringField(source.name, 'context.audience.name', { max: 200 }),
    persona: stringField(source.persona, 'context.audience.persona', { max: 1000 }),
    painPoints: stringField(source.painPoints, 'context.audience.painPoints', { max: 2000 }),
    desiredOutcome: stringField(source.desiredOutcome, 'context.audience.desiredOutcome', { max: 1000 }),
    locale: stringField(source.locale, 'context.audience.locale', { max: 80 }),
    demographics: stringField(source.demographics, 'context.audience.demographics', { max: 1000 }),
    segments,
  }
}

/**
 * Round 9: optional user-provided personal profile accepted in request-fallback context.
 * Whitelisted fields only; unknown fields are dropped; privacyClassification is always
 * forced to 'local'. Canonical requests ignore client context and use canonical userProfiles[0].
 */
export function sanitizeUserProfile(raw, field = 'context.userProfile') {
  const source = objectField(raw, field, { defaultValue: {} })
  return {
    displayName: stringField(source.displayName, `${field}.displayName`, { max: 200 }),
    role: stringField(source.role, `${field}.role`, { max: 120 }),
    background: stringField(source.background, `${field}.background`, { max: 4000 }),
    expertise: stringField(source.expertise, `${field}.expertise`, { max: 2000 }),
    languages: stringField(source.languages, `${field}.languages`, { max: 300 }),
    communicationPreferences: stringField(source.communicationPreferences, `${field}.communicationPreferences`, { max: 1500 }),
    approvedViewpoints: stringField(source.approvedViewpoints, `${field}.approvedViewpoints`, { max: 4000 }),
    approvedExperiences: stringField(source.approvedExperiences, `${field}.approvedExperiences`, { max: 4000 }),
    restrictions: stringField(source.restrictions, `${field}.restrictions`, { max: 2000 }),
    privacyClassification: 'local',
  }
}

/** Whitelist writing examples, preferences, and source context. */
function sanitizeContextListFields(contextRaw) {
  const examples = arrayField(contextRaw.examples, 'context.examples', { max: LIMITS.maxExamples }).map((item, i) => {
    if (!isPlainObject(item)) fail(`context.examples[${i}] must be an object.`)
    return {
      title: stringField(item.title, `context.examples[${i}].title`, { max: 200 }),
      text: stringField(item.text, `context.examples[${i}].text`, { max: 6000 }),
    }
  })
  const preferences = arrayField(contextRaw.preferences, 'context.preferences', { max: LIMITS.maxPreferences }).map((item, i) => {
    if (!isPlainObject(item)) fail(`context.preferences[${i}] must be an object.`)
    return { rule: stringField(item.rule, `context.preferences[${i}].rule`, { max: 500 }) }
  })
  return { examples, preferences }
}

/** Validate and normalize the brief object shared by generate and validate. */
export function sanitizeBrief(raw, { defaultCount = 3 } = {}) {
  const briefRaw = objectField(raw, 'brief')
  return {
    instruction: stringField(briefRaw.instruction, 'brief.instruction', { max: 4000 }),
    topic: stringField(briefRaw.topic, 'brief.topic', { max: 300 }),
    keyMessage: stringField(briefRaw.keyMessage, 'brief.keyMessage', { max: 1000 }),
    audience: stringField(briefRaw.audience, 'brief.audience', { max: 500 }),
    platform: enumField(briefRaw.platform, 'brief.platform', PLATFORMS, ''),
    goal: enumField(briefRaw.goal, 'brief.goal', GOALS, 'educate'),
    tone: enumField(briefRaw.tone, 'brief.tone', TONES, 'friendly'),
    cta: stringField(briefRaw.cta, 'brief.cta', { max: 500 }),
    length: enumField(briefRaw.length, 'brief.length', LENGTHS, 'medium'),
    count: intField(briefRaw.count, 'brief.count', { min: 1, max: LIMITS.maxVariants, defaultValue: defaultCount }),
    // Round 7: advanced writing brief fields (all optional; empty = not specified). Unknown
    // fields are ignored; over-limit values are an explicit 400 naming the field.
    contentPillar: stringField(briefRaw.contentPillar, 'brief.contentPillar', { max: 300 }),
    funnelStage: enumField(briefRaw.funnelStage, 'brief.funnelStage', FUNNEL_STAGES, ''),
    painPoint: stringField(briefRaw.painPoint, 'brief.painPoint', { max: 1000 }),
    desiredOutcome: stringField(briefRaw.desiredOutcome, 'brief.desiredOutcome', { max: 1000 }),
    offer: stringField(briefRaw.offer, 'brief.offer', { max: 1000 }),
    objections: stringField(briefRaw.objections, 'brief.objections', { max: 2000 }),
    supportingEvidence: stringField(briefRaw.supportingEvidence, 'brief.supportingEvidence', { max: 6000 }),
    language: stringField(briefRaw.language, 'brief.language', { max: 80 }),
    framework: enumField(briefRaw.framework, 'brief.framework', WRITING_FRAMEWORKS, ''),
    sourceMaterial: stringField(briefRaw.sourceMaterial, 'brief.sourceMaterial', { max: 30_000 }),
    sourceTitle: stringField(briefRaw.sourceTitle, 'brief.sourceTitle', { max: 200 }),
    sourceDocumentId: stringField(briefRaw.sourceDocumentId, 'brief.sourceDocumentId', { max: 120 }),
    sourceRevisionId: stringField(briefRaw.sourceRevisionId, 'brief.sourceRevisionId', { max: 120 }),
  }
}

/** Validate and normalize the context object shared by generate and validate. */
export function sanitizeContext(raw, { allowMissing = false } = {}) {
  const contextRaw = objectField(raw, 'context', allowMissing ? { defaultValue: {} } : undefined)
  return {
    project: sanitizeProject(contextRaw.project),
    memory: sanitizeMemory(contextRaw.memory),
    style: sanitizeStyle(contextRaw.style),
    author: sanitizeAuthor(contextRaw.author),
    audience: sanitizeAudience(contextRaw.audience),
    userProfile: sanitizeUserProfile(contextRaw.userProfile),
    ...sanitizeContextListFields(contextRaw),
    sources: sanitizeSources(contextRaw.sources),
    researchMode: enumField(contextRaw.researchMode, 'context.researchMode', RESEARCH_MODES, 'strict_brand'),
  }
}

/**
 * Validate the top-level envelope shared by generate/validate. This is enough to decide
 * whether a canonical context source applies before any (possibly full-size) client context
 * is validated. Accepts the round-3 optional authorId/audienceId selectors.
 * @param {unknown} body parsed JSON body
 * @returns {{requestId:string, projectId:string, projectType:string, agentId:string, authorId:string, audienceId:string}}
 */
export function validateRequestEnvelope(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  const projectType = enumField(body.projectType, 'projectType', PROJECT_TYPES, '')
  if (projectType === '') fail(`projectType is required and must be one of: ${PROJECT_TYPES.join(', ')}.`)
  const agentId = enumField(body.agentId, 'agentId', AGENT_IDS, '')
  if (agentId === '') fail(`agentId is required and must be one of: ${AGENT_IDS.join(', ')}.`)
  if (projectType === 'social' && !SOCIAL_AGENTS.includes(agentId)) {
    fail(`agentId must be a social platform (${SOCIAL_AGENTS.join(', ')}) for a social project.`)
  }
  const authorId = stringField(body.authorId, 'authorId', { max: 128 })
  const audienceId = stringField(body.audienceId, 'audienceId', { max: 128 })
  return { requestId, projectId, projectType, agentId, authorId, audienceId }
}

/** Shared brief normalization for generate (social default count 3, writers 1). */
function generateBrief(body, projectType, agentId) {
  const brief = sanitizeBrief(body.brief, { defaultCount: projectType === 'social' ? 3 : 1 })
  if (projectType === 'social' && brief.platform === '') brief.platform = agentId
  return brief
}

/** Normalize the claims array for validate (strings ≤4000 chars or plain objects; ≤50). */
function sanitizeClaims(raw) {
  const claimsRaw = arrayField(raw, 'claims', { max: LIMITS.maxClaims })
  return claimsRaw.map((item, i) => {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text.length > 4000) fail(`claims[${i}] is too long (max 4000 characters).`)
      return text
    }
    if (isPlainObject(item)) return item
    fail(`claims[${i}] must be a string or an object.`)
    return ''
  })
}

/**
 * Validate and normalize a POST /api/social-writer.generate body (request-context path).
 * Only whitelisted fields are copied, so unrelated data (including credentials) never reaches a prompt.
 * @param {unknown} body parsed JSON body
 * @returns {object} clean request for the prompt and run record
 */
export function validateGenerateRequest(body) {
  const envelope = validateRequestEnvelope(body)
  const brief = generateBrief(body, envelope.projectType, envelope.agentId)
  const context = sanitizeContext(body.context)
  return { ...envelope, brief, context }
}

/**
 * Validate a generate body for the canonical-source path. The stored canonical records are
 * authoritative, so client context.project/memory/style/etc. are NOT validated or used here;
 * only the optional researchMode task override is read from context. Brief limits still apply.
 * @param {unknown} body parsed JSON body
 * @param {ReturnType<typeof validateRequestEnvelope>} [envelope]
 */
export function validateGenerateRequestCanonical(body, envelope = validateRequestEnvelope(body)) {
  const brief = generateBrief(body, envelope.projectType, envelope.agentId)
  const contextRaw = body.context === undefined || body.context === null
    ? {}
    : objectField(body.context, 'context', { defaultValue: {} })
  const researchMode = enumField(contextRaw.researchMode, 'context.researchMode', RESEARCH_MODES, 'strict_brand')
  return { ...envelope, brief, context: { researchMode } }
}

/**
 * Validate and normalize a POST /api/social-writer.validate body.
 * The content payload is left for the shared validators (bad content is a validation
 * outcome, not a malformed request). `claims` may be strings or structured claim objects.
 * @param {unknown} body parsed JSON body
 * @returns {object} clean validate request
 */
export function validateValidateRequest(body) {
  const envelope = validateRequestEnvelope(body)
  const content = objectField(body.content, 'content')
  const brief = sanitizeBrief(objectField(body.brief, 'brief', { defaultValue: {} }), { defaultCount: 1 })
  const context = sanitizeContext(body.context, { allowMissing: true })
  const claims = sanitizeClaims(body.claims)
  return { ...envelope, content, brief, context, claims }
}

/**
 * Validate a validate body for the canonical-source path: full content/claims/brief are
 * validated; client context fields are ignored except the optional researchMode override.
 * @param {unknown} body parsed JSON body
 * @param {ReturnType<typeof validateRequestEnvelope>} [envelope]
 */
export function validateValidateRequestCanonical(body, envelope = validateRequestEnvelope(body)) {
  const content = objectField(body.content, 'content')
  const brief = sanitizeBrief(objectField(body.brief, 'brief', { defaultValue: {} }), { defaultCount: 1 })
  const contextRaw = body.context === undefined || body.context === null
    ? {}
    : objectField(body.context, 'context', { defaultValue: {} })
  const researchMode = enumField(contextRaw.researchMode, 'context.researchMode', RESEARCH_MODES, 'strict_brand')
  const claims = sanitizeClaims(body.claims)
  return { ...envelope, content, brief, context: { researchMode }, claims }
}

/**
 * Validate and normalize a POST /api/social-writer.research body.
 * @param {unknown} body parsed JSON body
 * @returns {object} clean research request
 */
export function validateResearchRequest(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  const query = stringField(body.query, 'query', { max: 800 })
  if (query === '') fail('query is required.')
  const mode = enumField(body.mode, 'mode', RESEARCH_MODES, 'strict_brand')
  const contextRaw = objectField(body.context, 'context', { defaultValue: {} })
  const context = {
    project: sanitizeProject(contextRaw.project),
    memory: sanitizeMemory(contextRaw.memory),
    sources: sanitizeSources(contextRaw.sources, 'context.sources', LIMITS.maxContextSources),
    // Round 9: optional user profile for request-fallback research context (canonical mode
    // ignores client context and uses canonical userProfiles[0]).
    userProfile: sanitizeUserProfile(contextRaw.userProfile),
  }
  return { requestId, projectId, query, mode, context }
}

/**
 * Round-4 canonical research request: request contract unchanged. Client context is ignored
 * as research grounding (only the optional project-type hint is read, for a mismatch check:
 * additive top-level `projectType`, else `context.project.type` when valid). Query/mode are
 * still validated first so malformed requests are 400 even if the project is unknown.
 * @param {unknown} body parsed JSON body
 */
export function validateResearchRequestCanonical(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  const query = stringField(body.query, 'query', { max: 800 })
  if (query === '') fail('query is required.')
  const mode = enumField(body.mode, 'mode', RESEARCH_MODES, 'strict_brand')
  let requestedProjectType = enumField(body.projectType, 'projectType', PROJECT_TYPES, '')
  const contextRaw = body.context === undefined || body.context === null
    ? {}
    : objectField(body.context, 'context', { defaultValue: {} })
  if (requestedProjectType === '' && isPlainObject(contextRaw.project) && typeof contextRaw.project.type === 'string') {
    const hint = contextRaw.project.type.trim().toLowerCase()
    if (PROJECT_TYPES.includes(hint)) requestedProjectType = hint
  }
  return { requestId, projectId, query, mode, requestedProjectType }
}

/** Plan brief: free-form goal/tone/instructions; unknown fields dropped, bounded. */
function sanitizePlanBrief(raw) {
  const source = objectField(raw, 'brief', { defaultValue: {} })
  return {
    goal: stringField(source.goal, 'brief.goal', { max: 300 }),
    tone: stringField(source.tone, 'brief.tone', { max: 100 }),
    instructions: stringField(source.instructions, 'brief.instructions', { max: 4000 }),
  }
}

/**
 * Top-level fields shared by canonical and fallback calendar-plan requests:
 * requestId/projectId/days/startDate/platforms/projectType hint/brief/clientTimeZone and the
 * optional authorId/audienceId selectors. Context is intentionally not validated here.
 * Rejects malformed values with 400 naming the field. Unknown platform IDs are 400.
 */
export function validatePlanRequestFields(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  let days = LIMITS.planDefaultDays
  if (body.days !== undefined && body.days !== null) {
    if (typeof body.days !== 'number' || !Number.isInteger(body.days)) fail('days must be an integer.')
    if (body.days < LIMITS.planMinDays || body.days > LIMITS.planMaxDays) fail(`days must be between ${LIMITS.planMinDays} and ${LIMITS.planMaxDays}.`)
    days = body.days
  }
  let startDate = ''
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== '') {
    if (typeof body.startDate !== 'string') fail('startDate must be a string in YYYY-MM-DD format.')
    const trimmed = body.startDate.trim()
    if (!isCalendarDate(trimmed)) fail('startDate must be a real calendar date in YYYY-MM-DD format.')
    startDate = trimmed
  }
  let platforms = null
  if (body.platforms !== undefined && body.platforms !== null) {
    if (!Array.isArray(body.platforms)) fail('platforms must be an array of registered platform IDs.')
    if (body.platforms.length === 0) fail('platforms must contain at least one registered platform ID (or be omitted to use the project defaults).')
    const seen = new Set()
    platforms = []
    for (let i = 0; i < body.platforms.length; i += 1) {
      const raw = body.platforms[i]
      if (typeof raw !== 'string') fail(`platforms[${i}] must be a string.`)
      const id = raw.trim().toLowerCase()
      if (!AGENT_IDS.includes(id)) {
        fail(`platforms[${i}] ("${truncateForError(raw)}") is not a registered platform. Use one of: ${AGENT_IDS.join(', ')}.`)
      }
      if (!seen.has(id)) { seen.add(id); platforms.push(id) }
    }
  }
  let projectType = ''
  if (body.projectType !== undefined && body.projectType !== null && body.projectType !== '') {
    projectType = enumField(body.projectType, 'projectType', PROJECT_TYPES, '')
  }
  let clientTimeZone = ''
  if (body.clientTimeZone !== undefined && body.clientTimeZone !== null && body.clientTimeZone !== '') {
    if (typeof body.clientTimeZone !== 'string') fail('clientTimeZone must be a valid IANA time zone string.')
    const zone = body.clientTimeZone.trim()
    if (!isValidTimeZone(zone)) fail('clientTimeZone must be a valid IANA time zone.')
    clientTimeZone = zone
  }
  const brief = sanitizePlanBrief(body.brief)
  const authorId = stringField(body.authorId, 'authorId', { max: 128 })
  const audienceId = stringField(body.audienceId, 'audienceId', { max: 128 })
  return { requestId, projectId, days, startDate, platforms, projectType, clientTimeZone, brief, authorId, audienceId }
}

/** Small safe rendering of an invalid platform string inside an error message. */
function truncateForError(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 40)
}

/**
 * Fallback plan request: full request-context validation (raised Round-3 limits) + effective
 * project type (top-level hint, else context.project.type; required when no canonical store).
 * Defaults platforms per project type. Context timeZone is retained for start-date defaults.
 */
export function validatePlanRequest(body) {
  const fields = validatePlanRequestFields(body)
  if (fields.projectId === '') fail('projectId is required.')
  const context = sanitizeContext(body.context, { allowMissing: true })
  const projectType = fields.projectType || context.project.type || ''
  if (projectType === '') fail('projectType is required when no canonical project is available (or provide context.project.type).')
  const platforms = fields.platforms || defaultPlatformsFor(projectType)
  return { ...fields, projectType, platforms, context }
}

/**
 * Canonical plan request: client context fields are ignored; only the optional project-type
 * hint is read (top-level projectType, else context.project.type when valid).
 */
export function validatePlanRequestCanonical(body) {
  const fields = validatePlanRequestFields(body)
  let hint = fields.projectType
  const contextRaw = body.context === undefined || body.context === null
    ? {}
    : objectField(body.context, 'context', { defaultValue: {} })
  if (hint === '' && isPlainObject(contextRaw.project) && typeof contextRaw.project.type === 'string') {
    const type = contextRaw.project.type.trim().toLowerCase()
    if (PROJECT_TYPES.includes(type)) hint = type
  }
  return { ...fields, projectTypeHint: hint }
}

/**
 * Round-6 account verification request: {requestId?, projectId, platform}.
 * Platform must be one of the six social agents (website/blog are export-only).
 */
export function validateAccountVerifyRequest(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  if (projectId === '') fail('projectId is required.')
  if (typeof body.platform !== 'string' || body.platform.trim() === '') fail('platform is required.')
  const platform = body.platform.trim().toLowerCase()
  if (!SOCIAL_AGENTS.includes(platform)) fail(`platform must be one of: ${SOCIAL_AGENTS.join(', ')}.`)
  return { requestId, projectId, platform }
}

/**
 * Round-6 publish request: {requestId?, idempotencyKey, projectId, documentId, revisionId,
 * platform, expectedContentHash?}. Only social platforms are publishable; key must be
 * 8–128 chars with no control characters or surrounding whitespace.
 */
export function validatePublishRequest(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  const requestId = stringField(body.requestId, 'requestId', { max: 128 })
  if (typeof body.idempotencyKey !== 'string' || body.idempotencyKey === '') fail('idempotencyKey is required.')
  const idempotencyKey = body.idempotencyKey
  if (/[\u0000-\u001f\u007f]/.test(idempotencyKey)) fail('idempotencyKey must not contain control characters.')
  if (idempotencyKey !== idempotencyKey.trim()) fail('idempotencyKey must not have leading or trailing whitespace.')
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) fail('idempotencyKey must be between 8 and 128 characters.')
  const projectId = stringField(body.projectId, 'projectId', { max: 128 })
  if (projectId === '') fail('projectId is required.')
  const documentId = stringField(body.documentId, 'documentId', { max: 128 })
  if (documentId === '') fail('documentId is required.')
  const revisionId = stringField(body.revisionId, 'revisionId', { max: 128 })
  if (revisionId === '') fail('revisionId is required.')
  if (typeof body.platform !== 'string' || body.platform.trim() === '') fail('platform is required.')
  const platform = body.platform.trim().toLowerCase()
  if (!SOCIAL_AGENTS.includes(platform)) fail(`platform must be one of the social platforms: ${SOCIAL_AGENTS.join(', ')}. Only approved social documents can be published.`)
  let expectedContentHash = ''
  if (body.expectedContentHash !== undefined && body.expectedContentHash !== null) {
    if (typeof body.expectedContentHash !== 'string') fail('expectedContentHash must be a string when provided.')
    if (body.expectedContentHash.length > 128) fail('expectedContentHash must be at most 128 characters.')
    expectedContentHash = body.expectedContentHash.trim().toLowerCase().replace(/^sha256:/, '')
  }
  return { requestId, idempotencyKey, projectId, documentId, revisionId, platform, expectedContentHash }
}

/** Round-6 audit query: optional projectId and documentId filters (each ≤128 chars). */
export function validatePublishJobsQuery(url) {
  let parsed
  try { parsed = new URL(String(url), 'http://127.0.0.1') } catch { fail('The query string is not valid.') }
  const projectId = (parsed.searchParams.get('projectId') ?? '').trim()
  const documentId = (parsed.searchParams.get('documentId') ?? '').trim()
  if (projectId.length > 128) fail('projectId must be at most 128 characters.')
  if (documentId.length > 128) fail('documentId must be at most 128 characters.')
  return { projectId, documentId }
}

/**
 * Walk a parsed state object and return the JSON path of the first credential-looking key with a value.
 * Empty strings are ignored so cleared form fields do not block a backup.
 * @returns {string|undefined} path such as `projects[0].token`
 */
export function findSecretPath(value, prefix = 'state', depth = 0, seen = new Set()) {
  if (depth > 40 || value === null || typeof value !== 'object') return undefined
  if (seen.has(value)) return undefined
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findSecretPath(value[i], `${prefix}[${i}]`, depth + 1, seen)
      if (found) return found
    }
    return undefined
  }
  for (const [key, item] of Object.entries(value)) {
    const path = `${prefix}.${key}`
    if (SECRET_KEY_PATTERN.test(key)) {
      const hasValue = (typeof item === 'string' && item.trim() !== '')
        || (typeof item === 'number' && Number.isFinite(item))
        || (item !== null && typeof item === 'object')
      if (hasValue) return path
    }
    const found = findSecretPath(item, path, depth + 1, seen)
    if (found) return found
  }
  return undefined
}

/**
 * Validate a POST /api/social-writer.state body.
 * @param {unknown} body parsed JSON body
 * @returns {{state: object, expectedRevision: number|undefined, clientId: string}}
 */
export function validateStateWrite(body) {
  if (!isPlainObject(body)) fail('Request body must be a JSON object.')
  if (!isPlainObject(body.state)) fail('state must be a JSON object.')
  const state = body.state
  const versionOk = (typeof state.version === 'string' && state.version.trim() !== '')
    || (typeof state.version === 'number' && Number.isFinite(state.version))
  if (!versionOk) fail('state.version must be a non-empty string or number.')
  if (!Array.isArray(state.projects)) fail('state.projects must be an array.')
  let expectedRevision
  if (body.expectedRevision !== undefined && body.expectedRevision !== null) {
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
      fail('expectedRevision must be a non-negative integer.')
    }
    expectedRevision = body.expectedRevision
  }
  const clientId = stringField(body.clientId, 'clientId', { max: 128 })
  const secretPath = findSecretPath(state)
  if (secretPath !== undefined) {
    throw new HostError(400, 'secrets_not_allowed',
      `The Host state backup must not contain credentials or access tokens (found at ${secretPath}).`)
  }
  return { state, expectedRevision, clientId }
}

export { PAGE_TYPES }
