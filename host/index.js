/** IntentFirst Content Studio Host entry: health, generate, research, validate, plan, verification, publishing and state routes. */

import {
  HOST_VERSION, LIMITS, ROUTES, SERVICE_NAME,
} from './config.js'
import { HostError } from './errors.js'
import { publicCanonicalStatus } from './canonical.js'
import { createGenerateHandler } from './generate.js'
import { errorResponse, jsonResponse, readJsonBody } from './http.js'
import { getLlmRoute } from './llm.js'
import { logInfo, logWarn } from './log.js'
import { redactWebhookUrls } from './outbound.js'
import { createPlanHandler } from './plan.js'
import { createAccountVerifyHandler } from './account-verify.js'
import { createPublishHandler, createPublishJobsHandler } from './publish.js'
import { createResearchHandler } from './research.js'
import { HostStore, resolveStorageDir } from './store.js'
import { sanitizeErrorMessage } from './util.js'
import { validateStateWrite } from './validate.js'
import { createValidateHandler } from './validate-route.js'

/** Resolve a readiness promise with a bounded wait; failures and timeouts count as not ready. */
async function readiness(check, timeoutMs = 2000) {
  let timer
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    const value = await Promise.race([Promise.resolve().then(check), timeout])
    return value === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * GET /api/social-writer.health — cheap capability check; never calls the model or web providers.
 * Always 200 when the route is alive so the Studio can show an honest unavailable state.
 */
export async function handleHealth(ctx, store) {
  const route = getLlmRoute(ctx)
  let web = null
  try {
    web = typeof ctx.get === 'function' ? (ctx.get('web') ?? null) : null
  } catch {
    web = null
  }
  // Match what research actually calls: no initiating model route is named for the search,
  // so the web service prefers its direct search provider (see dsh-web provider selection).
  const search = web !== null && typeof web.searchReady === 'function'
    ? await readiness(() => web.searchReady())
    : false
  const fetch = web !== null && typeof web.fetchReady === 'function'
    ? await readiness(() => web.fetchReady())
    : false
  const storage = await store.health()
  return jsonResponse({
    ok: true,
    version: HOST_VERSION,
    service: SERVICE_NAME,
    capabilities: {
      llm: { available: route.available, provider: route.provider, model: route.model },
      web: { available: search || fetch, search, fetch },
      storage: { available: storage.available, revision: storage.revision },
      // Additive round-2 marker: deterministic content + claims validation is registered.
      validation: true,
      // Additive round-5 marker: canonical/request-grounded calendar planning route is registered.
      planning: true,
      // Additive round-6 marker: Host-side safe webhook account verification + publish jobs.
      publishing: true,
    },
  })
}

/**
 * GET/POST /api/social-writer.state — durable Host backup with optimistic revisions.
 * @param {Request} request
 * @param {HostStore} store
 */
export async function handleState(request, store) {
  if (request.method === 'GET') {
    const current = await store.getStateWithCanonical()
    return jsonResponse({
      ok: true,
      // Round 6: webhook URLs are Host-side secrets; never return or log them, even to the owner.
      state: redactWebhookUrls(current.state),
      revision: current.revision,
      updatedAt: current.updatedAt,
      // Additive Round 3: canonical mirror status only — never the v3 store wholesale.
      canonical: publicCanonicalStatus(current.canonical),
    })
  }
  if (request.method === 'POST') {
    const body = await readJsonBody(request, LIMITS.stateBodyBytes)
    const write = validateStateWrite(body)
    const result = await store.writeState(write)
    return jsonResponse({
      ok: true,
      revision: result.revision,
      updatedAt: result.updatedAt,
      canonical: publicCanonicalStatus(result.canonical),
    })
  }
  throw new HostError(405, 'method_not_allowed', 'Use GET or POST for this route.')
}

/** Wrap a handler so unexpected failures become the contract error JSON and stay out of the browser. */
function guarded(ctx, label, handler) {
  return async (request) => {
    try {
      return await handler(request)
    } catch (error) {
      if (!(error instanceof HostError)) {
        logWarn(ctx, `${label} failed: ${sanitizeErrorMessage(error?.message ?? '', 220)}`)
      }
      return errorResponse(error)
    }
  }
}

/**
 * Build the Host handlers and route descriptions without registering them.
 * Exposed for tests, which can reuse the exact production handlers with a fake ctx.
 * @param {{ctx: object, store?: HostStore, outbound?: {fetchImpl?: Function, dnsLookup?: Function, now?: Function}}} deps
 *   `outbound` is an explicit test seam for account verification/publishing (fake DNS/fetch);
 *   production leaves it empty to use node:dns/promises and global fetch.
 */
export function createHost({ ctx, store = new HostStore(resolveStorageDir()), outbound = {} }) {
  const generate = createGenerateHandler({ ctx, store })
  const research = createResearchHandler({ ctx, store })
  const validate = createValidateHandler({ ctx, store })
  const plan = createPlanHandler({ ctx, store })
  const accountVerify = createAccountVerifyHandler({ ctx, store, outbound })
  const publish = createPublishHandler({ ctx, store, outbound })
  const publishJobs = createPublishJobsHandler({ store })
  return {
    store,
    routes: [
      {
        path: ROUTES.health,
        methods: ['GET'],
        fetch: guarded(ctx, 'health', () => handleHealth(ctx, store)),
      },
      {
        path: ROUTES.generate,
        methods: ['POST'],
        fetch: guarded(ctx, 'generate', request => generate(request)),
      },
      {
        path: ROUTES.research,
        methods: ['POST'],
        fetch: guarded(ctx, 'research', request => research(request)),
      },
      {
        path: ROUTES.validate,
        methods: ['POST'],
        fetch: guarded(ctx, 'validate', request => validate(request)),
      },
      {
        path: ROUTES.plan,
        methods: ['POST'],
        fetch: guarded(ctx, 'plan', request => plan(request)),
      },
      {
        path: ROUTES.accountVerify,
        methods: ['POST'],
        fetch: guarded(ctx, 'account.verify', request => accountVerify(request)),
      },
      {
        path: ROUTES.publish,
        methods: ['POST'],
        fetch: guarded(ctx, 'publish', request => publish(request)),
      },
      {
        path: ROUTES.publishJobs,
        methods: ['GET'],
        fetch: guarded(ctx, 'publish.jobs', request => publishJobs(request)),
      },
      {
        path: ROUTES.state,
        methods: ['GET', 'POST'],
        fetch: guarded(ctx, 'state', request => handleState(request, store)),
      },
    ],
  }
}

/**
 * Register the nine exact Fetch routes on DSH Connection's authenticated `/api` channel.
 * `connection.fetch.register` binds each route to this plugin fiber, so recomposition
 * disposes and re-registers them without duplicate-route errors.
 * @param {object} ctx Cordis Host context carrying `connection`
 */
export function applyHost(ctx) {
  const host = createHost({ ctx })
  for (const route of host.routes) {
    ctx.connection.fetch.register({
      path: route.path,
      methods: [...route.methods],
      requestBody: 'buffered',
      fetch: route.fetch,
    })
  }
  logInfo(ctx, `registered ${host.routes.length} routes: ${host.routes.map(route => route.path).join(', ')}`)
  return host
}
