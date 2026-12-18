/**
 * IntentFirst Content Studio — agent registry (v1).
 *
 * Declares the 8 registered agents (6 platform agents + website + blog) and two
 * unregistered placeholders (email, newsletter). The registry is the single source of
 * truth for: which platforms/agents may be resolved, which formats each supports,
 * what context schema a run requires, prompt/policy/registry versions and which
 * research tools an agent may use when the research mode allows it.
 *
 * `AGENT_REGISTRY` / `AGENTS` include placeholders; filter by `registered === true`
 * (or use `listAgents()` / `AGENT_IDS`) before offering them in a UI or resolving them.
 *
 * @module shared/registry
 */

import {
  PLATFORMS,
  PLATFORM_IDS,
  PLATFORM_POLICY_VERSION,
  PLATFORM_POLICY_SOURCE_NOTE,
  SCHEMA_VERSION,
  PROJECT_TYPES,
} from './schema.mjs';

export const REGISTRY_VERSION = '1.0.0';
export const CONTENT_POLICY_VERSION = 'editorial-baseline-1';

/** Required shape of the context package fields an agent consumes. */
export const REQUIRED_CONTEXT_FIELDS = Object.freeze([
  'project', 'brandProfile', 'task', 'platformAndFormatRules', 'restrictions', 'missingFields', 'conflicts', 'manifest',
]);
export const OPTIONAL_CONTEXT_FIELDS = Object.freeze([
  'userProfile', 'authorProfile', 'audienceProfile', 'relevantKnowledge', 'approvedExamples',
  'approvedPreferences', 'evidence',
]);
export const RESEARCH_TOOLS = Object.freeze(['web.search', 'web.fetch']);

function contextSchema() {
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    required: REQUIRED_CONTEXT_FIELDS,
    optional: OPTIONAL_CONTEXT_FIELDS,
  });
}

function socialAgent(id, role, description) {
  const platform = PLATFORMS[id];
  if (!platform) throw new Error(`registry: unknown platform ${id}`);
  return Object.freeze({
    id,
    version: '1.0.0',
    registered: true,
    category: 'platform',
    name: `${platform.label} Agent`,
    role,
    description,
    capabilities: Object.freeze(platform.supportsThreads
      ? ['social_post', 'social_thread', 'rewrite', 'plan']
      : ['social_post', 'rewrite', 'plan']),
    formats: Object.freeze(platform.allowedFormats.slice()),
    defaultFormat: 'post',
    requiredContextSchema: contextSchema(),
    promptVersion: '1.0.0',
    researchTools: RESEARCH_TOOLS,
    researchModes: Object.freeze(['strict_brand', 'approved_sources', 'research_assisted']),
    policyVersion: PLATFORM_POLICY_VERSION,
    policySourceNote: PLATFORM_POLICY_SOURCE_NOTE,
    allowedPlatforms: Object.freeze([id]),
    allowedProjectTypes: Object.freeze(['social']),
    allowedContentTypes: Object.freeze(['social']),
    supportsThreads: platform.supportsThreads,
    charLimit: platform.limit,
    hashtagCap: platform.hashtagCap,
    verifiedAt: null,
    isCurrentPlatformPolicy: false,
    registryVersion: REGISTRY_VERSION,
  });
}

function writerAgent(id, name, role, description, formats, capabilities) {
  return Object.freeze({
    id,
    version: '1.0.0',
    registered: true,
    category: 'writer',
    name,
    role,
    description,
    capabilities: Object.freeze(capabilities),
    formats: Object.freeze(formats),
    defaultFormat: formats[0],
    requiredContextSchema: contextSchema(),
    promptVersion: '1.0.0',
    researchTools: RESEARCH_TOOLS,
    researchModes: Object.freeze(['strict_brand', 'approved_sources', 'research_assisted']),
    policyVersion: CONTENT_POLICY_VERSION,
    policySourceNote: 'Editorial baseline: no invented facts, statistics, testimonials, prices, dates, links or credentials; structure/SEO checks live in shared/editorial.mjs.',
    allowedPlatforms: Object.freeze([]),
    allowedProjectTypes: Object.freeze([id]),
    allowedContentTypes: Object.freeze([id]),
    supportsThreads: false,
    charLimit: null,
    hashtagCap: null,
    verifiedAt: null,
    isCurrentPlatformPolicy: false,
    registryVersion: REGISTRY_VERSION,
  });
}

