/** Deterministic content + claims validation mapped onto Host findings. */

import {
  COMMERCIAL_CLAIM_TYPES, CONTENT_POLICY_VERSION, PLATFORM_POLICY_VERSION, SCHEMA_VERSION,
  inferClaimType, validateClaims, validateContentPayload,
} from '../shared/index.mjs'
import { renderBlogMarkdown, renderWebsiteMarkdown } from './normalize.js'
import { cleanInline, isPlainObject, truncate } from './util.js'

/** Version string echoed by the validate route and run metadata. */
export const VALIDATOR_VERSION = `${CONTENT_POLICY_VERSION}+${PLATFORM_POLICY_VERSION}+schema-${SCHEMA_VERSION}`

/** Build validateContentPayload options from the resolved context package. */
export function buildContentValidationOptions(pkg, allowedUrls = []) {
  const task = pkg.task
  return {
    type: pkg.project.type,
    agentId: pkg.agentId,
    platform: task.platform || undefined,
    bannedWords: Array.isArray(pkg.settings.bannedWords) ? pkg.settings.bannedWords : [],
    cta: task.cta || undefined,
    hashtags: pkg.settings.hashtags,
    hashtagLimit: pkg.settings.hashtagLimit,
    maxChars: Number.isFinite(pkg.settings.maxChars) ? pkg.settings.maxChars : undefined,
    emoji: pkg.settings.emoji,
    // Always supply the allow-list (possibly empty): links not present in the supplied
    // context must be reported, never silently accepted.
    allowedUrls: [...allowedUrls],
    siteUrl: pkg.brandProfile.website || undefined,
  }
}

/** Map a validator error/warning path to a content block id when possible. */
export function deriveBlockId(path, content) {
  if (typeof path !== 'string') return undefined
  let match = /blocks\[(\d+)\]/.exec(path)
  if (match && Array.isArray(content?.blocks)) {
    const id = content.blocks[Number(match[1])]?.id
    if (typeof id === 'string' && id) return id
  }
  match = /sections\[(\d+)\]/.exec(path)
  if (match && Array.isArray(content?.sections)) {
    const id = content.sections[Number(match[1])]?.id
    if (typeof id === 'string' && id) return id
  }
  match = /parts\[(\d+)\]/.exec(path)
  if (match && Array.isArray(content?.parts)) {
    const id = content.parts[Number(match[1])]?.id
    if (typeof id === 'string' && id) return id
  }
  return undefined
}

/** Convert one shared validator issue to the Host finding shape. */
function issueToFinding(issue, severity, content) {
  const ruleId = typeof issue?.code === 'string' && issue.code ? issue.code
    : typeof issue?.ruleId === 'string' && issue.ruleId ? issue.ruleId : 'validation_issue'
  const finding = {
    ruleId,
    severity,
    message: truncate(String(issue?.message ?? ruleId), 600),
  }
  const blockId = deriveBlockId(issue?.path, content)
  if (blockId) finding.blockId = blockId
  if (typeof issue?.claimId === 'string' && issue.claimId) finding.claimId = issue.claimId
  return finding
}

/** Normalize text for claim-coverage comparisons. */
function matchKey(value) {
  return String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s%$]/gu, '').replace(/\s+/g, ' ').trim()
}

/** Remove URL spans and markdown targets before classifying a sentence as a claim. */
function stripUrls(text) {
  return String(text ?? '')
    .replace(/\]\([^)\s]+(?:\s+"[^"]*")?\)/g, ']')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi, ' ')
}

/**
 * Strong commercial phrasing that the shared heuristic misses when a modifier sits
 * between the count and the audience noun ("Trusted by 500+ marketing teams"). Kept
 * narrow so ordinary sentences are not upgraded to commercial claims.
 */
export function inferStrongCommercialType(text) {
  const value = String(text ?? '')
  const audience = '(?:customers|clients|teams|users|businesses|companies|brands|organizations|marketers|freelancers)'
  const proof = new RegExp(`\\b(?:trusted|used|chosen|preferred|served|recommended)\\s+by\\s+(?:over\\s+|more\\s+than\\s+)?\\d[\\d,]*\\+?\\s+(?:[\\p{L}][\\p{L}'-]*\\s+){0,3}${audience}\\b`, 'iu')
  if (proof.test(value)) return 'customer'
  const growth = new RegExp(`\\b(?:join|joined|serving|serves)\\s+\\d[\\d,]*\\+?\\s+(?:[\\p{L}][\\p{L}'-]*\\s+){0,3}${audience}\\b`, 'iu')
  if (growth.test(value)) return 'customer'
  return ''
}

