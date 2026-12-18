/** Normalize model output into the contract's structured variants and markdown exports. */

import {
  BLOCK_TYPES, MAX_THREAD_PARTS, PAGE_TYPES, PLATFORM_LIMITS, SECTION_TYPES,
} from './config.js'
import { HostError } from './errors.js'
import {
  cleanInline, cleanText, findBannedWords, isPlainObject, safeUrl, slugify, truncate, uniqueSlug,
} from './util.js'

/** Malformed model output that a repair retry could fix. */
function malformed(message) {
  return new HostError(502, 'malformed_response', message)
}

// ── small field normalizers ────────────────────────────────────────────────

/** Array of warning strings from model output. */
export function warningList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    let text = ''
    if (typeof item === 'string') text = cleanInline(item)
    else if (isPlainObject(item)) text = cleanInline(item.message ?? item.text ?? item.warning ?? item.reason ?? '')
    if (text) out.push(truncate(text, 400))
    if (out.length >= 20) break
  }
  return out
}

/** Array of clarification questions from model output. */
function questionList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    let text = ''
    if (typeof item === 'string') text = cleanInline(item)
    else if (isPlainObject(item)) text = cleanInline(item.question ?? item.text ?? '')
    if (text) out.push(truncate(text, 300))
    if (out.length >= 8) break
  }
  return out
}

/** Claims as short strings; structured claims get their source refs appended. */
export function normalizeClaims(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const text = cleanInline(item)
      if (text) out.push(truncate(text, 500))
    } else if (isPlainObject(item)) {
      const claim = cleanInline(item.claim ?? item.text ?? item.statement ?? '')
      if (!claim) continue
      const refs = Array.isArray(item.sourceRefs)
        ? item.sourceRefs.filter(ref => typeof ref === 'string').map(ref => cleanInline(ref)).filter(Boolean)
        : []
      out.push(refs.length > 0
        ? `${truncate(claim, 380)} — ${refs.slice(0, 4).map(ref => truncate(ref, 160)).join(', ')}`
        : truncate(claim, 500))
    }
    if (out.length >= 12) break
  }
  return out
}

/** Convert a model-provided string/array into a short angle label. */
function angleFor(raw, index) {
  const label = cleanInline(raw?.angle ?? raw?.label ?? '')
  return label ? truncate(label, 80) : `Option ${index + 1}`
}

/** Normalize a section type or block type against aliases, falling back when unknown. */
function enumFromAliases(value, aliases, allowed, fallback) {
  if (typeof value !== 'string') return fallback
  const key = value.trim().toLowerCase().replace(/\s+/g, '_').replace(/-/g, '_')
  const mapped = aliases[key]
  if (mapped && allowed.includes(mapped)) return mapped
  return fallback
}

const SECTION_ALIASES = {
  hero: 'hero', header: 'hero', banner: 'hero', intro: 'hero',
  benefits: 'benefits', benefit: 'benefits', features: 'benefits', feature: 'benefits', value: 'benefits', 'why_us': 'benefits',
  pain_points: 'pain_points', problems: 'pain_points', challenges: 'pain_points', problem: 'pain_points', pain: 'pain_points', needs: 'pain_points',
  services: 'services', service: 'services', offerings: 'services', solutions: 'services', offering: 'services',
  process: 'process', how_it_works: 'process', steps: 'process', workflow: 'process', 'how_we_work': 'process',
  use_cases: 'use_cases', usecases: 'use_cases', usecase: 'use_cases', industries: 'use_cases', applications: 'use_cases',
  evidence: 'evidence', proof: 'evidence', testimonials: 'evidence', results: 'evidence', statistics: 'evidence', case_studies: 'evidence', trust: 'evidence',
  faq: 'faq', faqs: 'faq', questions: 'faq',
  cta: 'cta', call_to_action: 'cta', 'call to action': 'cta', closing: 'cta', final_cta: 'cta',
  other: 'other', about: 'other', overview: 'other', details: 'other', description: 'other',
}