function placeholderAgent(id, name, note) {
  return Object.freeze({
    id,
    version: '0.0.0',
    registered: false,
    category: 'placeholder',
    name,
    role: 'Planned agent — not registered',
    description: note,
    capabilities: Object.freeze([]),
    formats: Object.freeze([]),
    defaultFormat: null,
    requiredContextSchema: Object.freeze({ schemaVersion: SCHEMA_VERSION, required: Object.freeze([]), optional: Object.freeze([]) }),
    promptVersion: '',
    researchTools: Object.freeze([]),
    researchModes: Object.freeze([]),
    policyVersion: '',
    policySourceNote: '',
    allowedPlatforms: Object.freeze([]),
    allowedProjectTypes: Object.freeze([]),
    allowedContentTypes: Object.freeze([]),
    supportsThreads: false,
    charLimit: null,
    hashtagCap: null,
    verifiedAt: null,
    isCurrentPlatformPolicy: false,
    registryVersion: REGISTRY_VERSION,
    placeholderNote: note,
  });
}

const REGISTERED = {
  linkedin: socialAgent('linkedin', 'LinkedIn content strategist and editor', 'Insight-led professional posts grounded in project memory and brand facts.'),
  x: socialAgent('x', 'X copywriter and thread strategist', 'Sharp short posts and threads; each part must fit the per-part limit.'),
  instagram: socialAgent('instagram', 'Instagram caption and visual-copy strategist', 'First-line hooks, carousel copy and save-worthy captions.'),
  facebook: socialAgent('facebook', 'Facebook community copywriter', 'Plain-spoken community posts that invite a reply.'),
  tiktok: socialAgent('tiktok', 'TikTok short-form scriptwriter', 'Spoken-first scripts and captions for short-form video.'),
  threads: socialAgent('threads', 'Threads conversational copywriter', 'Conversational posts within the Threads limit.'),
  website: writerAgent(
    'website', 'Website Content Agent', 'Website content strategist and conversion copywriter',
    'Structured website pages: title, slug, meta, ordered sections, FAQs and internal links.',
    ['page'], ['website_page', 'rewrite', 'plan'],
  ),
  blog: writerAgent(
    'blog', 'Blog Writer Agent', 'Long-form blog writer and editorial planner',
    'Structured articles: title, slug, SEO fields, heading hierarchy, blocks and cited references.',
    ['article'], ['blog_article', 'rewrite', 'plan'],
  ),
};

const PLACEHOLDERS = {
  email: placeholderAgent('email', 'Email Agent', 'Planned email writer. Not registered in v1; do not resolve or offer for generation.'),
  newsletter: placeholderAgent('newsletter', 'Newsletter Agent', 'Planned newsletter writer. Not registered in v1; do not resolve or offer for generation.'),
};

/** All entries including unregistered placeholders. Frozen. */
export const AGENT_REGISTRY = Object.freeze({ ...REGISTERED, ...PLACEHOLDERS });
export const AGENTS = AGENT_REGISTRY;

/** IDs of registered agents, in display order. */
export const AGENT_IDS = Object.freeze(Object.keys(REGISTERED));
export const PLACEHOLDER_AGENT_IDS = Object.freeze(Object.keys(PLACEHOLDERS));
export const PLATFORM_AGENT_IDS = Object.freeze(PLATFORM_IDS.slice());
export const WRITER_AGENT_IDS = Object.freeze(['website', 'blog']);

/** Platform id → agent id (currently the same key) and project type → agent ids. */
export const AGENT_BY_PLATFORM = Object.freeze(Object.fromEntries(PLATFORM_IDS.map((id) => [id, id])));
export const AGENTS_BY_PROJECT_TYPE = Object.freeze({
  social: PLATFORM_AGENT_IDS,
  website: Object.freeze(['website']),
  blog: Object.freeze(['blog']),
});

export class AgentRegistryError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AgentRegistryError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Look up any entry including placeholders; returns null when unknown.
 * @param {unknown} agentId
 * @returns {typeof AGENT_REGISTRY[keyof typeof AGENT_REGISTRY] | null}
 */
export function getAgent(agentId) {
  return typeof agentId === 'string' && Object.prototype.hasOwnProperty.call(AGENT_REGISTRY, agentId) ? AGENT_REGISTRY[agentId] : null;
}

/**
 * List agents. By default returns registered agents only; pass `includeUnregistered:true`
 * to also see placeholders.
 * @param {{ includeUnregistered?: boolean, category?: string, projectType?: string }} [options]
 */
