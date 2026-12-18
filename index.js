/**
 * Host half of the social writer bundle; all UI lives in the Client module.
 * Routes registered through DSH Connection's authenticated `/api` channel:
 *   GET  /api/social-writer.health
 *   POST /api/social-writer.generate
 *   POST /api/social-writer.research
 *   POST /api/social-writer.validate
 *   POST /api/social-writer.plan
 *   POST /api/social-writer.account.verify
 *   POST /api/social-writer.publish
 *   GET  /api/social-writer.publish.jobs
 *   GET/POST /api/social-writer.state
 */
import { applyHost } from './host/index.js'

/** Stable Cordis plugin name for the Host half. */
export const name = 'social-writer-host'

/** Only Connection is required; llm, web, and agentDefaultModel are read optionally. */
export const inject = ['connection']

/**
 * Activate the Host routes. Every resource is registered on this plugin fiber
 * through `ctx.connection.fetch.register`, so plugin unload / recomposition disposes them.
 * @param {object} ctx Cordis Host context
 */
export function apply(ctx) {
  return applyHost(ctx)
}
