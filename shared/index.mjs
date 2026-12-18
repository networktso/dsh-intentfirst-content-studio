/**
 * IntentFirst Content Studio — shared reference layer barrel (schema 3.0.0, registry 1.0.0).
 *
 * Pure ESM, no dependencies, no Node-only imports. Import from the Host, the client
 * bundle or tests:
 *
 *   import { buildContextPackage, renderContextForPrompt, validateSocialPayload,
 *            migrateV2ToV3, validateMigration } from './shared/index.mjs';
 *
 * Namespace objects (`schema`, `registry`, `context`, `editorial`, `migrations`) are also
 * exported for callers that prefer qualified access.
 *
 * @module shared
 */

export * as schema from './schema.mjs';
export * as registry from './registry.mjs';
export * as context from './context-builder.mjs';
export * as editorial from './editorial.mjs';
export * as migrations from './migrations.mjs';

export * from './schema.mjs';
export * from './registry.mjs';
export * from './context-builder.mjs';
export * from './editorial.mjs';
export * from './migrations.mjs';
