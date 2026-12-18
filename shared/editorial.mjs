/**
 * IntentFirst Content Studio — editorial rules, validators, state transitions, claims and
 * preference learning. Pure ESM, no dependencies.
 *
 * All validators return `{ valid, errors, warnings, content?, stats? }` and never throw
 * for bad content. Errors/warnings are objects `{ code, message, path?, ...details }`.
 * Validators take the raw payload and normalize it first (stable IDs assigned, thread
 * text derived); repairs are reported as warnings, hard-rule violations as errors.
 * Callers should persist `result.content` (the canonical payload), not the raw input.
 *
 * @module shared/editorial
 */

import {
  SCHEMA_VERSION,
  PLATFORMS,
  PLATFORM_IDS,
  EDITORIAL_STATUSES,
  SCHEDULE_STATUSES,
  DISTRIBUTION_STATUSES,
  LEGACY_STATUSES,
  RESEARCH_MODES,
  APPROVAL_STATUSES,
  PAGE_TYPES,
  SECTION_TYPES,
  BLOCK_TYPES,
  normalizeContent,
  normalizeSocialContent,
  normalizeWebsiteContent,
  normalizeBlogContent,
  normalizeContentDocument,
  normalizeContentRevision,
  normalizeWritingPreference,
  normalizeFeedbackEvent,
  deriveContentExports,
  countChars,
  extractHashtags,
  normalizeHashtags,
  parseBannedWords,
  escapeHtml,
  hashString,
  hashObject,
  isPlainObject,
  cloneDeep,
  stableStringify,
} from './schema.mjs';
import { getAgent, resolveAgent } from './registry.mjs';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class StateTransitionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StateTransitionError';
    this.code = code;
    Object.assign(this, details);
  }
}

export class PreferenceTransitionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PreferenceTransitionError';
    this.code = code;
    Object.assign(this, details);
  }
}

function err(errors, code, message, extra) {
  errors.push({ code, message, ...(extra || {}) });
}
function warn(warnings, code, message, extra) {
  warnings.push({ code, message, ...(extra || {}) });
}
function result(errors, warnings, extra = {}) {
  return { valid: errors.length === 0, errors, warnings, ...extra };
}

/* -------------------------------------------------------------------------- */
/* Domain lists                                                               */
/* -------------------------------------------------------------------------- */

export const CLAIM_TYPES = Object.freeze([
  'statistic', 'testimonial', 'price', 'offer', 'date', 'availability', 'award', 'certification',
  'comparison', 'guarantee', 'performance', 'customer', 'general', 'opinion', 'other',
]);
/** Claim types that assert a commercial fact and are BLOCKED unless supported by approved evidence. */
export const COMMERCIAL_CLAIM_TYPES = Object.freeze([
  'statistic', 'testimonial', 'price', 'offer', 'date', 'availability', 'award', 'certification',
  'comparison', 'guarantee', 'performance', 'customer',
]);
const COMMERCIAL_SET = new Set(COMMERCIAL_CLAIM_TYPES);

export const EDITORIAL_TRANSITIONS = Object.freeze({
  idea: Object.freeze(['brief', 'archived']),
  brief: Object.freeze(['draft', 'idea', 'archived']),
  draft: Object.freeze(['in_review', 'brief', 'archived']),
  in_review: Object.freeze(['approved', 'draft', 'archived']),
  approved: Object.freeze(['archived', 'draft']),
  archived: Object.freeze(['draft']),
});

/**
 * Scheduling state machine. `overdue` is normally derived from a scheduled time in the
 * past (see `deriveScheduleStatus`), but is modelled as a state so callers can persist or
 * assert it. `scheduled → overdue` and `overdue → scheduled` are legal.
 */
export const SCHEDULE_TRANSITIONS = Object.freeze({
  unscheduled: Object.freeze(['scheduled']),
  scheduled: Object.freeze(['unscheduled', 'cancelled', 'overdue']),
  overdue: Object.freeze(['scheduled', 'cancelled', 'unscheduled']),
  cancelled: Object.freeze(['scheduled']),
});

/**
 * Distribution state machine. `published` is terminal; `failed` can be retried via
 * `queued`; `unknown` can be reconciled to any outcome.
 */
export const DISTRIBUTION_TRANSITIONS = Object.freeze({
  not_dispatched: Object.freeze(['queued', 'unknown']),
  queued: Object.freeze(['dispatching', 'failed', 'unknown']),
  dispatching: Object.freeze(['accepted', 'published', 'failed', 'unknown']),
  accepted: Object.freeze(['published', 'failed', 'unknown']),
  published: Object.freeze([]),
  failed: Object.freeze(['queued', 'unknown']),
  unknown: Object.freeze(['queued', 'accepted', 'published', 'failed']),
});

/* -------------------------------------------------------------------------- */
/* Text helpers: slug, banned words (URL-preserving), CTA                     */
/* -------------------------------------------------------------------------- */

/** Lowercase, hyphenated slug suggestion from a title (ASCII-folded where possible). */
export function slugify(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80);
}

const URL_SPAN_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const MARKDOWN_LINK_RE = /\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function urlSpans(text) {
  const s = typeof text === 'string' ? text : '';
  const spans = [];
  for (const m of s.matchAll(URL_SPAN_RE)) {
    let end = m.index + m[0].length;
    // trailing sentence punctuation is not part of the URL
    while (end > m.index && /[.,;:!?)\]]/.test(s[end - 1])) end -= 1;
    spans.push([m.index, end]);
  }
  for (const m of s.matchAll(MARKDOWN_LINK_RE)) {
    const target = m[2];
    const start = m.index + m[0].indexOf(target);
    spans.push([start, start + target.length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  return spans;
}

function insideSpans(spans, index, length = 0) {
  for (const [start, end] of spans) {
    if (index >= start && index + length <= end) return true;
    if (index >= start && index < end) return true;
  }
  return false;
}

function termRegex(term) {
  const escaped = String(term).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const lead = /^[\p{L}\p{N}]/u.test(term) ? '(?<![\\p{L}\\p{N}_])' : '';
  const trail = /[\p{L}\p{N}]$/u.test(term) ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${lead}${escaped}${trail}`, 'giu');
}

/**
 * URL-preserving banned-word check. Terms are comma/newline separated (v2 style) or an
 * array; matching is case-insensitive, word-bounded where the term starts/ends with a
 * letter or digit, and IGNORES anything inside URLs or markdown-link targets — so a
 * banned word that merely appears in a legitimate URL is not flagged.
 * @param {string} text
 * @param {string|string[]} bannedWords
 * @returns {{ matches: Array<{term:string,index:number,matched:string}>, ignoredInUrls: number, terms: string[] }}
 */
export function checkBannedWords(text, bannedWords) {
  const s = typeof text === 'string' ? text : '';
  const terms = parseBannedWords(bannedWords);
  const spans = urlSpans(s);
  const matches = [];
  let ignoredInUrls = 0;
  const seen = new Set();
  for (const term of terms) {
    let re;
    try { re = termRegex(term); } catch { continue; }
    for (const m of s.matchAll(re)) {
      if (insideSpans(spans, m.index, m[0].length)) { ignoredInUrls += 1; continue; }
      const key = `${term.toLowerCase()}|${m.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ term, index: m.index, matched: m[0] });
    }
  }
  matches.sort((a, b) => a.index - b.index || a.term.localeCompare(b.term));
  return { matches, ignoredInUrls, terms };
}

/**
 * Remove banned words/phrases while leaving every URL and markdown-link target intact.
 * Whitespace left behind is tidied. This replaces the legacy `applyBannedWords`, which
 * could corrupt links.
 * @param {string} text
 * @param {string|string[]} bannedWords
 * @returns {string}
 */
export function removeBannedWordsPreservingUrls(text, bannedWords) {
  const s = typeof text === 'string' ? text : '';
  const terms = parseBannedWords(bannedWords);
  if (!terms.length) return s;
  const spans = urlSpans(s);
  const tidy = (segment) => segment
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.;:!?])/g, '$1')
    .replace(/[ \t]+\n/g, '\n');
  const removeIn = (segment) => {
    let out = segment;
    for (const term of terms) {
      let re;
      try { re = termRegex(term); } catch { continue; }
      out = out.replace(re, '');
    }
    return tidy(out);
  };
  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor) continue;
    out += removeIn(s.slice(cursor, start));
    out += s.slice(start, end);
    cursor = end;
  }
  out += removeIn(s.slice(cursor));
  return out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Alias kept for callers migrating from the v2 client helper. */
export const applyBannedWords = removeBannedWordsPreservingUrls;
export const applyBannedWordsPreservingUrls = removeBannedWordsPreservingUrls;

/* ---- CTA helpers --------------------------------------------------------- */