const BLOCK_ALIASES = {
  heading: 'heading', header: 'heading', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
  title: 'heading', subheading: 'heading', subhead: 'heading',
  paragraph: 'paragraph', p: 'paragraph', text: 'paragraph', body: 'paragraph', copy: 'paragraph',
  list: 'list', ul: 'list', ol: 'list', bullets: 'list', bullet_list: 'list', checklist: 'list',
  quote: 'quote', blockquote: 'quote', quotation: 'quote', pullquote: 'quote',
  code: 'code', pre: 'code', codeblock: 'code', code_block: 'code', 'code-block': 'code', preformatted: 'code',
}

const PAGE_TYPE_ALIASES = {
  homepage: 'homepage', home: 'homepage', 'home-page': 'homepage', index: 'homepage',
  service: 'service', services: 'service', 'service-page': 'service',
  product: 'product', products: 'product', 'product-page': 'product',
  landing: 'landing', 'landing-page': 'landing', campaign: 'landing',
  about: 'about', 'about-us': 'about', company: 'about', team: 'about',
  faq: 'faq', faqs: 'faq', 'faq-page': 'faq',
  case_study: 'case_study', 'case-study': 'case_study', casestudy: 'case_study', 'case-studies': 'case_study',
  comparison: 'comparison', compare: 'comparison', 'versus': 'comparison', alternatives: 'comparison',
  location: 'location', local: 'location', 'location-page': 'location',
  other: 'other',
}

/** Normalize a model pageType. */
export function normalizePageType(value) {
  if (typeof value !== 'string') return 'other'
  const key = value.trim().toLowerCase().replace(/\s+/g, '-')
  const mapped = PAGE_TYPE_ALIASES[key] ?? PAGE_TYPE_ALIASES[key.replace(/-/g, '_')]
  return mapped && PAGE_TYPES.includes(mapped) ? mapped : 'other'
}

/** Normalize an outline/heading level to 2..4. */
function headingLevel(value, fallback = 2) {
  let n = fallback
  if (typeof value === 'number' && Number.isFinite(value)) n = Math.round(value)
  else if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value, 10)
    if (Number.isFinite(parsed)) n = parsed
  }
  return Math.min(4, Math.max(2, n))
}