export function listAgents(options = {}) {
  const { includeUnregistered = false, category, projectType } = options;
  return Object.values(AGENT_REGISTRY).filter((entry) => {
    if (!includeUnregistered && entry.registered !== true) return false;
    if (category && entry.category !== category) return false;
    if (projectType && !entry.allowedProjectTypes.includes(projectType)) return false;
    return true;
  });
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const ID_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Validate an agent registry entry (object or id). Never throws.
 * A registered entry must declare: id, version, registered:true, category, name, role,
 * description, capabilities, formats, requiredContextSchema, promptVersion,
 * researchTools, policyVersion, allowedPlatforms, allowedProjectTypes, registryVersion.
 * Unregistered placeholders return `valid:false` with code `agent_not_registered`
 * (they are not usable agents, by design).
 *
 * @param {object|string} entryOrId
 */
export function validateAgentRegistration(entryOrId) {
  const errors = [];
  const warnings = [];
  const entry = typeof entryOrId === 'string' ? getAgent(entryOrId) : entryOrId;
  if (!entry || typeof entry !== 'object') {
    return {
      valid: false, registered: false,
      errors: [{ code: 'unknown_agent', message: `Unknown agent: ${String(entryOrId)}` }],
      warnings,
    };
  }
  if (entry.registered !== true) {
    return {
      valid: false, registered: false,
      errors: [{ code: 'agent_not_registered', message: `Agent "${entry.id}" is a placeholder and is not registered for use` }],
      warnings: [{ code: 'placeholder', message: 'Planned agent; not available in this registry version' }],
    };
  }
  const fail = (code, message) => errors.push({ code, message });
  if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) fail('invalid_id', 'Agent id must be lowercase letters, digits and hyphens');
  if (typeof entry.version !== 'string' || !SEMVER_RE.test(entry.version)) fail('invalid_version', 'Agent version must be semver (x.y.z)');
  if (entry.category !== 'platform' && entry.category !== 'writer') fail('invalid_category', 'Agent category must be "platform" or "writer"');
  if (typeof entry.name !== 'string' || !entry.name.trim()) fail('missing_name', 'Agent name is required');
  if (typeof entry.role !== 'string' || !entry.role.trim()) fail('missing_role', 'Agent role is required');
  if (typeof entry.description !== 'string' || !entry.description.trim()) fail('missing_description', 'Agent description is required');
  if (!Array.isArray(entry.capabilities) || !entry.capabilities.length) fail('missing_capabilities', 'Agent must declare at least one capability');
  if (!Array.isArray(entry.formats) || !entry.formats.length) fail('missing_formats', 'Agent must declare at least one format');
  if (entry.defaultFormat && Array.isArray(entry.formats) && !entry.formats.includes(entry.defaultFormat)) fail('invalid_default_format', 'defaultFormat must be in formats');
  if (!entry.requiredContextSchema || typeof entry.requiredContextSchema !== 'object') {
    fail('missing_context_schema', 'Agent must declare requiredContextSchema');
  } else {
    if (entry.requiredContextSchema.schemaVersion !== SCHEMA_VERSION) fail('context_schema_version_mismatch', `requiredContextSchema.schemaVersion must be ${SCHEMA_VERSION}`);
    if (!Array.isArray(entry.requiredContextSchema.required) || !entry.requiredContextSchema.required.length) fail('missing_required_context', 'requiredContextSchema.required must be a non-empty array');
    if (entry.requiredContextSchema.required && !entry.requiredContextSchema.required.includes('manifest')) fail('context_schema_missing_manifest', 'requiredContextSchema.required must include manifest');
  }
  if (typeof entry.promptVersion !== 'string' || !entry.promptVersion.trim()) fail('missing_prompt_version', 'promptVersion is required');
  if (!Array.isArray(entry.researchTools)) fail('invalid_research_tools', 'researchTools must be an array');
  else if (entry.researchTools.some((tool) => !RESEARCH_TOOLS.includes(tool))) fail('unknown_research_tool', `researchTools may only contain ${RESEARCH_TOOLS.join(', ')}`);
  if (typeof entry.policyVersion !== 'string' || !entry.policyVersion.trim()) fail('missing_policy_version', 'policyVersion is required');
  if (entry.registryVersion !== REGISTRY_VERSION) fail('registry_version_mismatch', `registryVersion must be ${REGISTRY_VERSION}`);
  if (!Array.isArray(entry.allowedPlatforms)) fail('missing_allowed_platforms', 'allowedPlatforms must be an array');
  if (!Array.isArray(entry.allowedProjectTypes) || !entry.allowedProjectTypes.length) fail('missing_allowed_project_types', 'allowedProjectTypes must be a non-empty array');
  else if (entry.allowedProjectTypes.some((type) => !PROJECT_TYPES.includes(type))) fail('invalid_project_type', 'allowedProjectTypes contains an unknown project type');
  if (Array.isArray(entry.allowedPlatforms)) {
    for (const platformId of entry.allowedPlatforms) {
      if (!PLATFORM_IDS.includes(platformId)) fail('unknown_allowed_platform', `allowedPlatforms contains unknown platform "${platformId}"`);
    }
    if (entry.category === 'platform') {
      if (!entry.allowedPlatforms.length) fail('missing_allowed_platforms', 'A platform agent must allow at least one platform');
      if (entry.allowedPlatforms.length !== 1) fail('platform_agent_multiple_platforms', 'A platform agent must allow exactly one platform');
      const platform = PLATFORMS[entry.allowedPlatforms[0]];
      if (platform) {
        if (entry.id !== platform.id) fail('platform_agent_id_mismatch', `Platform agent id must match its platform (${platform.id})`);
        if (!Array.isArray(entry.formats) || entry.formats.some((format) => !platform.allowedFormats.includes(format))) {
          fail('format_not_supported_by_platform', `Agent formats must be supported by ${platform.label} (${platform.allowedFormats.join(', ')})`);
        }
        if (Boolean(entry.supportsThreads) !== Boolean(platform.supportsThreads)) fail('thread_support_mismatch', 'supportsThreads must match the platform baseline');
        if (entry.charLimit !== platform.limit) fail('char_limit_mismatch', 'charLimit must match the platform baseline');
        if (entry.hashtagCap !== platform.hashtagCap) fail('hashtag_cap_mismatch', 'hashtagCap must match the platform baseline');
      }
    }
    if (entry.category === 'writer' && entry.allowedPlatforms.length) fail('writer_has_platforms', 'A website/blog writer agent must not declare social platforms');
  }
  if (Array.isArray(entry.allowedProjectTypes) && entry.allowedProjectTypes.length !== 1) fail('agent_project_type_ambiguous', 'An agent must serve exactly one project type');
  if (entry.verifiedAt !== null && entry.verifiedAt !== undefined && entry.isCurrentPlatformPolicy === true && !entry.verifiedAt) {
    fail('unverified_policy_claim', 'A policy cannot claim to be current without a verification date');
  }
  return { valid: errors.length === 0, registered: true, errors, warnings };
}

