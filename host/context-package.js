/** Map a validated IntentFirst Content Studio request into the shared Context Builder and its response block. */

import {
  AgentRegistryError, buildContextPackage, renderContextForPrompt, resolveAgent, validateContextCompleteness,
} from '../shared/index.mjs'
import { HostError } from './errors.js'
import { hasUserProfileContent, isPlainObject, truncate } from './util.js'

/** Context prompt budget passed to the shared builder (Host-API default). */
export const CONTEXT_BUDGET = 4000

/**
 * Host requests without a projectId still get a stable, scoped package id.
 * The response/run metadata keep the client-supplied projectId separately.
 */
export const FALLBACK_PROJECT_ID = 'request-project'

/** User-facing clarification question for each Context Builder missing-field key. */
const MISSING_FIELD_QUESTIONS = Object.freeze({
  project: 'Which project is this content for?',
  topic: 'What is the main topic or angle for this content?',
  purpose: "What should this content achieve for the project's purpose?",
  audience: 'Who is the audience for this content?',
  author: 'Who should this content be attributed to? Add an author name and role.',
  keyMessage: 'What is the single most important message to communicate?',
  brandName: 'What brand name should the content use?',
  brandWorkspace: 'Can you add brand context such as positioning, value propositions, or restrictions?',
})

/** True when at least one string-valued field carries text. */
function hasAnyText(obj) {
  if (!isPlainObject(obj)) return false
  return Object.values(obj).some(value => typeof value === 'string' && value.trim() !== '')
}

/** Map an AgentRegistryError to a 400 with the shared machine code. */
function agentError(error) {
  if (error instanceof AgentRegistryError || (error && typeof error.code === 'string'
    && ['unknown_agent', 'agent_not_registered', 'invalid_agent_registration'].includes(error.code))) {
    return new HostError(400, error.code || 'invalid_agent', error.message || 'The requested agent is not available.')
  }
  return error
}

/** Choose a writing-preference kind the builder understands; plain rules stay 'prefer'. */
function preferenceKind(rule) {
  const text = String(rule ?? '')
  if (/\b(?:no|avoid|without|never use)\b[:\s]+(?:emojis?|hashtags?)\b/i.test(text)) return 'format'
  return 'prefer'
}

/**
 * Build the exact `buildContextPackage(input)` object for a validated Host request.
 *
 * Trusted-package mapping:
 * - `project` = validated request project + effective projectId/type;
 * - `brandWorkspace` = a scoped brand synthesised from the request project/brand/style
 *   (the Host has no stored v3 workspace in this slice);
 * - `memory` = legacy user memory (`useInDrafts:false` entries are excluded from drafting);
 * - `examples` / `preferences` / `sources` = request-supplied, user-curated arrays, stamped
 *   `approval:'approved'` / `status:'approved'` with `approvalBasis:'user-supplied'`;
 *   request-supplied sources are also `approvedForPublic:true`;
 * - `author` / `audience` are passed only when they carry text (missing profiles stay missing);
 * - `minRelevance: 0` keeps every approved request memory item eligible (the request is small
 *   and user-curated); the 4000-token budget still bounds the prompt and records omissions.
 *
 * @param {ReturnType<import('./validate.js').validateGenerateRequest>} req validated request
 * @returns {object} buildContextPackage input
 */