/** Strip a leading markdown heading marker so rendered markdown does not double it. */
function stripHeadingHashes(text) {
  return text.replace(/^#{1,6}\s+/, '')
}

/** Escape a markdown link label. */
function linkLabel(label) {
  return String(label).replace(/\r?\n/g, ' ').replace(/[[\]]/g, '\\$&')
}

/** Wrap a URL for markdown when it contains characters that would break the link destination. */
function linkUrl(url) {
  return /[\s()<>]/.test(url) ? `<${url.replace(/>/g, '%3E')}>` : url
}

// ── social normalization ───────────────────────────────────────────────────

/** Convert model hashtags into deduplicated `#Tag` strings, honoring style flags and limit. */
export function normalizeHashtags(value, style) {
  const tokens = []
  const push = (raw) => {
    for (const part of String(raw).split(/[\s,]+/)) {
      let token = part.trim()
      if (!token) continue
      token = token.replace(/^#+/, '')
      try {
        token = token.replace(/[^\p{L}\p{N}_]/gu, '')
      } catch {
        token = token.replace(/[^A-Za-z0-9_]/g, '')
      }
      if (!token) continue
      tokens.push(`#${truncate(token, 60)}`)
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') push(item)
      else if (isPlainObject(item) && typeof item.tag === 'string') push(item.tag)
    }
  } else if (typeof value === 'string') {
    push(value)
  }
  const seen = new Set()
  const unique = []
  for (const token of tokens) {
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(token)
  }
  if (style.hashtags === false) {
    return { hashtags: [], removed: unique.length, disabled: true, limitApplied: false }
  }
  const limit = Number.isInteger(style.hashtagLimit) && style.hashtagLimit > 0 ? style.hashtagLimit : unique.length
  return {
    hashtags: unique.slice(0, limit),
    removed: Math.max(0, unique.length - limit),
    disabled: false,
    limitApplied: unique.length > limit,
  }
}

/** Normalize one social variant. Returns null when the variant has no usable text. */
function normalizeSocialVariant(raw, index, req) {
  const contentRaw = isPlainObject(raw.content) ? raw.content : {}
  const warnings = warningList(contentRaw.warnings)
  const platform = req.brief.platform || req.agentId

  const formatRaw = cleanInline(contentRaw.format ?? raw.format ?? '').toLowerCase()
  const partsRaw = contentRaw.parts ?? raw.parts
  const requestedParts = Array.isArray(partsRaw)
    ? partsRaw
      .map(item => (typeof item === 'string' ? cleanText(item) : isPlainObject(item) ? cleanText(item.text ?? item.content ?? '') : ''))
      .filter(Boolean)
    : []
  const textRaw = cleanText(contentRaw.text ?? raw.text ?? '')
  const threadRequested = formatRaw === 'thread' || requestedParts.length > 0
  let isThread = platform === 'x' && threadRequested && requestedParts.length > 0

  if (threadRequested && platform !== 'x') {
    warnings.push(`Thread content for ${platform} was converted to a single post.`)
  }
  if (platform === 'x' && threadRequested && requestedParts.length === 0) {
    warnings.push('The thread had no usable parts; returned as a single post instead.')
  }
  if (platform === 'x' && requestedParts.length === 1 && isThread) {
    warnings.push('A thread needs at least two parts; returned as a single post instead.')
    isThread = false
  }
  if (isThread && requestedParts.length > MAX_THREAD_PARTS) {
    requestedParts.length = MAX_THREAD_PARTS
    warnings.push(`Thread was trimmed to ${MAX_THREAD_PARTS} parts.`)
  }

  const hashtagInfo = normalizeHashtags(contentRaw.hashtags ?? raw.hashtags, req.context.style)
  if (hashtagInfo.disabled && hashtagInfo.removed > 0) {
    warnings.push(`Removed ${hashtagInfo.removed} hashtag(s) because hashtags are disabled in the project style.`)
  } else if (hashtagInfo.removed > 0) {
    warnings.push(`Trimmed hashtags to the project limit of ${req.context.style.hashtagLimit}.`)
  }

  let content
  if (isThread) {
    const parts = requestedParts.map((text, i) => ({ id: `p${i + 1}`, text }))
    const text = parts.map(part => part.text).join('\n\n')
    const limit = PLATFORM_LIMITS.x
    parts.forEach((part, i) => {
      if (part.text.length > limit) {
        warnings.push(`Thread part ${i + 1} is ${part.text.length} characters; the X limit is ${limit} per part.`)
      }
    })
    content = { type: 'social', format: 'thread', platform: 'x', parts, text, hashtags: hashtagInfo.hashtags }
  } else {
    const text = textRaw || requestedParts.join('\n\n')
    if (!text) return null
    const limit = PLATFORM_LIMITS[platform]
    if (limit && text.length > limit) {
      warnings.push(`Post is ${text.length} characters; the ${platform} limit is ${limit}.`)
    }
    content = { type: 'social', format: 'post', platform, text, hashtags: hashtagInfo.hashtags }
  }

  const variant = { id: '', angle: angleFor(raw, index), content, text: content.text, warnings, claims: normalizeClaims(raw.claims ?? raw.content?.claims) }
  const title = cleanInline(raw.title ?? contentRaw.title ?? '')
  if (title) variant.title = truncate(title, 160)
  return variant
}

// ── website normalization ─────────────────────────────────────────────────

function normalizeSections(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  let clipped = false
  for (const item of value) {
    let heading = ''
    let body = ''
    let cta = ''
    let type = 'other'
    if (typeof item === 'string') {
      body = cleanText(item)
    } else if (isPlainObject(item)) {
      heading = cleanInline(item.heading ?? item.title ?? '')
      body = cleanText(item.body ?? item.content ?? item.text ?? '')
      cta = cleanInline(item.cta ?? item.ctaText ?? '')
      type = enumFromAliases(item.type, SECTION_ALIASES, SECTION_TYPES, 'other')
    } else {
      dropped += 1
      continue
    }
    if (!heading && !body) {
      dropped += 1
      continue
    }
    if (body.length > 8000) {
      body = truncate(body, 8000)
      clipped = true
    }
    const section = { id: `s${out.length + 1}`, type, heading: truncate(heading, 300), body }
    if (cta) section.cta = truncate(cta, 200)
    out.push(section)
    if (out.length >= 20) {
      if (value.length > 20) warnings.push('Sections were capped at 20.')
      break
    }
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} empty or invalid section(s).`)
  if (clipped) warnings.push('One or more section bodies were shortened to 8000 characters.')
  return out
}

function normalizeFaqs(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  for (const item of value) {
    if (!isPlainObject(item)) {
      dropped += 1
      continue
    }
    const question = cleanInline(item.question ?? item.q ?? '')
    const answer = cleanText(item.answer ?? item.a ?? '')
    if (!question || !answer) {
      dropped += 1
      continue
    }
    // Stable IDs keep the payload canonical for the shared validator (no "ids repaired" note).
    out.push({ id: `faq-${out.length + 1}`, question: truncate(question, 300), answer: truncate(answer, 2000) })
    if (out.length >= 12) break
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} FAQ entr${dropped === 1 ? 'y' : 'ies'} missing a question or answer.`)
  return out
}

function normalizeInternalLinks(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  for (const item of value) {
    let label = ''
    let rawUrl = ''
    if (typeof item === 'string') rawUrl = item
    else if (isPlainObject(item)) {
      label = cleanInline(item.label ?? item.title ?? item.text ?? '')
      rawUrl = typeof item.url === 'string' ? item.url : typeof item.href === 'string' ? item.href : ''
    }
    const url = safeUrl(rawUrl, { allowRelative: true })
    if (!url) {
      dropped += 1
      continue
    }
    out.push({ label: truncate(label || url, 160), url })
    if (out.length >= 15) break
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} link(s) whose URL was missing or not allowed.`)
  return out
}

function normalizeReferences(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  for (const item of value) {
    let title = ''
    let rawUrl = ''
    if (typeof item === 'string') rawUrl = item
    else if (isPlainObject(item)) {
      title = cleanInline(item.title ?? item.name ?? '')
      rawUrl = typeof item.url === 'string' ? item.url : typeof item.href === 'string' ? item.href : ''
    }
    const url = safeUrl(rawUrl)
    if (!url) {
      dropped += 1
      continue
    }
    out.push({ title: truncate(title || url, 200), url })
    if (out.length >= 12) break
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} reference(s) without a valid URL.`)
  return out
}