function trimCtaPunct(value) {
  return String(value || '').trim().replace(/[\s.!?]+$/, '');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ctaParts(ctaRaw) {
  const cta = String(ctaRaw || '').trim();
  if (!cta) return null;
  const urlMatch = cta.match(/https?:\/\/\S+/i);
  const url = urlMatch ? urlMatch[0] : '';
  const phrase = url ? trimCtaPunct(cta.replace(url, '').trim()) : trimCtaPunct(cta);
  return { cta, url, phrase: phrase || '' };
}

/**
 * Count how many times a CTA appears in text (case-insensitive, trailing punctuation
 * ignored). With a URL CTA, the phrase counts even if the URL is missing, matching the
 * v2 append-CTA semantics.
 * @param {string} text
 * @param {string} ctaRaw
 * @returns {number}
 */
export function countCtaOccurrences(text, ctaRaw) {
  const s = String(text || '').toLowerCase();
  const parts = ctaParts(ctaRaw);
  if (!parts) return 0;
  const countOf = (needle) => {
    if (!needle) return 0;
    let count = 0;
    let index = 0;
    const n = needle.toLowerCase();
    while ((index = s.indexOf(n, index)) !== -1) { count += 1; index += n.length; }
    return count;
  };
  const full = countOf(parts.cta);
  if (full > 0) return full;
  if (parts.url) {
    const phraseCount = countOf(parts.phrase);
    const urlCount = countOf(parts.url);
    return Math.max(phraseCount, urlCount);
  }
  return 0;
}

/**
 * Append/dedupe/replace a CTA in text, URL-safe.
 *  - mode `dedupe` (default, same behaviour as the v2 `appendCta`): append the CTA only
 *    when it is not already present; if the phrase is present but the URL is missing,
 *    append just the URL.
 *  - mode `replace`: remove `previousCta` occurrences first (if supplied), then dedupe-append.
 *  - mode `force`: always append, even if already present (callers should rarely need this).
 * @param {string} text
 * @param {string} ctaRaw
 * @param {{ mode?: 'dedupe'|'replace'|'force', previousCta?: string, separator?: string }} [options]
 * @returns {string}
 */
export function applyCta(text, ctaRaw, options = {}) {
  const mode = ['dedupe', 'replace', 'force'].includes(options.mode) ? options.mode : 'dedupe';
  const separator = typeof options.separator === 'string' ? options.separator : '\n\n';
  let clean0 = String(text || '').trim();
  const parts = ctaParts(ctaRaw);
  if (!parts) return clean0;
  if (mode === 'replace' && options.previousCta) clean0 = removeCta(clean0, options.previousCta);
  const lowerClean = clean0.toLowerCase();
  const lowerCta = parts.cta.toLowerCase();
  const lowerPhrase = parts.phrase.toLowerCase();
  const fullPresent = lowerCta && lowerClean.includes(lowerCta);
  const phrasePresent = lowerPhrase && lowerClean.includes(lowerPhrase);
  if (mode !== 'force') {
    if (fullPresent) return clean0;
    if (parts.url && phrasePresent) {
      return lowerClean.includes(parts.url.toLowerCase()) ? clean0 : clean0 + separator + parts.url;
    }
    if (!parts.url && phrasePresent) return clean0;
  }
  return clean0 + (clean0 ? separator : '') + parts.cta;
}

/** Remove a CTA (full text, or phrase + optional URL) from text; whitespace is tidied. */
export function removeCta(text, ctaRaw) {
  let s = String(text || '');
  const parts = ctaParts(ctaRaw);
  if (!parts) return s.trim();
  const candidates = [];
  if (parts.cta) candidates.push(parts.cta);
  if (parts.url && parts.phrase) candidates.push(`${parts.phrase}\\s*${escapeRegExp(parts.url)}`);
  for (const candidate of candidates) {
    s = s.replace(new RegExp(escapeRegExp(candidate), 'gi'), '');
  }
  return s
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Replace an old CTA with a new one (dedupe-append after removal). */
export function replaceCta(text, previousCta, newCta) {
  return applyCta(text, newCta, { mode: 'replace', previousCta });
}

/**
 * Apply CTA handling to a social content payload. For threads the CTA is applied to the
 * last part only; text is re-derived from parts.
 */
export function applyCtaToSocialContent(content, ctaRaw, options = {}) {
  const c = normalizeSocialContent(content);
  if (c.type !== 'social') return c;
  if (c.format === 'thread') {
    const parts = c.parts.map((part) => ({ ...part }));
    const last = parts[parts.length - 1];
    if (last) last.text = applyCta(last.text, ctaRaw, options);
    return normalizeSocialContent({ ...c, parts });
  }
  return normalizeSocialContent({ ...c, text: applyCta(c.text, ctaRaw, options) });
}

/* -------------------------------------------------------------------------- */
/* Social validator                                                           */
/* -------------------------------------------------------------------------- */

function resolveValidationPlatform(raw, options) {
  let agent = null;
  if (options.agentId) {
    agent = getAgent(options.agentId);
    if (!agent || agent.registered !== true) agent = null;
  }
  const expected = (agent && agent.allowedPlatforms[0]) || (PLATFORMS[options.platform] ? options.platform : '');
  return { agent, expected };
}

function socialLinkListEmpty() { return []; }

/**
 * Validate a social post/thread payload.
 * @param {object} payload
 * @param {object} [options]
 * @param {string} [options.platform] expected platform (wins over payload.platform; mismatch is a warning)
 * @param {string} [options.agentId] expected agent (its platform wins)
 * @param {string|string[]} [options.bannedWords]
 * @param {string} [options.cta] required CTA; missing → warning (error if requireCta), duplicated → warning
 * @param {boolean} [options.requireCta]
 * @param {boolean} [options.hashtags] default true; false → any hashtag is an error
 * @param {number} [options.hashtagLimit] effective cap; defaults to platform baseline cap
 * @param {number} [options.maxChars] extra cap; effective limit = min(platform limit, maxChars)
 * @param {boolean} [options.emoji] false → emoji use is a warning
 * @returns {{valid:boolean, errors:object[], warnings:object[], content:object, stats:object}}
 */
export function validateSocialPayload(payload, options = {}) {
  const errors = [];
  const warnings = [];
  const raw = isPlainObject(payload) ? payload : {};
  const { agent, expected } = resolveValidationPlatform(raw, options);
  const rawPlatformValid = PLATFORMS[raw.platform] ? raw.platform : '';
  if (raw.platform !== undefined && raw.platform !== null && raw.platform !== '' && !rawPlatformValid) {
    err(errors, 'unknown_platform', `Unknown social platform "${String(raw.platform)}"`, { path: 'platform' });
  }
  if (agent && agent.category !== 'platform') {
    err(errors, 'agent_not_social', `Agent "${agent.id}" is not a social platform agent`, { path: 'platform' });
  }
  let platformId = expected || rawPlatformValid;
  if (!platformId) {
    if (!rawPlatformValid && (raw.platform === undefined || raw.platform === '')) err(errors, 'missing_platform', 'Social payload needs a platform', { path: 'platform' });
    platformId = 'linkedin';
  }
  if (expected && rawPlatformValid && rawPlatformValid !== expected) {
    warn(warnings, 'platform_mismatch', `Payload platform "${rawPlatformValid}" differs from the expected platform "${expected}"; validating against "${expected}".`, { path: 'platform' });
  }
  const platform = PLATFORMS[platformId];

  const rawFormat = typeof raw.format === 'string' ? raw.format.trim().toLowerCase() : '';
  if (raw.type !== undefined && raw.type !== 'social') err(errors, 'wrong_type', `Expected type "social", got "${String(raw.type)}"`, { path: 'type' });
  if (rawFormat && rawFormat !== 'post' && rawFormat !== 'thread') err(errors, 'invalid_format', `Social format must be "post" or "thread", got "${rawFormat}"`, { path: 'format' });

  // repair warnings for stable IDs / derived thread fields
  const rawParts = Array.isArray(raw.parts) ? raw.parts : [];
  if (rawFormat === 'thread' || (rawFormat === '' && rawParts.length > 1)) {
    if (rawParts.length) {
      const ids = rawParts.map((part) => (isPlainObject(part) && typeof part.id === 'string' ? part.id : ''));
      if (ids.some((id) => !id) || new Set(ids.filter(Boolean)).size !== ids.filter(Boolean).length) {
        warn(warnings, 'part_ids_repaired', 'Thread part IDs were missing or duplicated; stable unique IDs were assigned (existing valid IDs preserved).', { path: 'parts' });
      }
    } else if (typeof raw.text === 'string' && raw.text.trim()) {
      warn(warnings, 'thread_parts_derived_from_text', 'Thread payload had no parts; parts were derived from blank-line-separated text.', { path: 'parts' });
    }
  }
  if (rawFormat === 'post' && rawParts.length > 1) {
    warn(warnings, 'parts_ignored_for_post', 'Payload has format "post" but supplied multiple parts; parts were ignored and text was used. Use format "thread" for threads.', { path: 'parts' });
  }

  const content = normalizeSocialContent({ ...raw, platform: platformId });
  if (content.format !== (rawFormat || content.format) && rawFormat) {
    // normalize only changes format when rawFormat was empty; guard just in case
  }
  if (Array.isArray(raw.parts) && content.format === 'thread') {
    const oldTexts = raw.parts.map((part) => (typeof part === 'string' ? part : (isPlainObject(part) ? part.text : '')));
    const newTexts = content.parts.map((part) => part.text);
    if (oldTexts.length === newTexts.length && oldTexts.some((textValue, index) => textValue !== newTexts[index])) {
      warn(warnings, 'thread_numbering_renumbered', 'Derived "(i/n) " thread prefixes were renumbered from part position and current part count; part IDs were preserved.', { path: 'parts' });
    }
  }

  const limit = Math.max(1, Math.min(platform.limit, Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0 ? Number(options.maxChars) : Infinity));
  const banned = options.bannedWords ?? (options.style && options.style.bannedWords);
  const enforceHashtags = options.hashtags !== false && !(options.style && options.style.hashtags === false);
  const rawCap = Number.isFinite(Number(options.hashtagLimit)) ? Number(options.hashtagLimit) : (options.style && Number(options.style.hashtagLimit) > 0 ? Number(options.style.hashtagLimit) : platform.hashtagCap);
  const cap = enforceHashtags ? Math.max(0, Math.min(platform.hashtagCap, rawCap)) : 0;

  let fullText = content.text;
  if (content.format === 'thread') {
    if (!content.parts || content.parts.length < 2) err(errors, 'thread_min_parts', 'A thread needs at least two parts', { path: 'parts' });
    if (!platform.supportsThreads) err(errors, 'thread_not_supported', `${platform.label} does not support threads in this registry baseline; return a single post.`, { path: 'format' });
    if (agent && !agent.formats.includes('thread')) err(errors, 'thread_not_supported', `Agent "${agent.id}" does not support threads.`, { path: 'format' });
    for (const [index, part] of content.parts.entries()) {
      if (!part.text || !part.text.trim()) { err(errors, 'empty_part', `Thread part ${part.id} is empty`, { path: `parts[${index}]`, partId: part.id }); continue; }
      const count = countChars(part.text);
      if (count > limit) {
        err(errors, 'platform_limit_exceeded', `Thread part ${part.id} is ${count} characters; the ${platform.label} baseline limit is ${limit} per part.`, { path: `parts[${index}]`, partId: part.id, count, limit, platform: platformId });
      }
    }
    fullText = content.parts.map((part) => part.text).join('\n\n');
  } else {
    if (!content.text || !content.text.trim()) {
      err(errors, 'empty_content', 'Post text is empty', { path: 'text' });
    } else {
      const count = countChars(content.text);
      if (count > limit) {
        err(errors, 'platform_limit_exceeded', `Post is ${count} characters; the ${platform.label} baseline limit is ${limit}.`, { path: 'text', count, limit, platform: platformId });
      }
    }
  }

  // hashtags
  const textTags = extractHashtags(fullText);
  const declaredTags = normalizeHashtags(Array.isArray(raw.hashtags) ? raw.hashtags : []);
  const allTags = [...textTags];
  for (const tag of declaredTags) if (!allTags.some((t) => t.toLowerCase() === tag.toLowerCase())) allTags.push(tag);
  const notInText = declaredTags.filter((tag) => !textTags.some((t) => t.toLowerCase() === tag.toLowerCase()));
  if (notInText.length) warn(warnings, 'hashtag_not_in_text', `hashtags[] lists ${notInText.join(', ')} which do not appear in the text; they still count toward the cap.`, { path: 'hashtags', tags: notInText });
  if (allTags.length && !enforceHashtags) {
    err(errors, 'hashtags_disabled', `Hashtags are not allowed by the resolved settings, but the payload contains: ${allTags.join(' ')}`, { path: 'hashtags', tags: allTags });
  } else if (allTags.length > cap) {
    err(errors, 'too_many_hashtags', `Payload has ${allTags.length} hashtag(s) (${allTags.join(' ')}); the effective cap is ${cap}.`, { path: 'hashtags', count: allTags.length, cap, tags: allTags });
  }

  // banned words (URL-preserving)
  const bannedResult = checkBannedWords(fullText, banned);
  for (const match of bannedResult.matches) {
    err(errors, 'banned_word', `Banned word/phrase "${match.term}" appears at character ${match.index} (outside URLs).`, { path: 'text', term: match.term, index: match.index });
  }

  // CTA
  const cta = typeof options.cta === 'string' ? options.cta.trim() : '';
  const ctaCount = cta ? countCtaOccurrences(fullText, cta) : 0;
  if (cta) {
    if (ctaCount === 0) {
      if (options.requireCta === true) err(errors, 'cta_missing', `The required CTA was not found in the payload text: "${cta}"`, { path: 'text', cta });
      else warn(warnings, 'cta_missing', `The requested CTA does not appear in the payload text: "${cta}"`, { path: 'text', cta });
    } else if (ctaCount > 1) {
      warn(warnings, 'cta_duplicated', `The CTA appears ${ctaCount} times; keep one CTA (use applyCta/replaceCta to dedupe or replace).`, { path: 'text', cta, count: ctaCount });
    }
  }

  // emoji policy (advisory)
  if (options.emoji === false && /\p{Extended_Pictographic}/u.test(fullText)) {
    warn(warnings, 'emoji_disallowed', 'Emoji are disabled by resolved settings but the payload uses emoji.', { path: 'text' });
  }

  const counts = content.format === 'thread' ? content.parts.map((part) => countChars(part.text)) : [countChars(content.text)];
  const stats = {
    platform: platformId,
    format: content.format,
    limit,
    baselineLimit: platform.limit,
    counts,
    totalChars: counts.reduce((sum, n) => sum + n, 0),
    countingUnit: 'grapheme-clusters (Unicode-aware baseline; platform-specific weighting not applied)',
    hashtags: allTags,
    hashtagCap: platform.hashtagCap,
    hashtagLimit: cap,
    ctaOccurrences: ctaCount,
    bannedWordsChecked: bannedResult.terms,
    bannedWordMatches: bannedResult.matches.length,
    bannedWordsIgnoredInUrls: bannedResult.ignoredInUrls,
    policyVersion: platform.policyVersion,
    verifiedAt: platform.verifiedAt,
    isCurrentPlatformPolicy: false,
  };
  return result(errors, warnings, { content, stats });
}

/* -------------------------------------------------------------------------- */
/* Link extraction + allow-list validation                                    */
/* -------------------------------------------------------------------------- */

function cleanBareUrl(raw) {
  let url = String(raw || '').trim();
  while (url.length && /[.,;:!?)\]]$/.test(url)) {
    // keep a closing paren when it is balanced inside the URL (e.g. wikipedia links)
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (url.endsWith(')') && closes > opens) { url = url.slice(0, -1); continue; }
    url = url.slice(0, -1);
  }
  return url;
}