export function mapRequestToContextInput(req) {
  const projectId = req.projectId || FALLBACK_PROJECT_ID
  const style = req.context.style
  const project = {
    ...req.context.project,
    id: projectId,
    // The validated projectType is authoritative even when context.project.type is absent.
    type: req.projectType,
  }
  const brandWorkspace = {
    id: `brand-${projectId}`,
    name: project.name,
    description: project.description,
    purpose: project.purpose,
    website: project.brand.website,
    industry: project.brand.industry,
    voice: style,
    socialLinks: project.socialLinks,
    origin: 'request-context',
  }
  const memory = req.context.memory.filter(item => item.useInDrafts !== false && (item.title !== '' || item.detail !== ''))
  const examples = req.context.examples
    .filter(item => item.text !== '')
    .map((item, index) => ({
      id: `example-${index + 1}`,
      title: item.title,
      text: item.text,
      approval: 'approved',
      approvalBasis: 'user-supplied',
      approvedForPublic: true,
      visibility: 'internal',
      projectId,
      origin: 'user',
    }))
  const preferences = req.context.preferences
    .filter(item => item.rule !== '')
    .map((item, index) => ({
      id: `pref-${index + 1}`,
      rule: item.rule,
      kind: preferenceKind(item.rule),
      scope: 'project',
      projectId,
      status: 'approved',
      confidence: 1,
      approvalBasis: 'user-supplied',
      visibility: 'internal',
      source: 'user',
    }))
  const sources = req.context.sources.map((source, index) => ({
    id: `src-${index + 1}`,
    title: source.title,
    url: source.url,
    excerpt: source.excerpt,
    approval: 'approved',
    approvalBasis: 'user-supplied',
    approvedForPublic: true,
    visibility: 'internal',
    projectId,
    origin: 'user',
    // A URL-less supplied excerpt is a user source, not a web page.
    sourceType: source.url ? 'web' : 'user',
  }))

  const input = {
    project,
    projectId,
    brandWorkspace,
    brief: req.brief,
    agentId: req.agentId,
    researchMode: req.context.researchMode,
    memory,
    style,
    examples,
    preferences,
    sources,
    budget: CONTEXT_BUDGET,
    minRelevance: 0,
    includePrivate: false,
  }
  if (hasAnyText(req.context.author)) input.author = req.context.author
  if (hasAnyText(req.context.audience)) input.audience = req.context.audience
  // Round 9: optional user-provided profile for request-fallback mode. Canonical mode builds
  // its input from canonical userProfiles[0] instead (client context ignored).
  if (hasUserProfileContent(req.context.userProfile)) {
    input.userProfile = { id: 'user-local', ...req.context.userProfile }
  }
  return input
}

/** Extract the allowed URL set for link/claim validation from supplied context only. */
export function allowedUrlsFor(req, pkg) {
  const urls = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const url = value.trim()
    if (/^https?:\/\//i.test(url)) urls.add(url)
  }
  add(pkg.brandProfile.website)
  for (const link of pkg.brandProfile.socialLinks || []) add(link.url)
  for (const link of pkg.project.socialLinks || []) add(link.url)
  for (const source of pkg.evidenceSources || []) add(source.url)
  for (const source of req.context.sources || []) add(source.url)
  return [...urls]
}

/** Turn a built package into the response `context` block. */
export function contextResponseFrom(pkg) {
  return {
    manifestId: pkg.manifestId,
    selectedCount: Array.isArray(pkg.manifest.selectedIds) ? pkg.manifest.selectedIds.length : 0,
    omitted: pkg.manifest.omitted.map(item => ({
      id: item.id,
      kind: item.kind,
      reason: item.reason,
      ...(item.detail ? { detail: truncate(String(item.detail), 200) } : {}),
    })),
    missingFields: pkg.missingFields.map(item => ({
      key: item.key,
      field: item.field,
      severity: item.severity,
      message: truncate(item.message, 300),
    })),
    conflicts: pkg.conflicts,
    warnings: pkg.warnings.map(item => item.message),
  }
}

/** Clarification questions inferred from Context Builder missing fields. */
export function contextClarifications(pkg) {
  const out = []
  for (const item of pkg.missingFields) {
    const question = MISSING_FIELD_QUESTIONS[item.key]
    if (question && !out.includes(question)) out.push(question)
  }
  return out
}

/** Warnings derived from missing fields, conflicts, builder warnings, and omissions. */
export function contextWarnings(pkg) {
  const out = []
  const push = (text) => {
    if (typeof text === 'string' && text.trim() && !out.includes(text.trim())) out.push(text.trim())
  }
  for (const item of pkg.missingFields) push(item.message)
  for (const warning of pkg.warnings) push(warning.message)
  for (const conflict of pkg.conflicts) if (conflict.severity !== 'error') push(conflict.message)
  const omitted = pkg.manifest.omitted
  if (omitted.length > 0) {
    const reasons = [...new Set(omitted.map(item => item.reason))]
    push(`Context Builder omitted ${omitted.length} item(s) from the prompt (${reasons.join(', ')}); see context.omitted.`)
  }
  return out
}