/** Claim types that are strong enough to raise from content even without an explicit claim list. */
const HIGH_CONFIDENCE_INFERRED_TYPES = new Set([
  'offer', 'customer', 'guarantee', 'award', 'certification', 'performance', 'statistic', 'testimonial',
])

/**
 * The shared claim heuristic classifies any "best/fastest" phrasing as a commercial
 * "comparison" and any occurrence of "costs" as "price". When claims are inferred from
 * ordinary prose that creates false blockers ("the best place to keep the log…").
 * Only high-confidence commercial patterns are auto-extracted; explicitly declared
 * claims still go through the full shared classifier.
 */
export function isHighConfidenceCommercialType(sentence, type) {
  // The shared statistic rule also fires on the words "case study"/"research" alone. Require a
  // quantified figure (or research wording that actually carries a number) so narrative prose
  // like "Six weeks later, nobody can say why the case study moved…" is not a false blocker.
  if (type === 'statistic') {
    return /(?:^|\s)\d+(?:\.\d+)?\s?(?:%|percent\b)/i.test(sentence)
      || /\b\d[\d,]*\s*(?:in|out of)\s+\d/i.test(sentence)
      || /\b(?:survey|study|research|report|data|statistics?)\b[^.\n]{0,60}\b\d/i.test(sentence)
  }
  if (type === 'price') {
    return /(?:[$€£¥]\s?\d)|(?:\d+(?:\.\d+)?\s?%)|(?:\b(?:price|pricing|costs?|fee|subscription|per month|per seat|per user)\b[^.\n]{0,24}\d)/i.test(sentence)
  }
  return HIGH_CONFIDENCE_INFERRED_TYPES.has(type)
}