function normalizeWebsiteVariant(raw, index, req, usedSlugs) {
  const contentRaw = isPlainObject(raw.content) ? raw.content : raw
  const warnings = warningList(contentRaw.warnings)
  const projectName = cleanInline(req.context.project.name)
  let title = cleanInline(contentRaw.title ?? raw.title ?? '')
  if (!title) title = projectName
  if (!title) {
    title = 'Untitled page'
    warnings.push('No page title was returned; using "Untitled page".')
  }
  title = truncate(title, 160)
  const pageType = normalizePageType(contentRaw.pageType ?? contentRaw.type)
  const sections = normalizeSections(contentRaw.sections ?? raw.sections, warnings)
  if (sections.length === 0) {
    const fallback = cleanText(contentRaw.body ?? contentRaw.text ?? raw.text ?? '')
    if (fallback) sections.push({ id: 's1', type: 'other', heading: '', body: truncate(fallback, 8000) })
  }
  if (sections.length === 0) warnings.push('No sections were returned; the page has metadata only.')
  const faqs = normalizeFaqs(contentRaw.faqs ?? raw.faqs, warnings)
  const internalLinks = normalizeInternalLinks(contentRaw.internalLinks ?? raw.internalLinks, warnings)
  let metaTitle = cleanInline(contentRaw.metaTitle ?? contentRaw.seoTitle ?? '')
  if (!metaTitle) metaTitle = truncate(title, 60)
  let metaDescription = cleanInline(contentRaw.metaDescription ?? contentRaw.description ?? '')
  if (!metaDescription) {
    const firstBody = sections.find(section => section.body !== '')?.body ?? ''
    metaDescription = truncate(firstBody.replace(/\s+/g, ' '), 160)
  }
  const slug = uniqueSlug(slugify(contentRaw.slug || title, 'page'), usedSlugs)
  const content = {
    type: 'website',
    format: 'page',
    title,
    slug,
    pageType,
    metaTitle: truncate(metaTitle, 120),
    metaDescription: truncate(metaDescription, 320),
    sections,
    faqs,
    internalLinks,
    warnings,
  }
  return {
    id: '',
    angle: angleFor(raw, index),
    title,
    content,
    text: '',
    warnings,
    claims: normalizeClaims(raw.claims ?? contentRaw.claims),
  }
}

