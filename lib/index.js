/**
 * dsh-memory-tools — host-only plugin registering the agent's `memory` tool.
 *
 * The tool takes over the tool POSITION that `dsh-memory-evolve` currently
 * owns: same name (`memory`), same parameter keys, same action/target enums,
 * same output whitelist. What changes underneath is the backend — from evolve's
 * markdown files (`~/.dsh/memories`) to the los-memory writable ledger, reached
 * only through its CLI (`python3 -m memory_tool mem ...`).
 *
 * Host-only by construction: no client half, no web routes, no system-prompt
 * injection, no settings panel. The injection surface stays where it is (P4b);
 * this plugin is the WRITE side of the cutover.
 *
 * Registration rule (host): the `ctx.tools.register` call is wrapped in
 * `ctx.effect(...)` so unloading/disabling the row disposes the tool instead of
 * leaving a stale registration behind — which during the switch-over would look
 * exactly like "the old tool is still there".
 *
 * @module dsh-memory-tools
 */

import { resolveConfig } from './config.js'
import { createMemClient } from './mem-cli.js'
import { MEMORY_TOOL_NAME, memoryToolDefinition } from './memory-tool.js'
import { BUNDLE_TOOL_NAME, memoryBundleDefinition } from './memory-bundle-tool.js'

/** Plugin name (the row id in cordis.patch.yml is `dsh-memory-tools`). */
export const name = 'dsh-memory-tools'

/** Declared (hard) service dependencies — only what this plugin truly uses. */
export const inject = ['tools']

/** The tool names this plugin can register (for wiring/verification). */
export const TOOL_NAMES = [MEMORY_TOOL_NAME, BUNDLE_TOOL_NAME]

/**
 * Apply the plugin.
 * @param {object} ctx - cordis plugin context (`tools` injected).
 * @param {object} [rawConfig] - the row's `config`; unknown keys throw.
 * @returns {{config: object, tools: string[], mem: object}} resolved config +
 *   registered tool names + the CLI client (handy for smoke scripts).
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const mem = createMemClient(config)
  const registered = []

  if (config.enabled) {
    // Execute-time gate reads the same switch as the registration: the schema
    // may already be cached in a live session's tool list, so turning the row
    // off must still refuse writes instead of silently writing.
    const isEnabled = () => config.enabled !== false
    ctx.effect(
      () => ctx.tools.register(memoryToolDefinition(ctx, config, { mem, isEnabled })),
      `dsh-memory-tools: ${config.toolName} tool`,
    )
    ctx.effect(
      () => ctx.tools.register(memoryBundleDefinition(ctx, config, { mem, isEnabled })),
      `dsh-memory-tools: ${BUNDLE_TOOL_NAME} tool`,
    )
    registered.push(config.toolName, BUNDLE_TOOL_NAME)
  }

  return { config, tools: registered, mem }
}