/** Extract markdown links and bare URLs from text, in order of appearance. */
export function extractLinksFromText(text) {
  const s = typeof text === 'string' ? text : '';
  const out = [];
  const spans = [];
  for (const m of s.matchAll(MARKDOWN_LINK_RE)) {
    const url = cleanBareUrl(m[2]);
    if (!url) continue;
    out.push({ url, label: m[1] || '', kind: 'markdown', index: m.index });
    spans.push([m.index, m.index + m[0].length]);
  }
  for (const m of s.matchAll(URL_SPAN_RE)) {
    if (spans.some(([start, end]) => m.index >= start && m.index < end)) continue;
    const url = cleanBareUrl(m[0]);
    if (!url) continue;
    out.push({ url, label: '', kind: 'bare', index: m.index });
  }
  // root-relative markdown links were already captured by MARKDOWN_LINK_RE
  return out.sort((a, b) => a.index - b.index);
}

/** Classify a URL: internal | external | unsafe | other. */
export function classifyLink(url, { siteUrl = '' } = {}) {
  const u = String(url || '').trim();
  if (!u) return 'unsafe';
  if (/^(?:javascript|data|vbscript|file):/i.test(u)) return 'unsafe';
  if (u.startsWith('//')) return 'external';
  if (u.startsWith('/')) return 'internal';
  if (/^(?:mailto:|tel:)/i.test(u)) return 'other';
  if (/^(?:https?:)?\/\//i.test(u)) {
    try {
      const parsed = new URL(u, siteUrl || 'https://invalid.invalid');
      if (siteUrl) {
        try {
          const site = new URL(siteUrl);
          if (parsed.hostname.replace(/^www\./i, '').toLowerCase() === site.hostname.replace(/^www\./i, '').toLowerCase()) return 'internal';
        } catch { /* ignore */ }
      }
      return 'external';
    } catch { return 'unsafe'; }
  }
  // relative path such as "pricing" (no scheme): treat as internal
  return 'internal';
}

/** Normalize a URL to a comparison key (origin + path without trailing slash + query). */
export function normalizeUrlKey(url, { siteUrl = '' } = {}) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^(?:mailto:|tel:)/i.test(u)) return u.toLowerCase();
  try {
    if (u.startsWith('/') && siteUrl) {
      const base = new URL(siteUrl);
      const parsed = new URL(u, base.origin);
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '') || '/'}${parsed.search}`;
    }
    const parsed = new URL(u, siteUrl || 'https://invalid.invalid');
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '') || '/'}${parsed.search}`;
  } catch {
    return u.replace(/\/+$/, '');
  }
}

function collectAllowlist(options) {
  const sources = [options.allowedUrls, options.suppliedUrls, options.allowedInternalLinks, options.allowedLinks, options.knownLinks];
  let provided = false;
  const urls = [];
  for (const list of sources) {
    if (list === undefined || list === null) continue;
    provided = true;
    if (typeof list === 'string') urls.push(list);
    else if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string') urls.push(item);
        else if (isPlainObject(item) && typeof item.url === 'string') urls.push(item.url);
      }
    } else if (list instanceof Set) {
      for (const item of list) if (typeof item === 'string') urls.push(item);
    }
  }
  return { provided, urls };
}

function validateLinkList(links, options, errors, warnings, label = 'link') {
  const allow = collectAllowlist(options);
  const siteUrl = typeof options.siteUrl === 'string' ? options.siteUrl : '';
  const keys = new Set(allow.urls.map((url) => normalizeUrlKey(url, { siteUrl })));
  const internal = [];
  const external = [];
  const unsupportedInternal = [];
  const unsupportedExternal = [];
  const unsafe = [];
  for (const link of links) {
    const kind = classifyLink(link.url, { siteUrl });
    const key = normalizeUrlKey(link.url, { siteUrl });
    if (kind === 'unsafe') {
      unsafe.push(link);
      err(errors, 'unsafe_url', `${label} uses an unsafe or invalid URL: "${link.url}". Only http(s), mailto, tel and root-relative URLs are allowed.`, { path: link.path || 'links', url: link.url });
      continue;
    }
    if (kind === 'internal') internal.push(link); else external.push(link);
    if (!allow.provided) continue;
    if (keys.has(key)) continue;
    if (kind === 'internal') {
      unsupportedInternal.push(link);
      err(errors, 'unsupported_internal_link', `Internal link "${link.url}" is not in the supplied allow-list; do not invent internal links or pages.`, { path: link.path || 'links', url: link.url });
    } else {
      unsupportedExternal.push(link);
      err(errors, 'unsupported_external_link', `External link "${link.url}" was not supplied as an allowed URL; do not invent links.`, { path: link.path || 'links', url: link.url });
    }
  }
  if (!allow.provided && links.length) {
    warn(warnings, 'link_allowlist_not_provided', 'No allowedUrls/suppliedUrls/allowedInternalLinks were supplied; link targets could not be checked against supplied URLs (unsafe schemes are still rejected).');
  }
  return { internal, external, unsupportedInternal, unsupportedExternal, unsafe, allowlistProvided: allow.provided };
}

/**
 * Collect and check every link in a website/blog payload against an allow-list. Useful
 * on its own for "no fabricated internal links / citations" reporting.
 */
export function checkPayloadLinks(content, options = {}) {
  const c = normalizeContent(content);
  const errors = [];
  const warnings = [];
  const links = [];
  const pushText = (textValue, path) => {
    for (const link of extractLinksFromText(textValue)) links.push({ ...link, path });
  };
  if (c.type === 'website') {
    c.internalLinks.forEach((link, index) => links.push({ url: link.url, label: link.label, kind: 'internalLink', path: `internalLinks[${index}]` }));
    c.sections.forEach((section, index) => {
      pushText(section.heading, `sections[${index}].heading`);
      pushText(section.body, `sections[${index}].body`);
      pushText(section.cta, `sections[${index}].cta`);
    });
    c.faqs.forEach((faq, index) => {
      pushText(faq.question, `faqs[${index}].question`);
      pushText(faq.answer, `faqs[${index}].answer`);
    });
  } else if (c.type === 'blog') {
    c.internalLinks.forEach((link, index) => links.push({ url: link.url, label: link.label, kind: 'internalLink', path: `internalLinks[${index}]` }));
    c.blocks.forEach((block, index) => {
      if (block.type === 'list') (block.items || []).forEach((item, itemIndex) => pushText(item, `blocks[${index}].items[${itemIndex}]`));
      else pushText(block.text, `blocks[${index}].text`);
    });
    c.references.forEach((ref, index) => { if (ref.url) links.push({ url: ref.url, label: ref.title, kind: 'reference', path: `references[${index}].url` }); });
  } else {
    pushText(c.text, 'text');
  }
  const report = validateLinkList(links, options, errors, warnings, 'content');
  return { links, ...report, errors, warnings, valid: errors.length === 0 };
}

/* -------------------------------------------------------------------------- */
/* Website validator                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Validate a website page payload: title, slug, meta fields, ordered sections with
 * stable IDs, FAQs, internal links. Internal/external links must be in the allow-list
 * when one is supplied; otherwise a warning is emitted and only unsafe schemes fail.
 * @param {object} payload
 * @param {object} [options] `{siteUrl, allowedUrls, suppliedUrls, allowedInternalLinks, bannedWords, cta, requireCta}`
 */
