/**
 * Round-3 canonical context mapping: build the shared Context Builder input from the stored
 * canonical v3 mirror (canonical project, brand workspace, user profile, authors/audiences,
 * approved knowledge, examples, sources and preferences). Client-supplied context is ignored
 * as authoritative; only the request brief, researchMode and optional authorId/audienceId are
 * task/selection overrides.
 */

import {
  buildContextPackageFor, CONTEXT_BUDGET, finalizeContextBuild,
} from './context-package.js'
import { HostError } from './errors.js'
import { isPlainObject, pickUserProfileFields } from './util.js'

/** True when a canonical record is scoped to this project (or its brand, when unscoped). */
function inProjectScope(record, project, brandId) {
  if (!isPlainObject(record)) return false
  if (record.projectId) return record.projectId === project.id
  if (record.brandId) return Boolean(brandId) && record.brandId === brandId
  return true
}

/** Find a canonical project by the request projectId. */
export function findCanonicalProject(canonical, projectId) {
  if (!canonical || !Array.isArray(canonical.projects) || !projectId) return null
  return canonical.projects.find((project) => isPlainObject(project) && project.id === projectId) || null
}

/**
 * Round-3 409 conflict records for canonical selection. The routes attach these to the
 * `needs_context` error so the Client can tell "unknown project" from an agent mismatch.
 */
export function canonicalUnknownProjectConflict(projectId) {
  return {
    type: 'unknown_project',
    severity: 'error',
    field: 'projectId',
    projectId: projectId || '',
    message: projectId
      ? `Project "${projectId}" was not found in the Host's canonical project store.`
      : 'No projectId was supplied, so no canonical project could be selected.',
    resolution: 'Sync the project to the Host (POST api/social-writer.state) or generate only for a project that exists in the canonical mirror.',
  }
}

export function canonicalProjectTypeConflict(project, requestedType) {
  return {
    type: 'project_type_mismatch',
    severity: 'error',
    field: 'projectType',
    requested: requestedType,
    resolved: project.type,
    projectId: project.id,
    message: `The request projectType is "${requestedType}", but canonical project "${project.id}" is of type "${project.type}".`,
    resolution: 'Use the canonical project type/agent pair, or sync the updated project to the Host first.',
  }
}

export const REQUEST_CONTEXT_FALLBACK_WARNING = "Project context came from this session's request data, not from persisted canonical knowledge (the canonical mirror is not available or is stale)."

/**
 * Mark a request-context package as the round-2 fallback source and add the explanatory
 * warnings (fallback notice + the canonical mirror's own unavailable/stale reason).
 */
export function applyRequestFallback(ctxBuild, canonicalInfo) {
  const extra = [REQUEST_CONTEXT_FALLBACK_WARNING]
  if (canonicalInfo && typeof canonicalInfo.warning === 'string' && canonicalInfo.warning.trim() && !extra.includes(canonicalInfo.warning.trim())) {
    extra.push(canonicalInfo.warning.trim())
  }
  const contextResponse = {
    ...ctxBuild.contextResponse,
    source: 'request',
    warnings: [...new Set([...(ctxBuild.contextResponse.warnings || []), ...extra])],
  }
  const contextWarnings = [...new Set([...(ctxBuild.contextWarnings || []), ...extra])]
  return { ...ctxBuild, contextResponse, contextWarnings, source: 'request' }
}

/**
 * Select the author/audience profiles for a canonical project. Explicit request ids win when
 * they exist in the project's canonical candidate list; otherwise the project default
 * (`activeAuthorId`/`authorId`, then the first project profile) is used with a warning.
 */
