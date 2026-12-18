/**
 * Round-5 calendar-plan grounding: canonical project/brand/knowledge/authors/audiences/
 * preferences when a usable canonical mirror exists, otherwise the validated request context.
 */

import {
  canonicalProjectTypeConflict, canonicalUnknownProjectConflict, findCanonicalProject,
  selectCanonicalProfiles,
} from './canonical-context.js'
import {
  defaultPlatformsFor, isValidTimeZone,
} from './plan-utils.js'
import { HostError } from './errors.js'
import { isPlainObject, pickUserProfileFields } from './util.js'

export const PLAN_REQUEST_FALLBACK_WARNING = "Plan context came from this session's request data, not from persisted canonical knowledge (the canonical mirror is not available or is stale)."

/** Canonical records scoped to this project (or its brand when project-unscoped). */
function inProjectScope(record, project, brandId) {
  if (!isPlainObject(record)) return false
  if (record.projectId) return record.projectId === project.id
  if (record.brandId) return Boolean(brandId) && record.brandId === brandId
  return true
}

function hasAnyText(obj) {
  if (!isPlainObject(obj)) return false
  return Object.values(obj).some(value => typeof value === 'string' && value.trim() !== '')
}

/** Bounded profile summary for the plan prompt (selected voices stay primary). */
function profileSummary(profile, kind) {
  if (!isPlainObject(profile)) return null
  if (kind === 'author') {
    return {
      id: profile.id || '',
      name: profile.name || '',
      role: profile.role || '',
      background: profile.background || '',
      voiceTraits: profile.voiceTraits || '',
      persona: profile.persona || '',
      signatureNotes: profile.signatureNotes || '',
      ...(profile.pov ? { pov: profile.pov } : {}),
      ...(profile.tone ? { tone: profile.tone } : {}),
      ...(profile.signature ? { signature: profile.signature } : {}),
    }
  }
  return {
    id: profile.id || '',
    name: profile.name || '',
    persona: profile.persona || '',
    painPoints: profile.painPoints || '',
    desiredOutcome: profile.desiredOutcome || '',
    ...(profile.locale ? { locale: profile.locale } : {}),
    ...(Array.isArray(profile.segments) && profile.segments.length ? { segments: profile.segments.slice(0, 10) } : {}),
  }
}

/** Approved, active, non-private preferences eligible for this project/author/brand. */
function eligiblePreferences(canonical, project, brandId, authorId) {
  return (Array.isArray(canonical.preferences) ? canonical.preferences : []).filter((pref) => {
    if (!isPlainObject(pref) || pref.status !== 'approved' || pref.visibility === 'private') return false
    if (pref.scope === 'project') return pref.projectId === project.id
    if (pref.scope === 'author') return Boolean(authorId) && pref.authorId === authorId
    if (pref.scope === 'brand') return Boolean(brandId) && pref.brandId === brandId
    if (pref.scope === 'global') return true
    // Unknown/unscoped preference records: only include if tied to this project/brand/author.
    return (pref.projectId && pref.projectId === project.id)
      || (pref.brandId && pref.brandId === brandId)
      || (pref.authorId && pref.authorId === authorId)
  }).map(pref => ({
    id: pref.id || '',
    rule: pref.rule || '',
    kind: pref.kind || 'prefer',
    scope: pref.scope || 'project',
  })).filter(pref => pref.rule)
}

/**
 * Canonical plan grounding. Throws 409 needs_context for unknown project / project-type hint
 * mismatch (same conflict shapes as generate/validate/research).
 * @returns {{grounding: object, contextInfo: object, projectType: string, platforms: string[], projectTimeZone: string}}
 */