export function validateWebsitePayload(payload, options = {}) {
  const errors = [];
  const warnings = [];
  const raw = isPlainObject(payload) ? payload : {};
  if (raw.type !== undefined && raw.type !== 'website') err(errors, 'wrong_type', `Expected type "website", got "${String(raw.type)}"`, { path: 'type' });
  if (raw.format !== undefined && raw.format !== 'page') err(errors, 'wrong_format', `Expected format "page", got "${String(raw.format)}"`, { path: 'format' });
  const rawSections = Array.isArray(raw.sections) ? raw.sections : [];
  const rawIds = rawSections.map((section) => (isPlainObject(section) && typeof section.id === 'string' ? section.id : ''));
  if (rawIds.some((id) => !id) || new Set(rawIds.filter(Boolean)).size !== rawIds.filter(Boolean).length) {
    warn(warnings, 'section_ids_repaired', 'Section IDs were missing or duplicated; stable unique IDs were assigned (existing valid IDs preserved).', { path: 'sections' });
  }
  const content = normalizeWebsiteContent(raw);
  const rawFaqIds = (Array.isArray(raw.faqs) ? raw.faqs : []).map((faq) => (isPlainObject(faq) && typeof faq.id === 'string' ? faq.id : ''));
  if (rawFaqIds.some((id) => !id) || new Set(rawFaqIds.filter(Boolean)).size !== rawFaqIds.filter(Boolean).length) {
    warn(warnings, 'faq_ids_repaired', 'FAQ IDs were missing or duplicated; stable unique IDs were assigned.', { path: 'faqs' });
  }

  if (!content.title) err(errors, 'missing_title', 'Website content needs a title.', { path: 'title' });
  else if (countChars(content.title) > 120) warn(warnings, 'title_long', 'Page title is longer than 120 characters.', { path: 'title', count: countChars(content.title) });
  if (!content.slug) err(errors, 'missing_slug', `Website content needs a slug (suggested: "${slugify(content.title)}").`, { path: 'slug' });
  else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(content.slug)) err(errors, 'invalid_slug', `Slug "${content.slug}" must be lowercase letters/digits separated by single hyphens (suggested: "${slugify(content.title)}").`, { path: 'slug' });
  if (!PAGE_TYPES.includes(content.pageType)) err(errors, 'invalid_page_type', `pageType "${content.pageType}" must be one of: ${PAGE_TYPES.join(', ')}`, { path: 'pageType' });
  if (!content.metaTitle) err(errors, 'missing_meta_title', 'metaTitle is required.', { path: 'metaTitle' });
  else if (countChars(content.metaTitle) > 60) warn(warnings, 'meta_title_long', `metaTitle is ${countChars(content.metaTitle)} characters; aim for <= 60.`, { path: 'metaTitle', count: countChars(content.metaTitle) });
  if (!content.metaDescription) err(errors, 'missing_meta_description', 'metaDescription is required.', { path: 'metaDescription' });
  else {
    const len = countChars(content.metaDescription);
    if (len < 120 || len > 160) warn(warnings, 'meta_description_length', `metaDescription is ${len} characters; aim for 120-160.`, { path: 'metaDescription', count: len });
  }
  if (!content.sections.length) err(errors, 'missing_sections', 'Website content needs at least one section.', { path: 'sections' });
  const seenTypes = new Set();
  content.sections.forEach((section, index) => {
    if (!SECTION_TYPES.includes(section.type)) err(errors, 'invalid_section_type', `Section ${section.id} type "${section.type}" must be one of: ${SECTION_TYPES.join(', ')}`, { path: `sections[${index}].type` });
    if (!section.heading && !section.body) err(errors, 'empty_section', `Section ${section.id} has neither heading nor body.`, { path: `sections[${index}]` });
    if (section.type === 'hero') {
      if (seenTypes.has('hero')) warn(warnings, 'multiple_hero_sections', 'More than one "hero" section is present.', { path: `sections[${index}]` });
      seenTypes.add('hero');
    }
    if (section.cta && countChars(section.cta) > 120) warn(warnings, 'cta_long', `Section ${section.id} CTA is longer than 120 characters.`, { path: `sections[${index}].cta` });
  });
  const seenQuestions = new Set();
  content.faqs.forEach((faq, index) => {
    if (!faq.question || !faq.answer) err(errors, 'empty_faq', `FAQ ${faq.id} needs both question and answer.`, { path: `faqs[${index}]` });
    const q = faq.question.trim().toLowerCase();
    if (q) {
      if (seenQuestions.has(q)) err(errors, 'duplicate_faq', `Duplicate FAQ question: "${faq.question}"`, { path: `faqs[${index}]` });
      seenQuestions.add(q);
    }
  });
  const seenLinkUrls = new Set();
  content.internalLinks.forEach((link, index) => {
    if (!link.url) err(errors, 'missing_link_url', `internalLinks[${index}] has no URL.`, { path: `internalLinks[${index}]` });
    else {
      const key = `${link.url}|${link.label}`;
      if (seenLinkUrls.has(key)) warn(warnings, 'duplicate_link', `Duplicate internal link: "${link.url}"`, { path: `internalLinks[${index}]` });
      seenLinkUrls.add(key);
      if (classifyLink(link.url, { siteUrl: options.siteUrl || '' }) === 'external') warn(warnings, 'internal_link_is_external', `internalLinks[${index}] points to an external URL; confirm it belongs in internalLinks.`, { path: `internalLinks[${index}]` });
    }
  });

  const linkReport = checkPayloadLinks(content, options);
  errors.push(...linkReport.errors);
  warnings.push(...linkReport.warnings);

  // CTA policy
  const cta = typeof options.cta === 'string' ? options.cta.trim() : '';
  let ctaCount = 0;
  if (cta) {
    const allText = [content.sections.map((s) => `${s.body || ''}\n${s.cta || ''}`).join('\n'), content.faqs.map((f) => f.answer || '').join('\n')].join('\n');
    ctaCount = countCtaOccurrences(allText, cta);
    if (ctaCount === 0) {
      if (options.requireCta === true) err(errors, 'cta_missing', `The required CTA was not found in the page copy: "${cta}"`, { path: 'sections' });
      else warn(warnings, 'cta_missing', `The requested CTA does not appear in the page copy: "${cta}"`, { path: 'sections' });
    } else if (ctaCount > 1) warn(warnings, 'cta_duplicated', `The CTA phrase appears ${ctaCount} times; consider one primary CTA.`, { path: 'sections', count: ctaCount });
  }

  // banned words over all user-visible copy
  const banned = options.bannedWords ?? (options.style && options.style.bannedWords);
  const surfaces = [
    ['title', content.title], ['metaTitle', content.metaTitle], ['metaDescription', content.metaDescription],
    ...content.sections.flatMap((s, i) => [[`sections[${i}].heading`, s.heading], [`sections[${i}].body`, s.body], [`sections[${i}].cta`, s.cta]]),
    ...content.faqs.flatMap((f, i) => [[`faqs[${i}].question`, f.question], [`faqs[${i}].answer`, f.answer]]),
  ];
  for (const [path, value] of surfaces) {
    for (const match of checkBannedWords(value, banned).matches) {
      err(errors, 'banned_word', `Banned word/phrase "${match.term}" appears in ${path}.`, { path, term: match.term, index: match.index });
    }
  }

  const stats = {
    sections: content.sections.length,
    faqs: content.faqs.length,
    internalLinks: content.internalLinks.length,
    links: linkReport.links.length,
    words: content.sections.reduce((sum, section) => sum + String(`${section.heading} ${section.body} ${section.cta}`).trim().split(/\s+/).filter(Boolean).length, 0),
    ctaOccurrences: ctaCount,
    linkAllowlistProvided: linkReport.allowlistProvided,
  };
  return result(errors, warnings, { content, stats });
}

/* -------------------------------------------------------------------------- */
/* Blog validator                                                             */
/* -------------------------------------------------------------------------- */

function tokenizeForMatch(text) {
  const tokens = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return tokens.filter((t) => (t.length >= 4 || /\d/.test(t)) && !['that', 'this', 'with', 'from', 'have', 'your', 'their', 'about', 'which', 'when', 'what', 'will', 'they', 'them', 'were', 'been', 'more', 'most', 'into', 'than', 'then', 'also', 'such', 'only', 'over', 'under', 'very'].includes(t));
}

/**
 * Validate a blog article payload: required SEO fields, block types, heading hierarchy
 * (title is H1 → first heading block must be H2, no skipped levels), citations
 * `[n]` mapped to references, references/internal links allow-listed.
 * @param {object} payload
 * @param {object} [options] `{siteUrl, allowedUrls, suppliedUrls, allowedInternalLinks, bannedWords, requireCitations}`
 */