/** Validate the whole built-in registry. Placeholders are expected to be unregistered. */
export function validateRegistry() {
  const errors = [];
  const warnings = [];
  const results = {};
  for (const id of AGENT_IDS) {
    const result = validateAgentRegistration(AGENT_REGISTRY[id]);
    results[id] = result;
    for (const issue of result.errors) errors.push({ ...issue, agentId: id });
  }
  for (const id of PLACEHOLDER_AGENT_IDS) {
    const entry = AGENT_REGISTRY[id];
    if (entry.registered !== false) errors.push({ code: 'placeholder_marked_registered', message: `Placeholder ${id} must have registered:false`, agentId: id });
    const result = validateAgentRegistration(entry);
    results[id] = result;
    if (result.valid) errors.push({ code: 'placeholder_valid', message: `Placeholder ${id} unexpectedly validates as registered`, agentId: id });
  }
  return {
    valid: errors.length === 0,
    registryVersion: REGISTRY_VERSION,
    registeredCount: AGENT_IDS.length,
    placeholderCount: PLACEHOLDER_AGENT_IDS.length,
    errors,
    warnings,
    results,
  };
}

/**
 * Resolve an agent for a run. Throws AgentRegistryError('unknown_agent') or
 * AgentRegistryError('agent_not_registered') for unknown/placeholder ids.
 * @param {unknown} agentId
 * @returns {Readonly<object>} the frozen registry entry
 */
export function resolveAgent(agentId) {
  const entry = getAgent(agentId);
  if (!entry) {
    throw new AgentRegistryError('unknown_agent', `Unknown agent: ${String(agentId)}`, { agentId: String(agentId) });
  }
  if (entry.registered !== true) {
    throw new AgentRegistryError('agent_not_registered', `Agent "${agentId}" is not registered (placeholder); choose one of: ${AGENT_IDS.join(', ')}`, { agentId });
  }
  const check = validateAgentRegistration(entry);
  if (!check.valid) {
    throw new AgentRegistryError('invalid_agent_registration', `Agent "${agentId}" has an invalid registration: ${check.errors.map((item) => item.code).join(', ')}`, { agentId, errors: check.errors });
  }
  return entry;
}

/** True when the agent is registered and declares the capability (or any capability). */
export function agentSupports(agentId, capability) {
  const entry = getAgent(agentId);
  if (!entry || entry.registered !== true) return false;
  if (!capability) return true;
  return entry.capabilities.includes(capability);
}

/** Platform baseline for an agent, or null for website/blog writers. */
export function platformForAgent(agentId) {
  const entry = getAgent(agentId);
  if (!entry || entry.registered !== true) return null;
  return entry.allowedPlatforms.length === 1 ? PLATFORMS[entry.allowedPlatforms[0]] || null : null;
}