export function buildCanonicalPlanContext({ req, canonical, status }) {
  const project = findCanonicalProject(canonical, req.projectId)
  if (!project) {
    const conflict = canonicalUnknownProjectConflict(req.projectId)
    throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
  }
  const hint = req.projectTypeHint || ''
  if (hint && project.type && hint !== project.type) {
    const conflict = canonicalProjectTypeConflict(project, hint)
    throw new HostError(409, 'needs_context', conflict.message, { conflicts: [conflict], missingFields: [] })
  }
  const projectType = project.type || hint || 'social'
  const platforms = req.platforms || defaultPlatformsFor(projectType)
  const brandId = project.brandId || ''
  const brandFromStore = brandId ? (canonical.brandWorkspaces || []).find((item) => isPlainObject(item) && item.id === brandId) : null
  const brand = brandFromStore || {}
  const brandName = typeof brand.name === 'string' ? brand.name : ''
  const brandWebsite = brand.website || (project.brand && project.brand.website) || ''
  const brandIndustry = brand.industry || (project.brand && project.brand.industry) || ''
  const projectTimeZone = isValidTimeZone(project.timeZone) ? project.timeZone.trim() : ''
  const selection = selectCanonicalProfiles({
    canonical, project, authorId: req.authorId, audienceId: req.audienceId,
  })
  const author = selection.authors.find(item => item.id === selection.authorId) || null
  const audience = selection.audiences.find(item => item.id === selection.audienceId) || null
  const knowledge = (Array.isArray(canonical.knowledge) ? canonical.knowledge : [])
    .filter((item) => inProjectScope(item, project, brandId)
      && item.approval === 'approved'
      && item.visibility !== 'private'
      && (item.lifecycle === undefined || item.lifecycle === 'active'))
    .map((item) => ({
      id: item.id || '',
      layer: item.layer || 'brand',
      kind: item.kind || 'fact',
      title: typeof item.title === 'string' ? item.title : '',
      detail: typeof item.detail === 'string' ? item.detail : '',
    }))
    .filter((item) => item.title || item.detail)
  const preferences = eligiblePreferences(canonical, project, brandId, selection.authorId || '')
  const userProfile = pickUserProfileFields((Array.isArray(canonical.userProfiles) ? canonical.userProfiles : [])[0])
  const grounding = {
    project: {
      name: project.name || brandName || '',
      description: project.description || (typeof brand.description === 'string' ? brand.description : '') || '',
      purpose: project.purpose || (typeof brand.purpose === 'string' ? brand.purpose : '') || '',
      type: projectType,
      brand: {
        ...(brandName ? { name: brandName } : {}),
        website: brandWebsite,
        industry: brandIndustry,
        ...(typeof brand.positioning === 'string' && brand.positioning ? { positioning: brand.positioning } : {}),
        ...(Array.isArray(brand.valueProps) && brand.valueProps.length ? { valueProps: brand.valueProps.slice(0, 10) } : {}),
      },
      socialLinks: Array.isArray(project.socialLinks) && project.socialLinks.length
        ? project.socialLinks
        : (Array.isArray(brand.socialLinks) ? brand.socialLinks : []),
      ...(projectTimeZone ? { timeZone: projectTimeZone } : {}),
    },
    ...(brandName || brandWebsite || brandIndustry ? {
      brand: {
        ...(brandName ? { name: brandName } : {}),
        website: brandWebsite,
        industry: brandIndustry,
        ...(typeof brand.positioning === 'string' && brand.positioning ? { positioning: brand.positioning } : {}),
        ...(Array.isArray(brand.valueProps) && brand.valueProps.length ? { valueProps: brand.valueProps.slice(0, 10) } : {}),
      },
    } : {}),
    knowledge,
    authors: selection.authors.map(profile => profileSummary(profile, 'author')).filter(Boolean),
    audiences: selection.audiences.map(profile => profileSummary(profile, 'audience')).filter(Boolean),
    selectedAuthorId: selection.authorId || '',
    selectedAudienceId: selection.audienceId || '',
    ...(author ? { author: profileSummary(author, 'author') } : {}),
    ...(audience ? { audience: profileSummary(audience, 'audience') } : {}),
    preferences,
    ...(userProfile ? { userProfile } : {}),
  }
  const contextInfo = {
    source: 'canonical',
    stateRevision: status?.stateRevision,
    projectId: project.id,
    brandId,
    ...(selection.authorId ? { authorId: selection.authorId } : {}),
    ...(selection.audienceId ? { audienceId: selection.audienceId } : {}),
  }
  return {
    grounding,
    contextInfo,
    projectType,
    platforms,
    projectTimeZone,
    warnings: selection.warnings,
  }
}

/**
 * Fallback plan grounding from the validated request context (Round-2 data; raised limits).
 * Canonical mirror unavailable; adds the fallback warning + mirror warning.
 */
export function buildRequestPlanContext({ req, canonicalInfo }) {
  const context = req.context
  const projectId = req.projectId || 'request-project'
  const project = { ...context.project, type: req.projectType }
  const projectTimeZone = isValidTimeZone(context.project.timeZone) ? context.project.timeZone.trim() : ''
  const brand = {
    name: project.name,
    website: project.brand.website,
    industry: project.brand.industry,
  }
  const knowledge = context.memory
    .filter(item => item.useInDrafts !== false && (item.title !== '' || item.detail !== ''))
    .map((item, index) => ({ id: `mem-${index + 1}`, layer: 'brand', kind: 'fact', title: item.title, detail: item.detail }))
  const author = hasAnyText(context.author) ? profileSummary(context.author, 'author') : null
  const audience = hasAnyText(context.audience) ? profileSummary(context.audience, 'audience') : null
  const preferences = context.preferences
    .filter(item => item.rule !== '')
    .map((item, index) => ({ id: item.id || `pref-${index + 1}`, rule: item.rule, kind: 'prefer', scope: 'project' }))
  const userProfile = pickUserProfileFields(context.userProfile)
  const grounding = {
    project: {
      ...project,
      timeZone: projectTimeZone || undefined,
    },
    brand,
    knowledge,
    authors: author ? [author] : [],
    audiences: audience ? [audience] : [],
    selectedAuthorId: author?.id || '',
    selectedAudienceId: audience?.id || '',
    ...(author ? { author } : {}),
    ...(audience ? { audience } : {}),
    preferences,
    ...(userProfile ? { userProfile } : {}),
  }
  const warnings = [PLAN_REQUEST_FALLBACK_WARNING]
  if (canonicalInfo?.warning) warnings.push(canonicalInfo.warning)
  const contextInfo = {
    source: 'request',
    stateRevision: 0,
    projectId,
    brandId: '',
    ...(author?.id ? { authorId: author.id } : {}),
    ...(audience?.id ? { audienceId: audience.id } : {}),
    warnings: [...new Set(warnings)],
  }
  return {
    grounding,
    contextInfo,
    projectType: req.projectType,
    platforms: req.platforms,
    projectTimeZone,
  }
}