export function selectCanonicalProfiles({ canonical, project, authorId, audienceId }) {
  const brandId = project.brandId || ''
  const warnings = []
  const scoped = (record) => {
    if (!isPlainObject(record)) return false
    if (record.projectId) return record.projectId === project.id
    if (record.brandId) return Boolean(brandId) && record.brandId === brandId
    return true
  }
  const authors = (Array.isArray(canonical.authors) ? canonical.authors : []).filter(scoped)
  const audiences = (Array.isArray(canonical.audiences) ? canonical.audiences : []).filter(scoped)

  const pick = ({ candidates, requestedId, defaults, label, requestedLabel }) => {
    const defaultId = defaults.find((id) => id && candidates.some((item) => item.id === id)) || (candidates[0]?.id ?? '')
    if (requestedId) {
      if (candidates.some((item) => item.id === requestedId)) return { selectedId: requestedId, requestedId }
      warnings.push(`The requested ${label} "${requestedId}" is not available for this canonical project; using the project default${defaultId ? ` "${defaultId}"` : ''} instead.`)
      return { selectedId: defaultId, requestedId }
    }
    return { selectedId: defaultId, requestedId: '' }
  }

  const author = pick({
    candidates: authors,
    requestedId: authorId || '',
    defaults: [project.activeAuthorId, project.authorId],
    label: 'author',
    requestedLabel: 'authorId',
  })
  const audience = pick({
    candidates: audiences,
    requestedId: audienceId || '',
    defaults: [project.activeAudienceId, project.audienceId],
    label: 'audience',
    requestedLabel: 'audienceId',
  })
  return {
    authors,
    audiences,
    authorId: author.selectedId,
    audienceId: audience.selectedId,
    requestedAuthorId: author.requestedId,
    requestedAudienceId: audience.requestedId,
    warnings,
  }
}

/** Project view for the canonical request context (downstream effective/settings/URL helpers). */
function projectView(project) {
  return {
    name: project.name || '',
    description: project.description || '',
    purpose: project.purpose || '',
    type: project.type || '',
    brand: {
      website: project.brand && typeof project.brand.website === 'string' ? project.brand.website : '',
      industry: project.brand && typeof project.brand.industry === 'string' ? project.brand.industry : '',
    },
    socialLinks: Array.isArray(project.socialLinks) ? project.socialLinks : [],
  }
}

