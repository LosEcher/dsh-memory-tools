/**
 * dsh-memory-tools — plugin configuration (fail-closed on unknown keys).
 *
 * Six keys only. Anything else throws and names the offending key: a silently
 * ignored key makes a contract weaker without anyone noticing (repo rule R-A,
 * same convention as dsh-host-tools / dsh-memory-evolve `resolveConfig`).
 *
 * @module dsh-memory-tools/config
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Config defaults.
 *   enabled        register the memory tool (default true)
 *   losMemoryRepo  working directory for the CLI subprocess — the los-memory
 *                  checkout, so `-m memory_tool` resolves (default
 *                  ~/syncfolder/project/los-memory)
 *   memCommand     command prefix, whitespace-split (default
 *                  `python3 -m memory_tool mem`)
 *   toolName       registered tool name (default `memory` — the SAME name
 *                  dsh-memory-evolve registers; the cutover is atomic, see
 *                  README 「接线」)
 *   defaultBranch  key-track branch scope when the caller passes none
 *                  (null = read the git branch of the session cwd)
 *   timeoutMs      explicit per-invocation override (default read 5000;
 *                  the tool itself uses 8000 for a single write and 60000
 *                  for an entries batch unless this is set)
 */
export const DEFAULTS = {
  enabled: true,
  losMemoryRepo: null,
  memCommand: null,
  toolName: null,
  defaultBranch: null,
  timeoutMs: null,
}

/** Default CLI prefix (three tokens; split on whitespace). */
export const DEFAULT_MEM_COMMAND = 'python3 -m memory_tool mem'

/** Default tool name — identical to evolve's so the model sees no drift. */
export const DEFAULT_TOOL_NAME = 'memory'

/** Default per-call timeout: a memory read must never stall a turn. */
export const DEFAULT_TIMEOUT_MS = 5000

/** Lower/upper bound for `timeoutMs` (a 0 or 5-minute timeout is a bug, not a config). */
export const MIN_TIMEOUT_MS = 100
export const MAX_TIMEOUT_MS = 120_000

/** `<dshHome>` — the host state root (DSH_HOME wins; never a cwd-relative path). */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * Expand a leading `~` (only the home prefix, per shell convention).
 * `resolve('~/x')` would create a literal `~` directory — the class of bug
 * this helper exists for.
 * @param {string} path - possibly `~`-prefixed path.
 * @returns {string} expanded path.
 */
export function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Validate raw plugin config and fill defaults.
 * @param {object} [raw] - the cordis row's `config` object.
 * @returns {{enabled: boolean, losMemoryRepo: string, memCommand: string, toolName: string, defaultBranch: string|null, timeoutMs: number}}
 *   resolved config (repo absolute, command normalised).
 * @throws {Error} on a non-object config, an unknown key (the key is named),
 *   a mistyped value, or an out-of-range timeout.
 */
export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-memory-tools: 配置必须是对象')
  }
  const config = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (!(key in DEFAULTS)) {
      throw new Error(
        `dsh-memory-tools: 未知配置项 "${key}"（允许：${Object.keys(DEFAULTS).join(', ')}）`,
      )
    }
    config[key] = value
  }
  if (typeof config.enabled !== 'boolean') {
    throw new Error('dsh-memory-tools: enabled 必须是布尔值')
  }
  for (const key of ['losMemoryRepo', 'memCommand', 'toolName', 'defaultBranch']) {
    if (config[key] !== null && (typeof config[key] !== 'string' || config[key].trim() === '')) {
      throw new Error(`dsh-memory-tools: ${key} 必须是非空字符串（null = 用默认值）`)
    }
  }
  if (config.toolName !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.toolName)) {
    throw new Error(`dsh-memory-tools: toolName "${config.toolName}" 不合法（只接受标识符字符）`)
  }
  if (config.timeoutMs !== null) {
    if (!Number.isInteger(config.timeoutMs)) {
      throw new Error('dsh-memory-tools: timeoutMs 必须是整数毫秒')
    }
    if (config.timeoutMs < MIN_TIMEOUT_MS || config.timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(
        `dsh-memory-tools: timeoutMs 必须在 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 之间（收到 ${config.timeoutMs}）`,
      )
    }
  }
  const repo = expandHome(config.losMemoryRepo ?? join(homedir(), 'syncfolder', 'project', 'los-memory'))
  // `~`-expansion happens before resolve: resolve('~/x') would silently create
  // a literal `~` directory nobody reads.
  config.losMemoryRepo = resolve(repo)
  // Only trimmed here: collapsing whitespace would also collapse it inside
  // quoted tokens (a space-containing interpreter path is legitimate).
  config.memCommand = (config.memCommand ?? DEFAULT_MEM_COMMAND).trim()
  config.toolName = config.toolName ?? DEFAULT_TOOL_NAME
  config.defaultBranch = config.defaultBranch === null ? null : config.defaultBranch.trim()
  config.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return config
}