/** Blog citation markers [1] → supplied reference URLs, when the content carries them. */
function citationRefs(sentence, content) {
  const references = Array.isArray(content?.references) ? content.references : []
  if (references.length === 0) return []
  const refs = []
  for (const match of String(sentence).matchAll(/\[(\d{1,3})\]/g)) {
    const index = Number(match[1]) - 1
    const url = references[index] && typeof references[index].url === 'string' ? references[index].url : ''
    if (url && /^https?:\/\//i.test(url) && !refs.includes(url)) refs.push(url)
  }
  return refs
}

/**
 * Sentences in the content that look like commercial claims, plus quoted testimonial
 * attributions. These catch unsupported claims that the model/Client did not list in
 * `claims[]`, so approval cannot silently pass invented stats/prices/testimonials.
 * @returns {Array<{claim: string, type: string, commercial: true, inferred: true}>}
 */
export function extractInferredClaims(content) {
  if (!isPlainObject(content)) return []
  const texts = []
  const push = (value) => { if (typeof value === 'string' && value.trim()) texts.push(value) }
  if (content.type === 'social') {
    push(content.text)
    for (const part of Array.isArray(content.parts) ? content.parts : []) push(part?.text)
  } else if (content.type === 'website') {
    push(content.title); push(content.metaTitle); push(content.metaDescription)
    for (const section of Array.isArray(content.sections) ? content.sections : []) {
      push(section?.heading); push(section?.body); push(section?.cta)
    }
    for (const faq of Array.isArray(content.faqs) ? content.faqs : []) {
      push(faq?.question); push(faq?.answer)
    }
  } else if (content.type === 'blog') {
    push(content.title); push(content.excerpt); push(content.seoTitle); push(content.metaDescription)
    for (const block of Array.isArray(content.blocks) ? content.blocks : []) {
      if (block?.type === 'list') for (const item of Array.isArray(block.items) ? block.items : []) push(item)
      else push(block?.text)
    }
  }
  const out = []
  const seen = new Set()
  const add = (claim, type, refs = []) => {
    const text = cleanInline(claim)
    const key = matchKey(text)
    if (text.length < 12 || key.length < 12 || seen.has(key)) return
    seen.add(key)
    out.push({
      claim: truncate(text, 600), type, commercial: true, inferred: true,
      ...(refs.length > 0 ? { sourceRefs: refs } : {}),
    })
  }
  for (const raw of texts) {
    const withoutUrls = stripUrls(raw)
    const sentences = withoutUrls
      .split(/\n+|(?<=[.!?])\s+/u)
      // Strip only markdown list/heading/quote markers ("- ", "1. ", "# ", "> "). An earlier
      // broad character class also removed real leading content such as "87% of…" or "$20…",
      // which hid quantified statistics/prices that start a sentence.
      .map(part => part.replace(/^(?:#{1,6}\s+|>\s+|[-*•]\s+|\d+[.)]\s+)/, '').trim())
      .filter(part => part.length >= 12)
    for (const sentence of sentences) {
      let type = inferClaimType(sentence)
      if (!HIGH_CONFIDENCE_INFERRED_TYPES.has(type)) {
        const strong = inferStrongCommercialType(sentence)
        if (strong) type = strong
      }
      if (isHighConfidenceCommercialType(sentence, type)) add(sentence, type, citationRefs(sentence, content))
    }
      // Quoted testimonial attribution: "quote" — Name [Name…][, Role] (or "quote" — Name, Role).
      // A dash + a name-like attribution is REQUIRED: an earlier optional-dash pattern matched a
      // rhetorical quote followed by any capitalised word ("…name the point." What…) and turned
      // ordinary prose into a false commercial testimonial blocker in the live smoke run.
      const NAME = "[A-Z][\\p{L}.'-]+"
      const testimonial = new RegExp(
        `["“]([^"”]{25,400})["”]\\s*[—–-]\\s*(${NAME}(?:\\s+${NAME}){1,3}(?:,\\s*[^.\\n]{2,60})?|${NAME},\\s*[^.\\n]{2,60})`,
        'gu',
      )
    let match
    while ((match = testimonial.exec(raw)) !== null) {
      add(`${match[1]} — ${match[2]}`, 'testimonial')
    }
    if (out.length >= 12) break
  }
  return out.slice(0, 12)
}

/**
 * Synthetic approved knowledge records for facts in the request-scoped project,
 * brand, audience and author profiles. The shared builder keeps profiles outside
 * `relevantKnowledge`; without these, a model claim grounded in the supplied project
 * description would be reported as "unsupported". They are used for claims mapping
 * only (never added to the prompt knowledge section or the manifest).
 */
export function contextKnowledgeRecords(pkg) {
  const out = []
  const brand = isPlainObject(pkg?.brandProfile) ? pkg.brandProfile : {}
  const project = isPlainObject(pkg?.project) ? pkg.project : {}
  const brandParts = [brand.name, brand.description, brand.purpose, brand.industry, brand.positioning,
    ...(Array.isArray(brand.valueProps) ? brand.valueProps : []), brand.website]
    .filter(value => typeof value === 'string' && value.trim() !== '')
  const projectParts = [project.name, project.description, project.purpose].filter(value => typeof value === 'string' && value.trim() !== '')
  const projectText = [...new Set([...brandParts, ...projectParts])].join(' ').trim()
  if (projectText) {
    out.push({
      id: 'ctx-project', title: brand.name || project.name || 'Project context', detail: projectText,
      approval: 'approved', approvalBasis: 'request-context', visibility: 'internal', approvedForPublic: true,
      layer: 'brand', kind: 'fact', tags: [], sourceRefs: [], version: 1,
    })
  }
  const audience = isPlainObject(pkg?.audienceProfile) ? pkg.audienceProfile : null
  if (audience) {
    const parts = [audience.name, audience.persona, audience.painPoints, audience.desiredOutcome, ...(Array.isArray(audience.segments) ? audience.segments : [])]
      .filter(value => typeof value === 'string' && value.trim() !== '')
    if (parts.length > 0) {
      out.push({
        id: 'ctx-audience', title: audience.name || audience.persona || 'Audience', detail: parts.join(' '),
        approval: 'approved', approvalBasis: 'request-context', visibility: 'internal', approvedForPublic: true,
        layer: 'audience', kind: 'fact', tags: [], sourceRefs: [], version: 1,
      })
    }
  }
  const author = isPlainObject(pkg?.authorProfile) ? pkg.authorProfile : null
  if (author) {
    const parts = [author.name, author.role, author.background, author.voiceTraits, author.persona]
      .filter(value => typeof value === 'string' && value.trim() !== '')
    if (parts.length > 0) {
      out.push({
        id: 'ctx-author', title: author.name || 'Author', detail: parts.join(' '),
        approval: 'approved', approvalBasis: 'request-context', visibility: 'internal', approvedForPublic: true,
        layer: 'writing', kind: 'fact', tags: [], sourceRefs: [], version: 1,
      })
    }
  }
  return out
}

/**
 * Prepare Client/model claim input for validateClaims: map "claim — reference" strings
 * (our structured-claim rendering) and reference titles/URLs to evidence refs, and add
 * commercial claims inferred from the content itself.
 */
export function buildClaimInput({ claims, content, pkg }) {
  const provided = Array.isArray(claims) ? claims : []
  const knowledge = [...(Array.isArray(pkg.relevantKnowledge) ? pkg.relevantKnowledge : []), ...contextKnowledgeRecords(pkg)]
  const sources = Array.isArray(pkg.evidenceSources) ? pkg.evidenceSources : []
  const titleToId = new Map()
  for (const record of knowledge) {
    if (typeof record.title === 'string' && record.title.trim()) titleToId.set(matchKey(record.title), record.id)
  }
  const urlKeys = new Set()
  const knownIds = new Set(knowledge.map(record => record.id))
  for (const source of sources) {
    if (typeof source.url === 'string' && source.url) urlKeys.add(source.url)
    if (typeof source.id === 'string' && source.id) knownIds.add(source.id)
  }
  const mapRef = (token) => {
    const text = cleanInline(token)
    if (!text) return ''
    if (titleToId.has(matchKey(text))) return titleToId.get(matchKey(text))
    // Project/brand/audience/author profile facts are approved request context.
    if (/^(?:project|brand)(?:[.\s]|$)/i.test(text)) return 'ctx-project'
    if (/^audience(?:[.\s]|$)/i.test(text)) return 'ctx-audience'
    if (/^author(?:[.\s]|$)/i.test(text)) return 'ctx-author'
    if (/^memory$/i.test(text)) return ''
    return text
  }
  const isRefSuffix = (suffix) => {
    if (suffix.length === 0 || suffix.length > 240) return false
    if (/^(?:https?:\/\/|www\.)/i.test(suffix)) return true
    if (knownIds.has(suffix) || urlKeys.has(suffix)) return true
    if (/^(?:brief|project|brand|memory|audience|author|knowledge|source|sources|context)\b/i.test(suffix)) return true
    return titleToId.has(matchKey(suffix))
  }
  const splitRefs = (suffix) => suffix
    .split(/,\s*|\s+and\s+/)
    .map(mapRef)
    .filter(token => token && (/^https?:\/\//i.test(token) || urlKeys.has(token) || knownIds.has(token)))

  const prepared = provided.map((item) => {
    if (typeof item === 'string') {
      const text = cleanInline(item)
      const index = text.lastIndexOf(' — ')
      if (index > 0) {
        const suffix = text.slice(index + 3).trim()
        if (isRefSuffix(suffix)) {
          const refs = splitRefs(suffix)
          const claim = text.slice(0, index).trim()
          if (refs.length > 0) return { claim, sourceRefs: refs }
          const strong = inferStrongCommercialType(claim)
          return strong ? { claim, type: strong } : claim
        }
      }
      const strong = inferStrongCommercialType(text)
      if (strong) return { claim: text, type: strong }
      return text
    }
    if (isPlainObject(item)) {
      const copy = { ...item }
      const claimText = copy.claim ?? copy.text ?? copy.statement ?? ''
      const strong = inferStrongCommercialType(claimText)
      if (strong && !(typeof copy.type === 'string' && COMMERCIAL_CLAIM_TYPES.includes(copy.type))) copy.type = strong
      const refs = []
      for (const key of ['sourceRefs', 'refs']) {
        if (Array.isArray(copy[key])) {
          for (const ref of copy[key]) if (typeof ref === 'string' && ref.trim()) refs.push(mapRef(ref))
          delete copy[key]
        }
      }
      if (refs.length > 0) copy.sourceRefs = [...new Set(refs)]
      return copy
    }
    return String(item)
  })

  const providedKeys = prepared.map((item) => matchKey(typeof item === 'string' ? item : (item?.claim ?? item?.text ?? item?.statement ?? '')))
    .filter(key => key.length >= 12)
  const inferred = extractInferredClaims(content).filter((candidate) => {
    const key = matchKey(candidate.claim)
    return !providedKeys.some(existing => existing === key || existing.includes(key) || key.includes(existing))
  })
  return {
    claimInput: [...prepared, ...inferred],
    providedCount: prepared.length,
    inferredCount: inferred.length,
  }
}

/**
 * Run the shared content validator and claims validation, map everything to findings.
 * Validation outcome is data: content problems never throw, they become blockers/warnings.
 * @param {object} options
 * @param {object} options.content canonical content payload
 * @param {Array} [options.claims] claim strings/objects supplied by the model or Client
 * @param {object} options.pkg built context package (resolved task/settings/knowledge/sources)
 * @param {string[]} [options.allowedUrls] supplied context URLs (allow-list)
 * @param {Array<{ruleId: string, severity: string, message: string}>} [options.extraFindings]
 * @returns {{valid: boolean, blockers: number, warnings: number, findings: object[], claims: object[], content: object, claimSummary: object, stats: object|undefined}}
 */
export function validateContentAndClaims({ content, claims = [], pkg, allowedUrls = [], extraFindings = [] }) {
  const options = buildContentValidationOptions(pkg, allowedUrls)
  const contentResult = validateContentPayload(content, options)
  const canonical = contentResult.content ?? content
  const { claimInput, providedCount } = buildClaimInput({ claims, content: canonical, pkg })
  const claimsResult = validateClaims({
    claims: claimInput,
    knowledge: [...(Array.isArray(pkg.relevantKnowledge) ? pkg.relevantKnowledge : []), ...contextKnowledgeRecords(pkg)],
    sources: Array.isArray(pkg.evidenceSources) ? pkg.evidenceSources : [],
    // Request-supplied knowledge/examples are user-approved; external evidence is only
    // present in the package once approved. Private records never enter the package.
    approvedForPublic: true,
  })

  const findings = []
  const seen = new Set()
  const push = (finding) => {
    const key = `${finding.ruleId}|${finding.severity}|${finding.blockId ?? ''}|${finding.claimId ?? ''}|${finding.message}`
    if (seen.has(key)) return
    seen.add(key)
    findings.push(finding)
  }
  for (const issue of contentResult.errors) push(issueToFinding(issue, 'blocker', canonical))
  for (const issue of claimsResult.errors) push(issueToFinding(issue, 'blocker', canonical))
  for (const issue of contentResult.warnings) push(issueToFinding(issue, 'warning', canonical))
  for (const issue of claimsResult.warnings) push(issueToFinding(issue, 'warning', canonical))
  for (const issue of extraFindings) {
    push({
      ruleId: typeof issue.ruleId === 'string' && issue.ruleId ? issue.ruleId : 'normalization_note',
      severity: issue.severity === 'blocker' || issue.severity === 'suggestion' ? issue.severity : 'warning',
      message: truncate(String(issue.message ?? issue.ruleId ?? 'note'), 600),
    })
  }

  const claimsOut = claimsResult.results.map((row, index) => {
    const input = claimInput[index]
    const refs = isPlainObject(input)
      ? (Array.isArray(input.sourceRefs) ? input.sourceRefs : Array.isArray(input.refs) ? input.refs : [])
      : []
    return {
      claimId: row.claimId,
      claim: row.text,
      type: row.type,
      commercial: row.commercial,
      supportStatus: row.support,
      support: row.support,
      blocked: row.blocked,
      matchedBy: row.matchedBy,
      sourceRefs: [...refs],
      evidenceIds: [...row.evidenceIds],
      missingRefs: [...row.missingRefs],
      reasons: [...row.reasons],
      inferred: index >= providedCount,
    }
  })

  const blockers = findings.filter(finding => finding.severity === 'blocker').length
  const warnings = findings.filter(finding => finding.severity === 'warning').length
  return {
    valid: blockers === 0,
    blockers,
    warnings,
    findings,
    claims: claimsOut,
    content: canonical,
    claimSummary: claimsResult.summary,
    stats: contentResult.stats,
  }
}

/**
 * Validate one normalized generate variant, adopting the shared validator's canonical
 * content and re-rendering the markdown export from it. Round-1 fields stay intact.
 * @returns {object} annotated variant with `findings` and `claimResults`
 */
export function annotateVariantWithValidation({ variant, pkg, allowedUrls }) {
  const repairNotes = (Array.isArray(variant.warnings) ? variant.warnings : [])
    .filter(message => typeof message === 'string' && message.trim())
    .map(message => ({ ruleId: 'normalization_note', severity: 'warning', message }))
  const result = validateContentAndClaims({
    content: variant.content,
    claims: variant.claims,
    pkg,
    allowedUrls,
    extraFindings: repairNotes,
  })
  const content = result.content
  let text = variant.text
  if (content.type === 'social') text = content.text
  else if (content.type === 'website') text = renderWebsiteMarkdown(content)
  else if (content.type === 'blog') text = renderBlogMarkdown(content)
  return {
    ...variant,
    ...(content.type === 'website' || content.type === 'blog' ? { title: content.title } : {}),
    content,
    text,
    findings: result.findings,
    claimResults: result.claims,
    claimSummary: result.claimSummary,
    _validation: { valid: result.valid, blockers: result.blockers, warnings: result.warnings },
  }
}

/** Aggregate per-variant validation into the top-level `validation` block. */
export function aggregateValidation(annotatedVariants) {
  let blockers = 0
  let warnings = 0
  for (const variant of annotatedVariants) {
    blockers += variant._validation?.blockers ?? 0
    warnings += variant._validation?.warnings ?? 0
  }
  return { valid: blockers === 0, blockers, warnings }
}

/** Remove internal helper fields before serializing a variant. */
export function publicVariant(variant) {
  const { _validation, ...rest } = variant
  return rest
}