/** Canonical sources that may support public claims / be used as allowed link targets. */
function eligibleLinkSources(sources) {
  return (Array.isArray(sources) ? sources : []).filter((source) => isPlainObject(source)
    && source.approval === 'approved'
    && source.visibility !== 'private'
    && source.approvedForPublic !== false
    && typeof source.url === 'string' && /^https?:\/\//i.test(source.url))
}

/**
 * Build the canonical Context Builder package for a validated generate/validate request.
 * Assumes `canonical` is the usable canonical store (matching stateRevision) and the
 * canonical project exists/type matches; throws 409 needs_context otherwise as a safety net.
 *
 * @returns {object} finalizeContextBuild result + `req` (canonical request context), `selection`,
 *   `project`, `brandId`.
 */
export function buildCanonicalContext({ req, canonical, status }) {
  const project = findCanonicalProject(canonical, req.projectId)
  if (!project) {
    throw new HostError(409, 'needs_context', canonicalUnknownProjectConflict(req.projectId).message, {
      conflicts: [canonicalUnknownProjectConflict(req.projectId)],
      missingFields: [],
    })
  }
  if (project.type && project.type !== req.projectType) {
    const conflict = canonicalProjectTypeConflict(project, req.projectType)
    throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
  }
  const type = project.type || req.projectType
  const brandId = project.brandId || ''
  const selection = selectCanonicalProfiles({
    canonical, project, authorId: req.authorId, audienceId: req.audienceId,
  })
  const selectedAuthor = selection.authors.find((item) => item.id === selection.authorId) || null
  const selectedAudience = selection.audiences.find((item) => item.id === selection.audienceId) || null

  const brandFromStore = brandId ? (canonical.brandWorkspaces || []).find((item) => isPlainObject(item) && item.id === brandId) : null
  const brandWorkspace = brandFromStore || {
    id: brandId || `brand-${project.id}`,
    name: project.name || '',
    description: project.description || '',
    purpose: project.purpose || '',
    website: projectView(project).brand.website,
    industry: projectView(project).brand.industry,
    voice: isPlainObject(project.style) ? project.style : {},
    socialLinks: Array.isArray(project.socialLinks) ? project.socialLinks : [],
    origin: 'canonical_project_fallback',
  }

  const allKnowledge = (Array.isArray(canonical.knowledge) ? canonical.knowledge : []).filter((item) => inProjectScope(item, project, brandId))
  const allSources = (Array.isArray(canonical.sources) ? canonical.sources : []).filter((item) => inProjectScope(item, project, brandId))
  const allExamples = (Array.isArray(canonical.examples) ? canonical.examples : []).filter((item) => inProjectScope(item, project, brandId))
  const allPreferences = (Array.isArray(canonical.preferences) ? canonical.preferences : []).filter((pref) => {
    if (!isPlainObject(pref)) return false
    if (pref.projectId) return pref.projectId === project.id
    if (pref.scope === 'author') return Boolean(selection.authorId) && pref.authorId === selection.authorId
    if (pref.scope === 'brand') return Boolean(brandId) && pref.brandId === brandId
    if (pref.brandId) return pref.brandId === brandId
    return true
  })

  // Prompt knowledge: own-project (and unscoped brand) records; the shared builder excludes
  // non-approved / private / inactive records and records the omission. Claims use only the
  // approved, non-private records the builder selected into pkg.relevantKnowledge.
  const knowledge = allKnowledge
  const sources = allSources
  const examples = allExamples
  const preferences = allPreferences

  const input = {
    project: { ...project, type, id: project.id, brandId },
    projectId: project.id,
    brandId,
    brandWorkspace,
    ...(Array.isArray(canonical.userProfiles) && canonical.userProfiles.length ? { userProfile: canonical.userProfiles[0] } : {}),
    authors: selection.authors,
    audiences: selection.audiences,
    authorId: selection.authorId,
    audienceId: selection.audienceId,
    brief: req.brief,
    agentId: req.agentId,
    researchMode: req.context.researchMode || 'strict_brand',
    knowledge,
    sources,
    examples,
    preferences,
    budget: CONTEXT_BUDGET,
    minRelevance: 0,
    includePrivate: false,
  }
  if (isPlainObject(project.style)) input.style = project.style

  // Downstream Host code (effectiveRequest, allowedUrlsFor, normalization) uses a request
  // shaped object whose context fields are derived from canonical records — never from the
  // client's context.project/memory/style.
  const linkSources = eligibleLinkSources(allSources)
  const canonicalReq = {
    ...req,
    projectId: project.id,
    projectType: type,
    context: {
      project: projectView(project),
      memory: [],
      style: isPlainObject(project.style) ? project.style : {},
      author: selectedAuthor || {},
      audience: selectedAudience || {},
      examples: [],
      preferences: [],
      sources: linkSources.map((source) => ({
        title: typeof source.title === 'string' ? source.title : '',
        url: source.url,
        excerpt: typeof source.excerpt === 'string' ? source.excerpt : '',
      })),
      researchMode: req.context.researchMode || 'strict_brand',
    },
  }

  const pkg = buildContextPackageFor(canonicalReq, input)

  // Canonical IDs/versions in the manifest: shared manifest fields stay intact; Host adds the
  // selected profile ids to selectedIds/selected and a canonical metadata block. The manifest
  // id itself remains the shared deterministic id.
  const profileIds = [selection.authorId, selection.audienceId].filter(Boolean)
  pkg.manifest.selectedIds = [...new Set([...(pkg.manifest.selectedIds || []), ...profileIds])]
  pkg.manifest.selected = {
    ...(pkg.manifest.selected || {}),
    authors: selection.authorId ? [selection.authorId] : [],
    audiences: selection.audienceId ? [selection.audienceId] : [],
    profiles: profileIds,
  }
  pkg.manifest.source = 'canonical'
  pkg.manifest.stateRevision = status?.stateRevision ?? null
  pkg.manifest.canonical = {
    stateRevision: status?.stateRevision ?? null,
    projectId: project.id,
    brandId,
    authorId: selection.authorId || null,
    audienceId: selection.audienceId || null,
  }

  const result = finalizeContextBuild({
    req: canonicalReq,
    pkg,
    source: 'canonical',
    stateRevision: status?.stateRevision,
    extraWarnings: selection.warnings,
    profileFields: {
      authorId: selection.authorId || '',
      audienceId: selection.audienceId || '',
      brandId,
    },
  })
  return {
    ...result,
    req: canonicalReq,
    selection,
    project,
    brandId,
  }
}

export const RESEARCH_REQUEST_FALLBACK_WARNING = "Research context came from this session's request data, not from persisted canonical knowledge (the canonical mirror is not available or is stale)."

/**
 * Round-4 canonical research grounding. Builds the research request's prompt context from
 * stored canonical records only:
 * - canonical project + brand workspace (name/description/purpose/website/industry/positioning/
 *   valueProps/social links);
 * - approved, active, non-private own-project (or same-brand unscoped) canonical knowledge as
 *   the prompt `memory` list (private-only records are never included);
 * - approved, non-private own-project/brand canonical sources as supplied evidence. Migration
 *   invents no sources; pre-existing top-level sources are preserved verbatim and only an
 *   `approval:'approved'` record is used here.
 * Client `context.project`/`context.memory`/`context.sources` are ignored; only the optional
 * project-type hint is used for the mismatch check.
 */
export function buildCanonicalResearchContext({ req, canonical, status }) {
  const project = findCanonicalProject(canonical, req.projectId)
  if (!project) {
    const conflict = canonicalUnknownProjectConflict(req.projectId)
    throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
  }
  const requestedType = req.requestedProjectType || ''
  if (requestedType && project.type && requestedType !== project.type) {
    const conflict = canonicalProjectTypeConflict(project, requestedType)
    throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
  }
  const brandId = project.brandId || ''
  const brandFromStore = brandId ? (canonical.brandWorkspaces || []).find((item) => isPlainObject(item) && item.id === brandId) : null
  const brand = brandFromStore || {}
  const brandName = typeof brand.name === 'string' ? brand.name : ''
  const researchProject = {
    name: project.name || brandName || '',
    description: project.description || (typeof brand.description === 'string' ? brand.description : '') || '',
    purpose: project.purpose || (typeof brand.purpose === 'string' ? brand.purpose : '') || '',
    type: project.type || requestedType || '',
    brand: {
      ...(brandName ? { name: brandName } : {}),
      website: brand.website || (project.brand && project.brand.website) || '',
      industry: brand.industry || (project.brand && project.brand.industry) || '',
      ...(typeof brand.positioning === 'string' && brand.positioning ? { positioning: brand.positioning } : {}),
      ...(Array.isArray(brand.valueProps) && brand.valueProps.length ? { valueProps: brand.valueProps.slice(0, 10) } : {}),
    },
    socialLinks: Array.isArray(project.socialLinks) && project.socialLinks.length
      ? project.socialLinks
      : (Array.isArray(brand.socialLinks) ? brand.socialLinks : []),
  }
  const memory = (Array.isArray(canonical.knowledge) ? canonical.knowledge : [])
    .filter((item) => inProjectScope(item, project, brandId)
      && item.approval === 'approved'
      && item.visibility !== 'private'
      && (item.lifecycle === undefined || item.lifecycle === 'active'))
    .map((item) => ({
      title: typeof item.title === 'string' ? item.title : '',
      detail: typeof item.detail === 'string' ? item.detail : '',
    }))
    .filter((item) => item.title || item.detail)
  const sources = (Array.isArray(canonical.sources) ? canonical.sources : [])
    .filter((item) => inProjectScope(item, project, brandId)
      && item.approval === 'approved'
      && item.visibility !== 'private')
    .map((item) => ({
      title: typeof item.title === 'string' ? item.title : '',
      url: typeof item.url === 'string' ? item.url : '',
      excerpt: typeof item.excerpt === 'string' ? item.excerpt : (typeof item.snippet === 'string' ? item.snippet : ''),
    }))
    .filter((item) => item.url || item.excerpt || item.title)
  // Round 9: optional user-provided approved personal context for research prompts. The
  // default/empty migration profile is omitted so existing research prompts are unchanged.
  const userProfile = pickUserProfileFields((Array.isArray(canonical.userProfiles) ? canonical.userProfiles : [])[0])
  const canonicalReq = {
    ...req,
    context: { project: researchProject, memory, sources, ...(userProfile ? { userProfile } : {}) },
  }
  return {
    req: canonicalReq,
    contextInfo: {
      source: 'canonical',
      stateRevision: status?.stateRevision,
      projectId: project.id,
      brandId,
    },
    project,
    brandId,
    memoryCount: memory.length,
    sourceCount: sources.length,
  }
}
