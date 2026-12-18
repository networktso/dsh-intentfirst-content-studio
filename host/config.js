/** Shared constants for the IntentFirst Content Studio Host run service (v1, M2 vertical slice). */

export const HOST_VERSION = '1.0.0'
export const SERVICE_NAME = 'social-writer-host'
export const PROMPT_VERSION = 'sw-r12-2026-12-18.1'
export const REGISTRY_VERSION = 'sw-m2-structured-v1'
export const PLAN_PROMPT_VERSION = 'sw-plan-2026-12-18.1'

/** Route paths registered below `/api` through `ctx.connection.fetch.register`. */
export const ROUTES = {
  health: '/api/social-writer.health',
  generate: '/api/social-writer.generate',
  research: '/api/social-writer.research',
  validate: '/api/social-writer.validate',
  plan: '/api/social-writer.plan',
  accountVerify: '/api/social-writer.account.verify',
  publish: '/api/social-writer.publish',
  publishJobs: '/api/social-writer.publish.jobs',
  state: '/api/social-writer.state',
}

export const LIMITS = {
  generateBodyBytes: 256 * 1024,
  researchBodyBytes: 256 * 1024,
  validateBodyBytes: 256 * 1024,
  planBodyBytes: 256 * 1024,
  verifyBodyBytes: 32 * 1024,
  publishBodyBytes: 64 * 1024,
  stateBodyBytes: 8 * 1024 * 1024,
  stateSerializedBytes: 8 * 1024 * 1024,
  generateTimeoutMs: 90_000,
  researchTimeoutMs: 90_000,
  planTimeoutMs: 90_000,
  researchSearchTimeoutMs: 20_000,
  researchFetchTimeoutMs: 12_000,
  minRepairBudgetMs: 5_000,
  maxVariants: 5,
  maxFindings: 8,
  maxMemoryProposals: 6,
  // Round 3: the Client sends the full project context (no silent pre-clamps). These are
  // generous request-context caps; the 256 KB body cap remains the outer protection and any
  // exceeded cap is an explicit 400 naming the field (never a silent slice). Canonical-source
  // requests do not validate client context fields at all (the stored canonical records win).
  maxContextSources: 50,
  maxMemory: 300,
  maxExamples: 50,
  maxPreferences: 50,
  maxSocialLinks: 60,
  maxVoiceSample: 12000,
  runsLogMaxBytes: 1024 * 1024,
  manifestsLogMaxBytes: 1024 * 1024,
  maxClaims: 50,
  // Round 5: calendar planning window/item bounds.
  planDefaultDays: 7,
  planMinDays: 1,
  planMaxDays: 30,
  planMinItems: 3,
  planItemsPerDay: 3,
  planMaxItems: 60,
  // Round 6: safe outbound webhooks + publish job storage.
  webhookTimeoutMs: 15_000,
  webhookMaxResponseBytes: 16 * 1024,
  receiptExcerptMax: 300,
  publishJobsMax: 200,
  publishJobsGetMax: 20,
  verificationRecordsMax: 200,
}

export const PROJECT_TYPES = ['social', 'website', 'blog']
export const SOCIAL_AGENTS = ['linkedin', 'x', 'instagram', 'facebook', 'tiktok', 'threads']
/** Round 7: advanced writing brief enums (empty means not specified). */
export const FUNNEL_STAGES = ['awareness', 'consideration', 'decision', 'retention', 'advocacy']
export const WRITING_FRAMEWORKS = ['pas', 'aida', 'story', 'listicle', 'how_to', 'comparison', 'other']
/** Human labels used only in webhook payloads and verification/job metadata. */
export const PLATFORM_LABELS = {
  linkedin: 'LinkedIn', x: 'X', instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', threads: 'Threads',
}
export const AGENT_IDS = [...SOCIAL_AGENTS, 'website', 'blog']
export const PLATFORMS = SOCIAL_AGENTS

/** Character limits applied to a social draft for one platform. */
export const PLATFORM_LIMITS = {
  linkedin: 3000,
  x: 280,
  instagram: 2200,
  facebook: 5000,
  tiktok: 2200,
  threads: 500,
}

export const GOALS = ['announce', 'educate', 'engage', 'promote', 'story']
export const TONES = ['expert', 'friendly', 'bold', 'playful', 'minimal']
export const LENGTHS = ['short', 'medium', 'long']
export const POVS = ['we', 'i', 'neutral']
export const SENTENCE_LENGTHS = ['short', 'balanced', 'long']
export const RESEARCH_MODES = ['strict_brand', 'approved_sources', 'research_assisted']
export const PAGE_TYPES = [
  'homepage', 'service', 'product', 'landing', 'about', 'faq', 'case_study', 'comparison', 'location', 'other',
]
export const SECTION_TYPES = [
  'hero', 'benefits', 'pain_points', 'services', 'process', 'use_cases', 'evidence', 'faq', 'cta', 'other',
]
export const BLOCK_TYPES = ['heading', 'paragraph', 'list', 'quote', 'code']

/** Suggested x-thread cap; keeps one run from producing an unbounded thread. */
export const MAX_THREAD_PARTS = 25

/** Keys that must never be persisted in the Host state backup. */
export const SECRET_KEY_PATTERN = /^(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|credentials?|authorization|bearer|token|cookie)$/i