/** Build the shared package for a validated request and a buildContextPackage input. */
export function buildContextPackageFor(req, input) {
  try {
    resolveAgent(req.agentId)
  } catch (error) {
    throw agentError(error)
  }
  let pkg
  try {
    pkg = buildContextPackage(input)
  } catch (error) {
    if (error instanceof AgentRegistryError) throw agentError(error)
    if (error && typeof error.code === 'string' && ['unknown_agent', 'agent_not_registered', 'invalid_agent_registration'].includes(error.code)) {
      throw agentError(error)
    }
    if (error && error.name === 'ContextBuilderError') {
      throw new HostError(400, 'invalid_context', `The request context could not be built: ${truncate(error.message, 200)}`)
    }
    throw error
  }
  return pkg
}

/**
 * Finish a Context Builder result: completeness, rendered prompt, response `context` block,
 * clarifications/warnings and the allowed URL list. Round-3 adds `source` (`canonical` or
 * `request`), `stateRevision` and optional profile fields; extra warnings are merged into
 * both the response block and the top-level context warnings.
 */
export function finalizeContextBuild({
  req, pkg, source = 'request', stateRevision, extraWarnings = [], profileFields = null,
}) {
  const completeness = validateContextCompleteness(pkg)
  const base = contextResponseFrom(pkg)
  const extras = [...new Set(extraWarnings.filter(text => typeof text === 'string' && text.trim()))]
  const contextWarnings = [...new Set([...contextWarningsForPackage(pkg), ...extras])]
  const contextResponse = {
    ...base,
    source,
    ...(stateRevision !== undefined ? { stateRevision } : {}),
    ...(profileFields || {}),
    // Include every warning the Host surfaces about the context (missing fields, conflicts,
    // omissions, fallback/profile notices), not only the shared package's own warning list.
    warnings: contextWarnings,
  }
  return {
    pkg,
    renderedContext: renderContextForPrompt(pkg),
    contextResponse,
    clarifications: contextClarifications(pkg),
    contextWarnings,
    allowedUrls: allowedUrlsFor(req, pkg),
    blockingConflicts: completeness.blockingConflicts,
    completeness,
    source,
    ...(stateRevision !== undefined ? { stateRevision } : {}),
  }
}

/**
 * Build the trusted context package for a validated request (request-context path).
 * @param {object} req validated generate or validate request
 * @returns {{
 *   pkg: object, renderedContext: string, contextResponse: object, clarifications: string[],
 *   contextWarnings: string[], allowedUrls: string[], blockingConflicts: object[],
 *   completeness: object, source: 'request'
 * }}
 */
export function buildGenerateContextPackage(req) {
  const pkg = buildContextPackageFor(req, mapRequestToContextInput(req))
  return finalizeContextBuild({ req, pkg, source: 'request' })
}

/** Name the round-2 warnings function distinctly while keeping the exported name. */
function contextWarningsForPackage(pkg) {
  return contextWarnings(pkg)
}

/**
 * Effective request used by prompt/schema/normalization after the Context Builder
 * resolved platform, count, settings and banned-word union. Keeps round-1 downstream
 * code working while making the shared package authoritative.
 */
export function effectiveRequest(req, pkg) {
  const style = req.context.style
  const task = pkg.task
  return {
    ...req,
    agentId: pkg.agentId,
    brief: {
      ...req.brief,
      platform: task.platform || '',
      count: task.count,
      goal: task.goal,
      tone: task.tone,
      length: task.length,
      cta: task.cta || '',
      topic: task.topic,
      keyMessage: task.keyMessage,
      audience: task.audience,
      instruction: task.instruction,
    },
    context: {
      ...req.context,
      style: {
        ...style,
        tone: pkg.settings.tone || style.tone,
        emoji: pkg.settings.emoji,
        hashtags: pkg.settings.hashtags,
        hashtagLimit: pkg.settings.hashtagLimit,
        bannedWords: (pkg.settings.bannedWords || []).join(', '),
        signature: pkg.settings.signature || style.signature,
      },
      researchMode: pkg.researchMode,
    },
  }
}
