/**
 * BackendAdapter — Factory pattern interface for ClawLibrary backends.
 *
 * Each adapter must implement the same shape so the vite middleware
 * and UI telemetry layer can be backend-agnostic.
 */

/**
 * @typedef {Object} BackendAdapter
 * @property {'openclaw'|'hermes'} id
 * @property {string} label           — Display name (e.g. "OpenClaw", "Hermes Agent")
 * @property {string} home            — Absolute path to backend home dir
 * @property {string} workspace       — Absolute path to workspace root
 * @property {string} cacheRoot       — Absolute path for ClawLibrary cache files
 *
 * @property {(pathValue: string) => string|null} resolvePath
 *   Resolve a virtual path (e.g. ".openclaw/logs") to an absolute filesystem path.
 *
 * @property {(opts?: {mock?: boolean, includeItems?: boolean, itemResourceIds?: string[]|null, includeExcerpt?: boolean}) => Promise<object>} createSnapshot
 *   Build a telemetry snapshot (resources, focus, events, activeAgents).
 *
 * @property {(snapshot: object, resourceId: string) => object|null} findResource
 *   Find a resource by ID within a snapshot.
 *
 * @property {() => Promise<Array<{runId: string, resourceId: string, detail?: string}>>} getAgentFocuses
 *   Return current agent focus states.
 *
 * @property {() => Promise<Array<{id: string, label: string, command: string, status: string}>>} getProcesses
 *   Return running background processes.
 *
 * @property {() => Promise<Array<{role: string, text: string, senderName: string, timestamp: string}>>} getChatMessages
 *   Return recent chat messages from the active session.
 */

import { clawlibraryConfig } from './clawlibrary-config.mjs';

/**
 * Create the appropriate backend adapter based on config.
 * @returns {Promise<BackendAdapter>}
 */
export async function createAdapter() {
  const backendId = clawlibraryConfig.backend || 'auto';

  if (backendId === 'hermes' || (backendId === 'auto' && isHermesHome(clawlibraryConfig))) {
    const { createHermesAdapter } = await import('./hermes-adapter.mjs');
    return createHermesAdapter(clawlibraryConfig);
  }

  // Default: OpenClaw
  const { createOpenClawAdapter } = await import('./openclaw-adapter.mjs');
  return createOpenClawAdapter(clawlibraryConfig);
}

/**
 * Auto-detect: if the configured home looks like a Hermes install, use Hermes adapter.
 */
function isHermesHome(config) {
  const home = config.openclaw?.home || '';
  return home.includes('.hermes') || home.endsWith('/hermes');
}