export function validateBlogPayload(payload, options = {}) {
  const errors = [];
  const warnings = [];
  const raw = isPlainObject(payload) ? payload : {};
  if (raw.type !== undefined && raw.type !== 'blog') err(errors, 'wrong_type', `Expected type "blog", got "${String(raw.type)}"`, { path: 'type' });
  if (raw.format !== undefined && raw.format !== 'article') err(errors, 'wrong_format', `Expected format "article", got "${String(raw.format)}"`, { path: 'format' });
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  const rawIds = rawBlocks.map((block) => (isPlainObject(block) && typeof block.id === 'string' ? block.id : ''));
  if (rawIds.some((id) => !id) || new Set(rawIds.filter(Boolean)).size !== rawIds.filter(Boolean).length) {
    warn(warnings, 'block_ids_repaired', 'Block IDs were missing or duplicated; stable unique IDs were assigned (existing valid IDs preserved).', { path: 'blocks' });
  }
  const content = normalizeBlogContent(raw);
  if (Array.isArray(raw.outline) && raw.outline.length && content.outline.length && stableStringify(raw.outline.map((o) => ({ heading: isPlainObject(o) ? o.heading : '', level: isPlainObject(o) ? o.level : undefined }))) !== stableStringify(content.outline.map((o) => ({ heading: o.heading, level: o.level })))) {
    warn(warnings, 'outline_out_of_sync', 'outline differed from the heading blocks; blocks are authoritative and outline was re-derived from them.', { path: 'outline' });
  }

  if (!content.title) err(errors, 'missing_title', 'Blog content needs a title.', { path: 'title' });
  if (!content.slug) err(errors, 'missing_slug', `Blog content needs a slug (suggested: "${slugify(content.title)}").`, { path: 'slug' });
  else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(content.slug)) err(errors, 'invalid_slug', `Slug "${content.slug}" must be lowercase letters/digits separated by single hyphens (suggested: "${slugify(content.title)}").`, { path: 'slug' });
  if (!content.excerpt) err(errors, 'missing_excerpt', 'excerpt is required for a blog article.', { path: 'excerpt' });
  else if (countChars(content.excerpt) > 300) warn(warnings, 'excerpt_long', 'excerpt is longer than 300 characters.', { path: 'excerpt', count: countChars(content.excerpt) });
  if (!content.seoTitle) err(errors, 'missing_seo_title', 'seoTitle is required.', { path: 'seoTitle' });
  else if (countChars(content.seoTitle) > 60) warn(warnings, 'seo_title_long', `seoTitle is ${countChars(content.seoTitle)} characters; aim for <= 60.`, { path: 'seoTitle', count: countChars(content.seoTitle) });
  if (!content.metaDescription) err(errors, 'missing_meta_description', 'metaDescription is required.', { path: 'metaDescription' });
  else {
    const len = countChars(content.metaDescription);
    if (len < 120 || len > 160) warn(warnings, 'meta_description_length', `metaDescription is ${len} characters; aim for 120-160.`, { path: 'metaDescription', count: len });
  }

  if (!content.blocks.length) err(errors, 'missing_blocks', 'Blog content needs at least one block.', { path: 'blocks' });
  let lastHeadingLevel = 1; // title is H1
  let headingCount = 0;
  let bodyBlocks = 0;
  const headingTexts = new Set();
  const citationMarkers = [];
  content.blocks.forEach((block, index) => {
    const path = `blocks[${index}]`;
    if (!BLOCK_TYPES.includes(block.type)) {
      err(errors, 'invalid_block_type', `Block ${block.id} type "${block.type}" must be one of: ${BLOCK_TYPES.join(', ')}`, { path: `${path}.type` });
      return;
    }
    if (block.type === 'heading') {
      headingCount += 1;
      if (!block.text || !block.text.trim()) err(errors, 'empty_block', `Heading block ${block.id} is empty.`, { path: `${path}.text` });
      const level = block.level;
      if (![2, 3, 4].includes(level)) {
        err(errors, 'heading_level_invalid', `Heading block ${block.id} has level ${level}; use H2-H4 inside the article (the title is H1).`, { path: `${path}.level` });
      } else {
        if (headingCount === 1 && level !== 2) err(errors, 'heading_hierarchy_start', `The first heading block ${block.id} must be H2 (it follows the H1 title); got H${level}.`, { path: `${path}.level` });
        if (level > lastHeadingLevel + 1) err(errors, 'heading_hierarchy_skip', `Heading block ${block.id} jumps from H${lastHeadingLevel} to H${level}; do not skip heading levels.`, { path: `${path}.level` });
        lastHeadingLevel = level;
      }
      const lower = (block.text || '').trim().toLowerCase();
      if (lower) {
        if (headingTexts.has(lower)) warn(warnings, 'duplicate_heading', `Duplicate heading text: "${block.text}"`, { path: `${path}.text` });
        headingTexts.add(lower);
      }
    } else if (block.type === 'list') {
      if (!block.items || !block.items.length) err(errors, 'empty_list', `List block ${block.id} has no items.`, { path: `${path}.items` });
      bodyBlocks += 1;
    } else if (block.type === 'code') {
      if (!block.text || !block.text.trim()) err(errors, 'empty_block', `Code block ${block.id} is empty.`, { path: `${path}.text` });
      bodyBlocks += 1;
    } else {
      if (!block.text || !block.text.trim()) err(errors, 'empty_block', `Block ${block.id} (${block.type}) is empty.`, { path: `${path}.text` });
      bodyBlocks += 1;
    }
    // numeric citation markers (not markdown links "[x](...)" and not footnote links)
    const scan = block.type === 'list' ? (block.items || []).join('\n') : (block.text || '');
    for (const m of scan.matchAll(/\[(\d{1,3})\](?!\()/g)) citationMarkers.push({ n: Number(m[1]), blockId: block.id, path });
  });
  if (!headingCount) warn(warnings, 'no_headings', 'Article has no heading blocks; use H2 sections for scannability and SEO.', { path: 'blocks' });
  if (!bodyBlocks) warn(warnings, 'no_body_blocks', 'Article has no paragraph/list/quote/code blocks.', { path: 'blocks' });

  // citations + references
  const refCount = content.references.length;
  content.references.forEach((ref, index) => {
    if (!ref.title && !ref.url && !ref.sourceId) err(errors, 'empty_reference', `references[${index}] needs at least a title, url or sourceId.`, { path: `references[${index}]` });
    if (ref.url) {
      const kind = classifyLink(ref.url);
      if (kind === 'unsafe') err(errors, 'unsafe_url', `references[${index}] has an unsafe or invalid URL: "${ref.url}"`, { path: `references[${index}].url`, url: ref.url });
      else if (kind === 'internal') err(errors, 'invalid_reference_url', `references[${index}] points to an internal/relative URL; references should cite external or supplied sources.`, { path: `references[${index}].url`, url: ref.url });
    } else if (!ref.sourceId) {
      warn(warnings, 'reference_without_url', `references[${index}] has no URL or sourceId; readers cannot verify it.`, { path: `references[${index}]` });
    }
  });
  const seenMarkers = new Set();
  for (const marker of citationMarkers) {
    if (marker.n < 1 || marker.n > refCount) {
      err(errors, 'unknown_citation', `Citation [${marker.n}] in block ${marker.blockId} does not match any supplied reference (there are ${refCount} reference(s)).`, { path: marker.path, n: marker.n, references: refCount });
    }
    seenMarkers.add(marker.n);
  }
  if (refCount > 0 && citationMarkers.length === 0) {
    warn(warnings, 'references_not_cited', 'References are listed but no numeric citation markers like [1] appear in the body; do not claim a statement is cited unless it is.', { path: 'references' });
  }
  if (options.requireCitations === true && bodyBlocks > 0 && citationMarkers.length === 0) {
    err(errors, 'citations_required', 'The task requires citations, but the article has no [n] citation markers linked to references.', { path: 'blocks' });
  }

  // links: body links, internal links, references
  const linkReport = checkPayloadLinks(content, options);
  errors.push(...linkReport.errors);
  warnings.push(...linkReport.warnings);

  // banned words
  const banned = options.bannedWords ?? (options.style && options.style.bannedWords);
  const surfaces = [
    ['title', content.title], ['excerpt', content.excerpt], ['seoTitle', content.seoTitle], ['metaDescription', content.metaDescription],
    ...content.blocks.flatMap((block, index) => (block.type === 'list'
      ? (block.items || []).map((item, itemIndex) => [`blocks[${index}].items[${itemIndex}]`, item])
      : [[`blocks[${index}].text`, block.text]])),
  ];
  for (const [path, value] of surfaces) {
    for (const match of checkBannedWords(value, banned).matches) {
      err(errors, 'banned_word', `Banned word/phrase "${match.term}" appears in ${path}.`, { path, term: match.term, index: match.index });
    }
  }

  const words = content.blocks.reduce((sum, block) => sum + (block.type === 'list' ? (block.items || []).join(' ') : block.text || '').trim().split(/\s+/).filter(Boolean).length, 0);
  const stats = {
    blocks: content.blocks.length,
    headings: headingCount,
    words,
    citations: citationMarkers.length,
    citationNumbers: [...new Set(citationMarkers.map((m) => m.n))].sort((a, b) => a - b),
    references: refCount,
    internalLinks: content.internalLinks.length,
    links: linkReport.links.length,
    linkAllowlistProvided: linkReport.allowlistProvided,
  };
  return result(errors, warnings, { content, stats });
}

/**
 * Validate any content payload by type (inferred when `type` is absent or from options.type).
 * @param {object} content
 * @param {object} [options]
 */
export function validateContentPayload(content, options = {}) {
  const c = normalizeContent(content);
  const type = ['social', 'website', 'blog'].includes(options.type) ? options.type : c.type;
  if (type === 'website') return validateWebsitePayload(content, options);
  if (type === 'blog') return validateBlogPayload(content, options);
  return validateSocialPayload(content, options);
}
export const validateContent = validateContentPayload;

/* -------------------------------------------------------------------------- */
/* Claims / evidence mapping                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Infer a claim type from its wording when the caller did not label it. Conservative:
 * only clear commercial patterns (currency, %, guarantees, awards, customer counts...).
 */