// ── blog normalization ────────────────────────────────────────────────────

function normalizeBlock(raw, warnings, flags) {
  if (typeof raw === 'string') {
    const text = cleanText(raw)
    return text ? { type: 'paragraph', text: truncate(text, 8000) } : null
  }
  if (!isPlainObject(raw)) return null
  const rawType = cleanInline(raw.type ?? raw.kind ?? '').toLowerCase()
  let type = enumFromAliases(rawType, BLOCK_ALIASES, BLOCK_TYPES, '')
  if (!type) type = Array.isArray(raw.items) ? 'list' : 'paragraph'
  if (type === 'heading') {
    let text = cleanText(raw.text ?? raw.content ?? raw.heading ?? '')
    text = stripHeadingHashes(text)
    if (!text) return null
    let level
    if (raw.level !== undefined) level = headingLevel(raw.level, 2)
    else {
      const m = /^h([1-6])$/.exec(rawType)
      level = m ? headingLevel(Number(m[1]), 2) : 2
    }
    if (text.length > 300) {
      text = truncate(text, 300)
      flags.clipped = true
    }
    return { type: 'heading', text, level }
  }
  if (type === 'list') {
    let items = []
    if (Array.isArray(raw.items)) {
      items = raw.items
        .map(item => (typeof item === 'string' ? cleanInline(item.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')) : isPlainObject(item) ? cleanInline(item.text ?? item.content ?? '') : ''))
        .filter(Boolean)
    } else if (typeof raw.text === 'string') {
      items = raw.text
        .split(/\r?\n+/)
        .map(line => cleanInline(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')))
        .filter(Boolean)
    }
    if (items.length === 0) return null
    if (items.length > 25) {
      items = items.slice(0, 25)
      flags.clipped = true
    }
    items = items.map(item => truncate(item, 1000))
    return { type: 'list', text: items.join('\n'), items }
  }
  if (type === 'code') {
    let code = typeof raw.text === 'string' ? raw.text
      : typeof raw.code === 'string' ? raw.code
        : typeof raw.content === 'string' ? raw.content : ''
    code = code
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\n+$/g, '')
    if (!code.trim()) return null
    if (code.length > 8000) {
      code = truncate(code, 8000)
      flags.clipped = true
    }
    const language = cleanInline(raw.language ?? raw.lang ?? '').replace(/[^A-Za-z0-9_+#.-]/g, '').slice(0, 30)
    return { type: 'code', text: code, ...(language ? { language } : {}) }
  }
  const text = cleanText(raw.text ?? raw.quote ?? raw.content ?? raw.body ?? '')
  if (!text) return null
  if (type === 'quote') {
    if (text.length > 2000) {
      flags.clipped = true
      return { type: 'quote', text: truncate(text, 2000) }
    }
    return { type: 'quote', text }
  }
  if (text.length > 8000) {
    flags.clipped = true
    return { type: 'paragraph', text: truncate(text, 8000) }
  }
  return { type: 'paragraph', text }
}

function normalizeBlocks(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  const flags = { clipped: false }
  for (const raw of value) {
    const block = normalizeBlock(raw, warnings, flags)
    if (!block) {
      dropped += 1
      continue
    }
    out.push({ id: `b${out.length + 1}`, ...block })
    if (out.length >= 40) break
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} empty or invalid content block(s).`)
  if (flags.clipped) warnings.push('One or more content blocks were shortened to fit the output limits.')
  return out
}

function normalizeOutline(value, warnings) {
  if (!Array.isArray(value)) return []
  const out = []
  let dropped = 0
  for (const raw of value) {
    let heading = ''
    let level = 2
    if (typeof raw === 'string') heading = cleanInline(stripHeadingHashes(raw))
    else if (isPlainObject(raw)) {
      heading = cleanInline(stripHeadingHashes(raw.heading ?? raw.text ?? raw.title ?? ''))
      level = headingLevel(raw.level, 2)
    }
    if (!heading) {
      dropped += 1
      continue
    }
    out.push({ id: `h${out.length + 1}`, heading: truncate(heading, 300), level })
    if (out.length >= 30) break
  }
  if (dropped > 0) warnings.push(`Dropped ${dropped} empty outline entr${dropped === 1 ? 'y' : 'ies'}.`)
  return out
}

function normalizeBlogVariant(raw, index, req, usedSlugs) {
  const contentRaw = isPlainObject(raw.content) ? raw.content : raw
  const warnings = warningList(contentRaw.warnings)
  const projectName = cleanInline(req.context.project.name)
  let title = cleanInline(contentRaw.title ?? raw.title ?? '')
  if (!title) title = projectName
  if (!title) {
    title = 'Untitled article'
    warnings.push('No article title was returned; using "Untitled article".')
  }
  title = truncate(title, 180)
  let blocks = normalizeBlocks(contentRaw.blocks ?? raw.blocks, warnings)
  if (blocks.length === 0) {
    const fallback = cleanText(contentRaw.body ?? contentRaw.text ?? raw.text ?? '')
    if (fallback) {
      for (const paragraph of fallback.split(/\n{2,}/)) {
        const text = cleanText(paragraph)
        if (text) blocks.push({ id: `b${blocks.length + 1}`, type: 'paragraph', text: truncate(text, 8000) })
      }
    }
  }
  if (blocks.length === 0) throw malformed('A blog variant did not include any usable content blocks.')
  // Shared validator hard rule: the title is H1, so the first heading block must be H2 and
  // levels may only step down by one. Repair model embellishments here (recorded as a note)
  // instead of surfacing avoidable structural blockers; deeper hierarchy errors still surface.
  let hierarchyAdjusted = false
  let lastHeadingLevel = 1
  for (const block of blocks) {
    if (block.type !== 'heading') continue
    let level = Number.isInteger(block.level) ? block.level : 2
    if (level < 2) level = 2
    const maxLevel = Math.min(4, lastHeadingLevel + 1)
    if (level > maxLevel) {
      level = maxLevel
      hierarchyAdjusted = true
    }
    if (level !== block.level) {
      block.level = level
      hierarchyAdjusted = true
    }
    lastHeadingLevel = level
  }
  if (hierarchyAdjusted) warnings.push('Heading levels were adjusted to follow the H2 → H3 → H4 hierarchy (the title is H1).')
  let outline = normalizeOutline(contentRaw.outline ?? raw.outline, warnings)
  if (outline.length === 0 || hierarchyAdjusted) {
    const headings = blocks.filter(block => block.type === 'heading')
    outline = headings.slice(0, 30).map((block, i) => ({ id: `h${i + 1}`, heading: block.text, level: block.level ?? 2 }))
  }
  let excerpt = cleanInline(contentRaw.excerpt ?? raw.excerpt ?? '')
  if (!excerpt) {
    const firstParagraph = blocks.find(block => block.type === 'paragraph')
    if (firstParagraph) excerpt = cleanInline(truncate(firstParagraph.text.replace(/\s+/g, ' '), 200))
  }
  let seoTitle = cleanInline(contentRaw.seoTitle ?? contentRaw.metaTitle ?? '')
  if (!seoTitle) seoTitle = truncate(title, 60)
  let metaDescription = cleanInline(contentRaw.metaDescription ?? contentRaw.description ?? '')
  if (!metaDescription) metaDescription = truncate(excerpt, 160)
  const references = normalizeReferences(contentRaw.references ?? raw.references, warnings)
  const internalLinks = normalizeInternalLinks(contentRaw.internalLinks ?? raw.internalLinks, warnings)
  const slug = uniqueSlug(slugify(contentRaw.slug || title, 'article'), usedSlugs)
  const content = {
    type: 'blog',
    format: 'article',
    title,
    slug,
    excerpt: truncate(excerpt, 320),
    seoTitle: truncate(seoTitle, 120),
    metaDescription: truncate(metaDescription, 320),
    outline,
    blocks,
    references,
    internalLinks,
    warnings,
  }
  return {
    id: '',
    angle: angleFor(raw, index),
    title,
    content,
    text: '',
    warnings,
    claims: normalizeClaims(raw.claims ?? contentRaw.claims),
  }
}

// ── markdown exports ──────────────────────────────────────────────────────

/** Markdown rendering of a normalized website page. */
export function renderWebsiteMarkdown(content) {
  const parts = [`# ${content.title}`]
  for (const section of content.sections) {
    const chunk = []
    if (section.heading) chunk.push(`## ${section.heading}`)
    if (section.body) chunk.push(section.body)
    if (section.cta) chunk.push(`**CTA:** ${section.cta}`)
    if (chunk.length > 0) parts.push(chunk.join('\n\n'))
  }
  if (content.faqs.length > 0) {
    parts.push('## Frequently asked questions')
    for (const faq of content.faqs) parts.push(`### ${faq.question}\n\n${faq.answer}`)
  }
  if (content.internalLinks.length > 0) {
    parts.push('## Links')
    parts.push(content.internalLinks.map(link => `- [${linkLabel(link.label)}](${linkUrl(link.url)})`).join('\n'))
  }
  return parts.join('\n\n')
}

/** Markdown rendering of a normalized blog article. */
export function renderBlogMarkdown(content) {
  const parts = [`# ${content.title}`]
  if (content.excerpt) parts.push(`_${content.excerpt}_`)
  for (const block of content.blocks) {
    if (block.type === 'heading') {
      parts.push(`${'#'.repeat(block.level ?? 2)} ${block.text}`)
    } else if (block.type === 'paragraph') {
      parts.push(block.text)
    } else if (block.type === 'list') {
      parts.push(block.items.map(item => `- ${item}`).join('\n'))
    } else if (block.type === 'quote') {
      parts.push(block.text.split('\n').map(line => `> ${line}`).join('\n'))
    } else if (block.type === 'code') {
      const longest = Math.max(0, ...(block.text.match(/`+/g) ?? []).map(run => run.length))
      const fence = '`'.repeat(Math.max(3, longest + 1))
      const language = typeof block.language === 'string' ? block.language : ''
      parts.push(`${fence}${language}\n${block.text}\n${fence}`)
    }
  }
  if (content.references.length > 0) {
    parts.push('## References')
    parts.push(content.references.map(ref => `- [${linkLabel(ref.title)}](${linkUrl(ref.url)})`).join('\n'))
  }
  if (content.internalLinks.length > 0) {
    parts.push('## Links')
    parts.push(content.internalLinks.map(link => `- [${linkLabel(link.label)}](${linkUrl(link.url)})`).join('\n'))
  }
  return parts.join('\n\n')
}

// ── top-level result normalization ────────────────────────────────────────

/** True when the request carries enough subject matter to write about without guessing. */
function hasSubjectMatter(req) {
  const { brief, context } = req
  if (brief.topic || brief.keyMessage || brief.instruction) return true
  if (context.project.name || context.project.description || context.project.purpose) return true
  if (context.memory.some(item => item.useInDrafts !== false && (item.title || item.detail))) return true
  if (context.sources.length > 0) return true
  return false
}

/** Add deterministic clarification when there is nothing concrete to write about. */
function ensureClarifications(req, questions) {
  const out = [...questions]
  if (!hasSubjectMatter(req)) {
    const question = 'What is the main topic, offer, or message this content should focus on?'
    if (!out.some(item => item.toLowerCase().includes('main topic'))) out.unshift(question)
  }
  return out.slice(0, 8)
}

/**
 * Normalize the parsed model JSON for a generate request into the contract's variant list.
 * @param {unknown} root parsed JSON value from the model
 * @param {object} req validated generate request
 * @returns {{variants: object[], warnings: string[], clarificationQuestions: string[]}}
 * @throws {HostError} 502 malformed_response when no usable variant exists
 */
export function normalizeGenerateResult(root, req) {
  let list
  let rootWarnings = []
  let rootQuestions = []
  if (Array.isArray(root)) {
    list = root
  } else if (isPlainObject(root)) {
    rootWarnings = warningList(root.warnings)
    rootQuestions = questionList(root.clarificationQuestions)
    if (Array.isArray(root.variants)) list = root.variants
    else if (isPlainObject(root.content) || Array.isArray(root.sections) || Array.isArray(root.blocks) || typeof root.text === 'string') list = [root]
    else throw malformed('The model response did not contain a variants list.')
  } else {
    throw malformed('The model response was not a JSON object.')
  }
  list = list.filter(isPlainObject)
  if (list.length === 0) throw malformed('The model response contained no variant objects.')

  const warnings = [...rootWarnings]
  if (list.length > req.brief.count) {
    warnings.push(`The model returned ${list.length} variants; only the ${req.brief.count} requested were kept.`)
    list = list.slice(0, req.brief.count)
  }

  const usedSlugs = new Set()
  const variants = []
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i]
    let variant
    if (req.projectType === 'social') variant = normalizeSocialVariant(raw, i, req)
    else if (req.projectType === 'website') variant = normalizeWebsiteVariant(raw, i, req, usedSlugs)
    else variant = normalizeBlogVariant(raw, i, req, usedSlugs)
    if (!variant) {
      warnings.push(`Variant ${i + 1} had no usable content and was dropped.`)
      continue
    }
    variants.push(variant)
  }
  if (variants.length === 0) throw malformed('The model response did not contain any usable variants.')

  const banned = req.context.style.bannedWords
  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i]
    variant.id = `v-${i + 1}`
    if (req.projectType === 'website') variant.text = renderWebsiteMarkdown(variant.content)
    else if (req.projectType === 'blog') variant.text = renderBlogMarkdown(variant.content)
    else variant.text = variant.content.text
    if (banned) {
      const found = findBannedWords(variant.text, banned)
      if (found.length > 0) {
        variant.warnings.push(`Draft contains banned word(s): ${found.map(word => `"${word}"`).join(', ')}.`)
      }
    }
  }
  if (variants.length < req.brief.count) {
    warnings.push(`Only ${variants.length} of the ${req.brief.count} requested variants could be used.`)
  }
  if (!hasSubjectMatter(req)) {
    warnings.push('No topic, key message, instruction, or project description was supplied; the drafts may be generic.')
  }
  return {
    variants,
    warnings: [...new Set(warnings)],
    clarificationQuestions: ensureClarifications(req, rootQuestions),
  }
}

export { hasSubjectMatter }