export function inferClaimType(textValue) {
  const s = String(textValue || '');
  if (/\b(?:guarantee[ds]?|risk[- ]free|money[- ]back)\b/i.test(s)) return 'guarantee';
  if (/[$€£¥]\s?\d/.test(s) || /\b(?:price|pricing|costs?|per month|per seat|per user|subscription|fee)\b/i.test(s)) return 'price';
  if (/\b(?:save|saving|discount|deal|sale|free trial|off)\b[^.]{0,30}\d+(?:\.\d+)?\s?(?:%|percent\b)/i.test(s) || /\b(?:discount|free trial|sale|special offer|limited offer)\b/i.test(s)) return 'offer';
  if (/\b(?:trusted by|used by|served by|serving|join(?:ed)?)\s+\d[\d,]*\+?\s+(?:customers|clients|teams|users|businesses|companies|freelancers)\b/i.test(s)) return 'customer';
  if (/\b(?:award[- ]winning|won (?:an? )?award|rated\s+#?\d|#1\b|number one|certified|certification|iso\s?\d|accredited)\b/i.test(s)) return /\bcertif|accredit|iso\s?\d/i.test(s) ? 'certification' : 'award';
  if (/\b(?:increase[sd]?|boost(?:s|ed)?|grow(?:s|th)?|save[sd]?|cut|reduce[sd]?|improve[sd]?|drop(?:s|ped)?|double[sd]?|triple[sd]?)\b[^.]{0,60}\b\d+(?:\.\d+)?\s?(?:%|percent\b|x\b)/i.test(s)) return 'performance';
  if (/(?:^|\s)\d+(?:\.\d+)?\s?(?:%|percent\b)/i.test(s) || /\b(?:survey|study|statistics?|research (?:shows|found)|data shows|report found)\b/i.test(s)) return 'statistic';
  if (/\b(?:best|leading|fastest|cheapest|most popular|top[- ]rated|versus|vs\.?|compared (?:to|with))\b/i.test(s)) return 'comparison';
  if (/\b(?:testimonial|what (?:our|my) (?:customers|clients) say)\b/i.test(s)) return 'testimonial';
  if (/\b(?:launch(?:es|ing|ed)? on|available (?:on|from)|deadline|offer ends|ends on)\b/i.test(s)) return 'date';
  if (/\b(?:in stock|sold out|available now|limited time|limited seats|only \d+ left)\b/i.test(s)) return 'availability';
  return 'general';
}

function normalizeClaim(raw, index) {
  if (typeof raw === 'string') {
    const textValue = raw.trim();
    const type = inferClaimType(textValue);
    return { id: `claim-${index + 1}`, text: textValue, type, commercial: COMMERCIAL_SET.has(type), refs: [], explicitSupport: '', raw: { text: textValue } };
  }
  const r = isPlainObject(raw) ? raw : {};
  const textValue = String(r.text ?? r.claim ?? r.statement ?? '').trim();
  const declared = CLAIM_TYPES.includes(r.type) ? r.type : '';
  const inferred = inferClaimType(textValue);
  const type = declared && declared !== 'general' ? declared : inferred;
  const refs = [];
  const pushRefs = (value) => {
    if (typeof value === 'string' && value.trim()) refs.push(value.trim());
    else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string' && item.trim()) refs.push(item.trim());
  };
  pushRefs(r.sourceRefs);
  pushRefs(r.refs);
  pushRefs(r.evidenceIds);
  pushRefs(r.knowledgeIds);
  pushRefs(r.citations);
  pushRefs(r.sourceIds);
  const explicitSupport = ['supported', 'unverified', 'unsupported', 'opinion'].includes(r.support) ? r.support : '';
  const commercial = r.commercial === true || COMMERCIAL_SET.has(type) || (r.commercial !== false && type === 'general' && COMMERCIAL_SET.has(inferred));
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `claim-${index + 1}`,
    text: textValue,
    type,
    commercial,
    refs: [...new Set(refs)],
    explicitSupport,
    raw: r,
  };
}

function buildEvidencePool(knowledge, sources, options = {}) {
  const pool = [];
  const includePrivate = options.includePrivate === true;
  for (const item of Array.isArray(knowledge) ? knowledge : []) {
    if (!isPlainObject(item)) continue;
    const approval = APPROVAL_STATUSES.includes(item.approval) ? item.approval : (item.approved === true ? 'approved' : 'pending');
    const visibility = ['public', 'internal', 'private'].includes(item.visibility) ? item.visibility : 'internal';
    pool.push({
      kind: 'knowledge',
      id: String(item.id ?? ''),
      text: `${item.title || ''} ${item.detail || item.text || ''}`.trim(),
      url: '',
      approval,
      visibility,
      approvedForPublic: typeof item.approvedForPublic === 'boolean' ? item.approvedForPublic : null,
      eligible: approval === 'approved' && (visibility !== 'private' || includePrivate),
      window: String(item.detail || item.text || ''),
    });
  }
  for (const item of Array.isArray(sources) ? sources : []) {
    if (!isPlainObject(item)) continue;
    const approval = APPROVAL_STATUSES.includes(item.approval) ? item.approval : (item.approved === true ? 'approved' : 'pending');
    const visibility = ['public', 'internal', 'private'].includes(item.visibility) ? item.visibility : 'internal';
    pool.push({
      kind: 'source',
      id: String(item.id ?? ''),
      text: `${item.title || ''} ${item.excerpt || item.snippet || ''}`.trim(),
      url: String(item.url || ''),
      approval,
      visibility,
      approvedForPublic: typeof item.approvedForPublic === 'boolean' ? item.approvedForPublic : null,
      eligible: approval === 'approved' && (visibility !== 'private' || includePrivate),
      window: String(item.excerpt || item.snippet || ''),
    });
  }
  return pool;
}

function isPublicAllowed(entry, approvedForPublic) {
  if (Array.isArray(approvedForPublic) || approvedForPublic instanceof Set) {
    const set = approvedForPublic instanceof Set ? approvedForPublic : new Set(approvedForPublic);
    if (!set.has(entry.id)) return false;
  } else if (approvedForPublic === true) {
    // all approved records allowed unless explicitly not public
  } else {
    return entry.approvedForPublic === true;
  }
  return entry.approvedForPublic !== false;
}

/**
 * Map each claim to supporting evidence and a support status.
 * Status: `supported` (approved + public-cleared evidence found), `unverified` (evidence
 * exists but is not approved/cleared, or explicitly unverified), `unsupported` (no
 * evidence found), `opinion` (type opinion / support opinion).
 *
 * @param {object[]} claims
 * @param {object[]} [knowledge]
 * @param {object[]} [sources]
 * @param {object} [options] `{approvedForPublic?: boolean|string[]|Set<string>, includePrivate?: boolean, matchThreshold?: number}`
 * @returns {object[]} result rows (also see validateClaims for errors)
 */
export function mapClaimEvidence(claims, knowledge = [], sources = [], options = {}) {
  const pool = buildEvidencePool(knowledge, sources, options);
  const approvedForPublic = options.approvedForPublic;
  const threshold = typeof options.matchThreshold === 'number' ? options.matchThreshold : 0.7;
  const rows = [];
  (Array.isArray(claims) ? claims : []).forEach((raw, index) => {
    const claim = normalizeClaim(raw, index);
    const row = {
      claimId: claim.id, text: claim.text, type: claim.type, commercial: claim.commercial,
      support: 'unsupported', evidenceIds: [], missingRefs: [], gatedRefs: [], reasons: [],
      matchedBy: '', blocked: false,
    };
    if (!claim.text) {
      row.support = 'unsupported';
      row.reasons.push('empty_claim');
      row.blocked = claim.commercial;
      rows.push(row);
      return;
    }
    if (!claim.commercial && (claim.type === 'opinion' || claim.explicitSupport === 'opinion')) {
      row.support = 'opinion';
      row.reasons.push('opinion_not_a_factual_claim');
      rows.push(row);
      return;
    }
    const supported = [];
    const gated = [];
    const missing = [];
    for (const ref of claim.refs) {
      const found = pool.filter((entry) => entry.id === ref || (entry.url && entry.url === ref));
      if (!found.length) { missing.push(ref); continue; }
      for (const entry of found) {
        if (!entry.eligible) { gated.push({ id: entry.id, reason: entry.approval !== 'approved' ? 'evidence_not_approved' : 'evidence_private' }); continue; }
        if (isPublicAllowed(entry, approvedForPublic)) supported.push(entry);
        else gated.push({ id: entry.id, reason: 'evidence_not_approved_for_public' });
      }
    }
    if (claim.refs.length) {
      if (supported.length) {
        row.support = 'supported';
        row.evidenceIds = [...new Set(supported.map((e) => e.id))];
        row.matchedBy = 'refs';
      } else if (gated.length) {
        row.support = 'unverified';
        row.matchedBy = 'refs';
        row.reasons.push(...[...new Set(gated.map((g) => g.reason))]);
      } else {
        row.support = 'unsupported';
        row.matchedBy = 'refs';
        row.reasons.push('referenced_evidence_not_found');
      }
      row.missingRefs = missing;
      row.gatedRefs = gated;
      if (gated.length) row.reasons.push(...(row.support === 'unverified' ? [] : [...new Set(gated.map((g) => g.reason))]));
      if (missing.length) row.reasons.push('missing_refs');
    } else {
      // lexical fallback: claim text substantially covered by one approved evidence record
      const claimTokens = tokenizeForMatch(claim.text);
      let best = null;
      let bestCoverage = 0;
      if (claimTokens.length) {
        for (const entry of pool) {
          if (!entry.eligible) continue;
          const entryTokens = new Set(tokenizeForMatch(entry.text));
          if (!entryTokens.size) continue;
          const matched = claimTokens.filter((t) => entryTokens.has(t)).length;
          const coverage = matched / claimTokens.length;
          if (matched >= 2 && coverage > bestCoverage) { best = entry; bestCoverage = coverage; }
        }
      }
      if (best && bestCoverage >= threshold) {
        row.matchedBy = 'text';
        row.evidenceIds = [best.id];
        if (isPublicAllowed(best, approvedForPublic)) {
          row.support = 'supported';
        } else {
          row.support = 'unverified';
          row.gatedRefs = [{ id: best.id, reason: 'evidence_not_approved_for_public' }];
          row.reasons.push('evidence_not_approved_for_public');
        }
      } else if (claim.explicitSupport === 'unverified') {
        row.support = 'unverified';
        row.reasons.push('marked_unverified');
      } else {
        row.support = 'unsupported';
        row.reasons.push('no_supporting_evidence_found');
      }
    }
    if (claim.commercial && row.support !== 'supported') row.blocked = true;
    rows.push(row);
  });
  return rows;
}

/**
 * Validate claim/evidence mapping and block unsupported commercial claims.
 *  - commercial claims (statistics, testimonials, prices/offers, dates, availability,
 *    awards, certifications, comparisons, guarantees, performance, customer counts) that
 *    are not `supported` are ERRORS (`unsupported_commercial_claim`) → valid:false;
 *  - non-commercial unsupported/unverified claims are warnings (errors when `strict:true`);
 *  - evidence referenced by a claim must be approved and, for public content, cleared by
 *    `approvedForPublic` (boolean true → all approved unless approvedForPublic===false;
 *    array/Set → only those ids; false/omitted → only records with approvedForPublic===true).
 *  - opinions are allowed.
 *
 * @param {{claims?: any[], knowledge?: object[], sources?: object[], approvedForPublic?: boolean|string[]|Set<string>, strict?: boolean, includePrivate?: boolean}} input
 */
export function validateClaims(input = {}) {
  const { claims, knowledge = [], sources = [], approvedForPublic, strict = false, includePrivate = false } = isPlainObject(input) ? input : {};
  const errors = [];
  const warnings = [];
  const list = Array.isArray(claims) ? claims : [];
  const rows = mapClaimEvidence(list, knowledge, sources, { approvedForPublic, includePrivate });
  for (const row of rows) {
    if (row.support === 'opinion') continue;
    if (row.commercial) {
      if (row.support !== 'supported') {
        const why = row.reasons.length ? ` (${row.reasons.join(', ')})` : '';
        err(errors, 'unsupported_commercial_claim', `Commercial claim "${row.text}" (${row.type}) is ${row.support}${why}. Add approved, public-cleared evidence or remove/soften the claim.`, { claimId: row.claimId, type: row.type, support: row.support, reasons: row.reasons });
      }
    } else if (row.support === 'unsupported') {
      const entry = { code: 'claim_unsupported', message: `Claim "${row.text}" has no supporting evidence.`, claimId: row.claimId };
      if (strict) errors.push(entry); else warnings.push(entry);
    } else if (row.support === 'unverified') {
      const entry = { code: 'claim_unverified', message: `Claim "${row.text}" is unverified or relies on evidence not approved/cleared for public use.`, claimId: row.claimId };
      if (strict) errors.push(entry); else warnings.push(entry);
    }
    if (row.gatedRefs.length) {
      warn(warnings, 'claim_evidence_not_usable', `Claim "${row.text}" references evidence that is not usable for this output: ${row.gatedRefs.map((g) => `${g.id} (${g.reason})`).join(', ')}.`, { claimId: row.claimId });
    }
    if (row.missingRefs.length) {
      warn(warnings, 'claim_evidence_refs_missing', `Claim "${row.text}" references unknown evidence: ${row.missingRefs.join(', ')}.`, { claimId: row.claimId });
    }
  }
  const summary = {
    total: rows.length,
    supported: rows.filter((r) => r.support === 'supported').length,
    unverified: rows.filter((r) => r.support === 'unverified').length,
    unsupported: rows.filter((r) => r.support === 'unsupported').length,
    opinion: rows.filter((r) => r.support === 'opinion').length,
    blocked: rows.filter((r) => r.blocked).length,
  };
  return { valid: errors.length === 0, errors, warnings, results: rows, summary };
}

/* -------------------------------------------------------------------------- */
/* State transitions                                                          */
/* -------------------------------------------------------------------------- */

const TRANSITIONS = { editorial: EDITORIAL_TRANSITIONS, schedule: SCHEDULE_TRANSITIONS, distribution: DISTRIBUTION_TRANSITIONS };

/** True when `from → to` is allowed for the given state machine (editorial|schedule|distribution). */
export function canTransition(kind, from, to) {
  const table = TRANSITIONS[kind];
  if (!table) throw new Error(`canTransition: unknown state machine "${kind}"`);
  return Array.isArray(table[from]) && table[from].includes(to);
}

/** Validate a transition without throwing. @returns {{valid:boolean, errors:object[], kind:string, from:string, to:string}} */
export function validateTransition(kind, from, to) {
  const table = TRANSITIONS[kind];
  if (!table) throw new Error(`validateTransition: unknown state machine "${kind}"`);
  const errors = [];
  if (!Object.prototype.hasOwnProperty.call(table, from)) err(errors, 'unknown_from_state', `Unknown ${kind} state "${String(from)}"`, { state: from });
  if (!Object.prototype.hasOwnProperty.call(table, to)) err(errors, 'unknown_to_state', `Unknown ${kind} state "${String(to)}"`, { state: to });
  if (!errors.length && !table[from].includes(to)) {
    err(errors, 'invalid_transition', `${kind}: transition ${from} → ${to} is not allowed (allowed: ${table[from].length ? table[from].join(', ') : 'none'}).`, { from, to, allowed: table[from].slice() });
  }
  return { valid: errors.length === 0, errors, kind, from, to };
}

/** Throw StateTransitionError when the transition is not allowed. */
export function assertTransition(kind, from, to) {
  const check = validateTransition(kind, from, to);
  if (!check.valid) {
    throw new StateTransitionError('invalid_transition', check.errors[0].message, { kind, from, to, allowed: (TRANSITIONS[kind] && TRANSITIONS[kind][from]) || [] });
  }
  return true;
}

/**
 * Transition a document's editorial status. Returns a NEW document; input is not mutated.
 * Editorial state is independent of scheduling, distribution and legacy usage.
 */
export function transitionEditorial(document, to, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const current = isPlainObject(document) ? document : {};
  const from = current.editorialStatus;
  assertTransition('editorial', from, to);
  const next = cloneDeep(current);
  next.editorialStatus = to;
  next.updatedAt = now;
  if (to === 'archived') next.archivedAt = now;
  else if (next.archivedAt !== undefined) next.archivedAt = null;
  return next;
}

/**
 * Transition a SchedulePublication's scheduling state. Returns a new record.
 * `to: 'scheduled'` requires a finite `scheduledFor` (new option or existing); published
 * records cannot be cancelled.
 */
export function transitionSchedule(record, to, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const current = isPlainObject(record) ? record : {};
  const from = current.scheduleStatus;
  assertTransition('schedule', from, to);
  if (to === 'cancelled' && ['published', 'accepted'].includes(current.distributionStatus)) {
    throw new StateTransitionError('already_published', `Cannot cancel scheduling: distribution is already "${current.distributionStatus}".`, { from, to, distributionStatus: current.distributionStatus });
  }
  const next = cloneDeep(current);
  if (options.scheduledFor !== undefined) {
    if (options.scheduledFor === null) next.scheduledFor = null;
    else if (Number.isFinite(options.scheduledFor)) next.scheduledFor = options.scheduledFor;
    else if (typeof options.scheduledFor === 'string' && Number.isFinite(Date.parse(options.scheduledFor))) next.scheduledFor = Date.parse(options.scheduledFor);
  }
  if (to === 'scheduled' && !Number.isFinite(next.scheduledFor)) {
    throw new StateTransitionError('missing_schedule_time', 'Scheduling requires a finite scheduledFor timestamp.', { from, to });
  }
  next.scheduleStatus = to;
  next.updatedAt = now;
  if (to === 'cancelled') next.cancelledAt = now;
  else if (to === 'scheduled' || to === 'unscheduled') next.cancelledAt = null;
  if (to === 'unscheduled') next.scheduledFor = null;
  return next;
}

/**
 * Transition a SchedulePublication's distribution state. Returns a new record.
 * Attempt accounting, errors and timestamps are updated; `published` is terminal.
 */
export function transitionDistribution(record, to, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const current = isPlainObject(record) ? record : {};
  const from = current.distributionStatus;
  assertTransition('distribution', from, to);
  const next = cloneDeep(current);
  if (!isPlainObject(next.distribution)) next.distribution = { status: from, attemptCount: 0, externalId: '', permalink: '', lastError: '', lastAttemptAt: null, updatedAt: now };
  next.distributionStatus = to;
  next.distribution.status = to;
  next.distribution.updatedAt = now;
  if (to === 'dispatching') {
    next.distribution.attemptCount = (Number(next.distribution.attemptCount) || 0) + 1;
    next.distribution.lastAttemptAt = now;
    next.distribution.lastError = '';
  }
  if (to === 'failed') {
    next.distribution.lastAttemptAt = now;
    next.distribution.lastError = String(options.error || options.reason || next.distribution.lastError || 'Distribution failed').slice(0, 1000);
  }
  if (to === 'queued') next.distribution.lastError = '';
  if (options.externalId) next.distribution.externalId = String(options.externalId).slice(0, 300);
  if (options.permalink) next.distribution.permalink = String(options.permalink).slice(0, 2048);
  if (to === 'published') next.publishedAt = now;
  next.updatedAt = now;
  return next;
}

/**
 * Derive the effective scheduling state at `now`: a `scheduled` record whose
 * `scheduledFor` is in the past and that is not already accepted/published is `overdue`.
 */
export function deriveScheduleStatus(record, now = Date.now()) {
  if (!isPlainObject(record)) return 'unscheduled';
  if (record.scheduleStatus === 'scheduled' && Number.isFinite(record.scheduledFor) && record.scheduledFor < now && !['published', 'accepted'].includes(record.distributionStatus)) return 'overdue';
  return record.scheduleStatus;
}

/** True when a scheduled publication is past due at `now`. */
export function isOverdue(record, now = Date.now()) {
  return deriveScheduleStatus(record, now) === 'overdue';
}

/* -------------------------------------------------------------------------- */
/* Preference learning                                                        */
/* -------------------------------------------------------------------------- */

/** Defaults: a proposal needs repeated evidence, never a single edit. */
export const DEFAULT_PREFERENCE_THRESHOLDS = Object.freeze({
  minSupport: 3,
  minDistinctTargets: 2,
  minConfidence: 0.6,
  maxAgainstRatio: 0.25,
  minRuleLength: 4,
});

/** Normalize a feedback rule into a stable grouping key. */
export function normalizePreferenceRule(rule) {
  return String(rule || '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/[.!?]+$/, '');
}

function candidateFromFeedback(event) {
  if (event.rule && event.rule.trim().length >= 2) return event.rule.trim();
  if ((event.signal === 'reject' || (event.signal === 'rating' && event.rating !== null && event.rating <= 2)) && event.reason && event.reason.trim().length >= 3) {
    const reason = event.reason.trim().replace(/\s+/g, ' ').slice(0, 160);
    return `Avoid: ${reason}`;
  }
  return '';
}

function feedbackStance(event) {
  if (event.signal === 'preference_against') return 'against';
  if (event.signal === 'preference_support') return 'support';
  if (event.signal === 'rating') {
    if (event.rating !== null && event.rating >= 4) return 'against';
    if (event.rating !== null && event.rating <= 2) return 'support';
    return 'neutral';
  }
  if (['edit', 'rewrite', 'reject', 'comment'].includes(event.signal)) return 'support';
  if (['approve', 'publish'].includes(event.signal)) return 'against';
  return 'neutral';
}

function preferenceKindForRule(rule) {
  if (/^avoid[:\s]/i.test(rule)) return 'avoid';
  if (/\btone\b/i.test(rule)) return 'tone';
  if (/\bemoji\b/i.test(rule)) return 'format';
  if (/\bhashtags?\b/i.test(rule)) return 'format';
  return 'prefer';
}

/**
 * Turn feedback events into WritingPreference proposals. A proposal is created only
 * when support reaches configurable thresholds — by default ≥3 supporting events across
 * ≥2 distinct targets (documents/revisions/runs), confidence ≥0.6 and against-ratio
 * ≤0.25 — so a single edit (or repeated edits to the same draft) never becomes a rule.
 *
 * Candidate rules come from `event.rule` (explicit) or, for reject/low-rating feedback
 * with a reason, `Avoid: <reason>`. Proposal scope is local by default: `project` when a
 * projectId is known, otherwise `author`; `brand`/`global` only when explicitly requested.
 * Nothing is approved here: proposals start as `status:'proposed'` and must go through
 * `applyPreferenceDecision`.
 *
 * @param {object[]} feedbackEvents
 * @param {object} [options] `{thresholds?, scope?, projectId?, authorId?, brandId?, now?}`
 * @returns {{proposals: object[], skipped: object[], thresholds: object}}
 */
export function feedbackToPreferenceProposal(feedbackEvents, options = {}) {
  const thresholds = { ...DEFAULT_PREFERENCE_THRESHOLDS, ...(isPlainObject(options.thresholds) ? options.thresholds : {}) };
  for (const key of Object.keys(DEFAULT_PREFERENCE_THRESHOLDS)) {
    if (Number.isFinite(options[key])) thresholds[key] = options[key];
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const events = (Array.isArray(feedbackEvents) ? feedbackEvents : []).map((raw, index) => {
    const copy = isPlainObject(raw) ? { ...raw } : {};
    if (!copy.id) copy.id = `fb-${index + 1}`;
    return normalizeFeedbackEvent(copy, { now });
  });
  const firstProjectId = events.find((e) => e.projectId)?.projectId || '';
  const firstAuthorId = events.find((e) => e.authorId)?.authorId || '';
  const firstBrandId = events.find((e) => e.brandId)?.brandId || '';
  const projectId = options.projectId || firstProjectId;
  const authorId = options.authorId || firstAuthorId;
  const brandId = options.brandId || firstBrandId;
  const requestedScope = ['project', 'author', 'brand', 'global'].includes(options.scope) ? options.scope : '';
  const scope = requestedScope || (projectId ? 'project' : authorId ? 'author' : 'project');

  const groups = new Map();
  const skipped = [];
  let skippedRules = 0;
  for (const event of events) {
    const rule = candidateFromFeedback(event);
    if (!rule || rule.trim().length < thresholds.minRuleLength) { skippedRules += 1; continue; }
    const stance = feedbackStance(event);
    if (stance === 'neutral') { skippedRules += 1; continue; }
    const key = normalizePreferenceRule(rule);
    if (!groups.has(key)) groups.set(key, { rule: rule.trim(), support: [], against: [], events: [] });
    const group = groups.get(key);
    group.events.push({ id: event.id, signal: event.signal, stance });
    if (stance === 'support') group.support.push(event); else group.against.push(event);
  }
  if (skippedRules) skipped.push({ rule: '', reason: 'no_candidate_rule_or_neutral_feedback', events: skippedRules });

  const proposals = [];
  for (const [key, group] of groups) {
    const supportCount = group.support.length;
    const againstCount = group.against.length;
    const targets = new Set(group.support.map((event) => event.documentId || event.revisionId || event.runId || event.id));
    const distinctTargets = targets.size;
    const total = supportCount + againstCount;
    const confidence = total ? Math.round((supportCount / total) * 1000) / 1000 : 0;
    const againstRatio = supportCount ? againstCount / supportCount : 1;
    const reasons = [];
    if (supportCount < thresholds.minSupport) reasons.push('below_min_support');
    if (distinctTargets < thresholds.minDistinctTargets) reasons.push('too_few_distinct_targets');
    if (confidence < thresholds.minConfidence) reasons.push('confidence_below_threshold');
    if (againstRatio > thresholds.maxAgainstRatio) reasons.push('against_ratio_too_high');
    if (reasons.length) {
      skipped.push({ rule: group.rule, supportCount, againstCount, distinctTargets, confidence, reasons });
      continue;
    }
    if (scope === 'project' && !projectId) { skipped.push({ rule: group.rule, supportCount, againstCount, distinctTargets, confidence, reasons: ['missing_project_scope'] }); continue; }
    if (scope === 'author' && !authorId) { skipped.push({ rule: group.rule, supportCount, againstCount, distinctTargets, confidence, reasons: ['missing_author_scope'] }); continue; }
    if (scope === 'brand' && !brandId) { skipped.push({ rule: group.rule, supportCount, againstCount, distinctTargets, confidence, reasons: ['missing_brand_scope'] }); continue; }
    const id = `pref-${hashString(stableStringify({ rule: key, scope, projectId: scope === 'project' ? projectId : '', authorId: scope === 'author' ? authorId : '', brandId: scope === 'brand' ? brandId : '' })).slice(0, 12)}`;
    const proposal = normalizeWritingPreference({
      id,
      rule: group.rule,
      kind: preferenceKindForRule(group.rule),
      scope,
      projectId: scope === 'project' || scope === 'global' ? projectId : (options.projectId || ''),
      authorId: authorId || '',
      brandId: brandId || '',
      status: 'proposed',
      confidence,
      supportCount,
      againstCount,
      distinctTargets,
      feedbackIds: [...group.support, ...group.against].map((event) => event.id),
      source: 'feedback',
      createdAt: now,
      updatedAt: now,
      history: [{ status: 'proposed', at: now, actor: 'system', reason: `feedback threshold proposal (${supportCount} support / ${againstCount} against across ${distinctTargets} target(s))` }],
    }, { now });
    proposals.push(proposal);
  }
  proposals.sort((a, b) => (b.confidence - a.confidence) || (b.supportCount - a.supportCount) || a.rule.localeCompare(b.rule));
  return { proposals, skipped, thresholds, scope };
}

/** Alias that returns just the proposal array. */
export function feedbackToPreferenceProposals(feedbackEvents, options = {}) {
  return feedbackToPreferenceProposal(feedbackEvents, options).proposals;
}

const PREFERENCE_ACTION_TO_STATUS = Object.freeze({
  approve: 'approved',
  reject: 'rejected',
  rollback: 'rolled_back',
  retire: 'retired',
  reopen: 'proposed',
});
const PREFERENCE_ALLOWED = Object.freeze({
  approve: ['proposed'],
  reject: ['proposed'],
  rollback: ['approved'],
  retire: ['approved'],
  reopen: ['rejected', 'rolled_back', 'retired'],
});

/**
 * Apply a human decision to a writing preference without mutating it.
 * Actions: approve (proposed→approved), reject (proposed→rejected),
 * rollback (approved→rolled_back; deactivates a learned rule with audit history),
 * retire (approved→retired), reopen (rejected/rolled_back/retired→proposed).
 * Changing the rule itself is never done here: reject/rollback and create a new proposal.
 *
 * @param {object} preference
 * @param {'approve'|'reject'|'rollback'|'retire'|'reopen'|{action:string, reason?:string, actor?:string, now?:number}} decision
 * @param {{actor?: string, reason?: string, now?: number}} [options]
 * @returns {object} new WritingPreference with status + history updated
 */
export function applyPreferenceDecision(preference, decision, options = {}) {
  const spec = typeof decision === 'string' ? { action: decision } : (isPlainObject(decision) ? decision : {});
  const action = spec.action;
  const now = Number.isFinite(spec.now) ? spec.now : (Number.isFinite(options.now) ? options.now : Date.now());
  const actor = String(spec.actor || options.actor || 'local-user').slice(0, 120);
  const reason = String(spec.reason || options.reason || '').slice(0, 500);
  if (!Object.prototype.hasOwnProperty.call(PREFERENCE_ACTION_TO_STATUS, action)) {
    throw new PreferenceTransitionError('unknown_action', `Unknown preference decision action "${String(action)}"`, { action });
  }
  if (!isPlainObject(preference)) throw new PreferenceTransitionError('invalid_preference', 'applyPreferenceDecision requires a WritingPreference object');
  const from = preference.status;
  const allowedFrom = PREFERENCE_ALLOWED[action];
  if (!allowedFrom.includes(from)) {
    throw new PreferenceTransitionError('invalid_preference_transition', `Cannot ${action} a "${from}" preference (allowed from: ${allowedFrom.join(', ')}).`, { action, from });
  }
  const to = PREFERENCE_ACTION_TO_STATUS[action];
  const next = cloneDeep(preference);
  next.previousStatus = from;
  next.status = to;
  next.updatedAt = now;
  next.decidedAt = now;
  next.decisionReason = reason;
  if (action === 'approve') { next.approvedAt = now; next.approvedBy = actor; }
  if (action === 'reject') { next.approvedAt = null; next.approvedBy = ''; }
  if (action === 'rollback' || action === 'retire') { next.approvedBy = next.approvedBy || ''; }
  if (action === 'reopen') { next.approvedAt = null; next.approvedBy = ''; next.decidedAt = null; next.decisionReason = ''; }
  if (!Array.isArray(next.history)) next.history = [];
  next.history.push({ status: to, at: now, actor, reason: reason || `${action} by ${actor}` });
  if (Array.isArray(next.feedbackIds)) next.feedbackIds = next.feedbackIds.slice();
  return next;
}

export function approvePreference(preference, options = {}) {
  return applyPreferenceDecision(preference, { action: 'approve', ...options });
}
export function rejectPreference(preference, options = {}) {
  return applyPreferenceDecision(preference, { action: 'reject', ...options });
}
/** Roll back an approved learned preference (status → rolled_back; excluded from context). */
export function rollbackPreference(preference, options = {}) {
  return applyPreferenceDecision(preference, { action: 'rollback', ...options });
}
/** True only for approved preferences (the only ones the Context Builder may use). */
export function isPreferenceActive(preference) {
  return isPlainObject(preference) && preference.status === 'approved';
}

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Derive export renditions from a content payload (social/website/blog):
 * `{type, format, title, markdown, html, plain, json}`. `html` is a fully escaped
 * fragment (`escapeHtml` + `safeHref`); `json` is the canonical content JSON. No raw
 * content HTML is ever emitted, and Markdown/title text cannot inject tags.
 */
export function deriveExports(content) {
  return deriveContentExports(content);
}

/** Build a ContentRevision from a validated payload (convenience; immutable result). */
export function buildRevisionFromValidation({ documentId, title, validation, createdBy, runId, provider, model, promptVersion, registryVersion, contextManifestId, sourceRefs, warnings, provenance, now, parentRevisionId, revisionNumber }) {
  if (!validation || validation.valid !== true) {
    throw new Error('buildRevisionFromValidation requires a valid validation result');
  }
  return normalizeContentRevision({
    documentId,
    title: title ?? (validation.content && validation.content.title) ?? '',
    content: validation.content,
    parentRevisionId: parentRevisionId ?? null,
    revisionNumber: revisionNumber ?? 1,
    createdBy, runId, provider, model, promptVersion, registryVersion, contextManifestId,
    sourceRefs, warnings: warnings || (validation.warnings || []).map((item) => item.code),
    provenance, now: now === undefined ? undefined : now,
  });
}

/**
 * Append an immutable revision to a document (returns new `{document, revision}`; the
 * input document is not mutated). Assigns the next revision number when omitted.
 */
export function appendRevision(document, revisionInput, options = {}) {
  if (!isPlainObject(document)) throw new TypeError('appendRevision(document, revisionInput) requires a document');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const doc = cloneDeep(document);
  const existing = Array.isArray(doc.revisionIds) ? doc.revisionIds : [];
  if (!doc.id) throw new Error('appendRevision: document.id is required');
  const revisionNumber = Number.isFinite(revisionInput.revisionNumber) ? revisionInput.revisionNumber : existing.length + 1;
  const revision = normalizeContentRevision({
    ...revisionInput,
    documentId: doc.id,
    parentRevisionId: revisionInput.parentRevisionId !== undefined ? revisionInput.parentRevisionId : (doc.activeRevisionId || null),
    revisionNumber,
    createdAt: revisionInput.createdAt === undefined ? now : revisionInput.createdAt,
    provenance: { ...(isPlainObject(revisionInput.provenance) ? revisionInput.provenance : {}), baseRevisionId: doc.activeRevisionId || null },
  });
  if (existing.includes(revision.id)) throw new Error(`appendRevision: revision id "${revision.id}" already exists on document "${doc.id}"`);
  if (existing.some((id) => id === revision.id)) throw new Error('appendRevision: duplicate revision id');
  doc.revisionIds = [...existing, revision.id];
  if (options.activate !== false) doc.activeRevisionId = revision.id;
  doc.updatedAt = now;
  return { document: doc, revision };
}

export default {
  validateSocialPayload,
  validateWebsitePayload,
  validateBlogPayload,
  validateContentPayload,
  validateClaims,
  mapClaimEvidence,
  feedbackToPreferenceProposal,
  applyPreferenceDecision,
  deriveExports,
};
