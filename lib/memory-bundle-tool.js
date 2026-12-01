/**
 * dsh-memory-tools — the `memory_bundle` tool: one bounded working-context pack.
 *
 * Why this is a second tool rather than a new `memory` action (2026-12-01): the
 * `memory` tool's action/target enums are copied key-by-key from the retired
 * `dsh-memory-evolve` schema and are re-derived by `npm run parity`. Extending
 * that enum changes a contract the model was trained and prompted against, and
 * `mem bundle` is a different shape anyway — it returns a pack, not one record.
 *
 * What it adds: `mem bundle` (B4) already builds a bounded pack with per-item
 * `revision`/`digest`, a `generation_key` and an omission report, and it had
 * **zero callers** — the capability existed but no agent could ask for it. This
 * tool is that entry point.
 *
 * Read-only. `max_tokens` is clamped to the ledger's hard cap; the caller's
 * project and branch come from the session cwd, exactly like the `memory` tool,
 * so a bundle and a later `expand` address the same scope.
 *
 * @module dsh-memory-tools/memory-bundle-tool
 */

import { createMemClient, MEM_STATES } from './mem-cli.js'

/** Registered tool name (fixed: it is not part of the evolve parity surface). */
export const BUNDLE_TOOL_NAME = 'memory_bundle'

/** The ledger's own hard cap (`bundle.MAX_TOKENS`), not a local preference. */
export const BUNDLE_HARD_CAP = 6000
export const BUNDLE_DEFAULT_TOKENS = 2000
export const BUNDLE_MIN_TOKENS = 200

/** Omitted ids are evidence, but an unbounded list is not worth the context. */
export const OMITTED_ID_LIMIT = 20

const MSG = {
  disabled: '记忆工具未启用（enabled=false）',
  needsCwd: '取上下文包需要会话工作目录（cwd 缺失，无法确定项目与分支）',
  unavailable: '判不了（memory backend unavailable）',
  refused: (detail) => `打包被拒绝：${detail}`,
  backendError: (detail) => `打包异常：${detail}`,
}

const BUNDLE_DESC = [
  '取一份**有界**的工作上下文包：用户偏好、项目事实、近期项目记忆与全局事实，按预算裁剪。',
  '每条带 unit_id / revision / digest，可用 memory 工具的 expand 按 unit_id 读全文。',
  '返回 generation_key（包失效键）与 omitted 计数：被省略的条目不是不存在，是没装进这次预算。',
  '在开始任务时取一次；预算默认 2000 tokens，上限 6000。项目与分支由会话 cwd 决定。',
].join('')

const PARAM_DESC = {
  max_tokens: '预算（tokens，200–6000）；默认 2000。计费口径是渲染行估算，不是模型 tokenizer。',
  task: '任务标签（≤120 字符）：只参与 generation_key，不过滤内容。',
}

/** The output whitelist: the host validates against it, so declare every key. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
    rendered: { type: 'string' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          unit_id: { type: 'string' },
          section: { type: 'string' },
          track: { type: 'string' },
          revision: { type: 'integer' },
          revision_id: { type: 'string' },
          digest: { type: 'string' },
        },
        required: ['unit_id', 'section', 'revision', 'revision_id', 'digest'],
      },
    },
    sections: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preferences: { type: 'object', additionalProperties: true },
        project_facts: { type: 'object', additionalProperties: true },
        global_facts: { type: 'object', additionalProperties: true },
        recent_project: { type: 'object', additionalProperties: true },
      },
    },
    budget: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max_tokens: { type: 'integer' },
        effective_tokens: { type: 'integer' },
        used_tokens: { type: 'integer' },
        clamped: { type: 'boolean' },
      },
      required: ['max_tokens', 'effective_tokens', 'used_tokens'],
    },
    omitted: {
      type: 'object',
      additionalProperties: false,
      properties: {
        count: { type: 'integer' },
        unit_ids: { type: 'array', items: { type: 'string' } },
        truncated: { type: 'boolean' },
      },
      required: ['count'],
    },
    conflicts: {
      type: 'object',
      additionalProperties: false,
      properties: { open: { type: 'integer' }, ids: { type: 'array', items: { type: 'string' } } },
    },
    degraded: { type: 'array', items: { type: 'string' } },
    generation_key: { type: 'string' },
    project: { type: 'string' },
    branch: { type: 'string' },
    cwd: { type: 'string' },
  },
  required: ['ok', 'message'],
}

function clampTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return BUNDLE_DEFAULT_TOKENS
  return Math.min(BUNDLE_HARD_CAP, Math.max(BUNDLE_MIN_TOKENS, Math.floor(number)))
}

/** Normalize the CLI payload into the declared output schema (drop everything else). */
export function toBundleOutput(data) {
  const budget = data?.budget ?? {}
  const sections = data?.sections ?? {}
  const entries = Array.isArray(data?.entries) ? data.entries : []
  const omitted = data?.omitted ?? {}
  const omittedIds = Array.isArray(omitted.unit_ids) ? omitted.unit_ids : []
  const conflicts = data?.conflicts ?? {}
  return {
    ok: true,
    message: `上下文包：${entries.length} 条，预算 ${budget.used_tokens ?? '?'}/` +
      `${budget.effective_tokens ?? '?'} tokens，省略 ${omitted.count ?? 0} 条`,
    rendered: typeof data?.rendered === 'string' ? data.rendered : '',
    entries: entries.map((entry) => ({
      unit_id: String(entry.unit_id ?? ''),
      section: String(entry.section ?? ''),
      track: String(entry.track ?? ''),
      revision: Number(entry.revision ?? 0),
      revision_id: String(entry.revision_id ?? ''),
      digest: String(entry.digest ?? ''),
    })),
    sections,
    budget: {
      max_tokens: Number(budget.max_tokens ?? 0),
      effective_tokens: Number(budget.effective_tokens ?? 0),
      used_tokens: Number(budget.used_tokens ?? 0),
      clamped: budget.clamped === true,
    },
    omitted: {
      count: Number(omitted.count ?? 0),
      unit_ids: omittedIds.slice(0, OMITTED_ID_LIMIT),
      truncated: omittedIds.length > OMITTED_ID_LIMIT,
    },
    conflicts: {
      open: Number(conflicts.open ?? 0),
      ids: Array.isArray(conflicts.ids) ? conflicts.ids.slice(0, OMITTED_ID_LIMIT) : [],
    },
    degraded: Array.isArray(data?.degraded) ? data.degraded.map(String) : [],
    generation_key: String(data?.invalidation?.generation_key ?? ''),
    project: String(data?.project ?? ''),
    branch: String(data?.branch ?? ''),
    cwd: String(data?.cwd ?? ''),
  }
}

/**
 * Build the `memory_bundle` tool definition.
 * @param {object} ctx - host context (unused today; kept for symmetry with `memory`).
 * @param {object} config - resolved plugin config (`enabled`, checkout, timeout).
 * @param {{mem?: object, isEnabled?: () => boolean}} [deps] - test seams.
 * @returns {object} a tool definition (name/description/parameters/output/execute).
 */
export function memoryBundleDefinition(ctx, config, deps = {}) {
  const mem = deps.mem ?? createMemClient(config)
  const isEnabled = deps.isEnabled ?? (() => true)

  return {
    name: BUNDLE_TOOL_NAME,
    description: BUNDLE_DESC,
    parameters: {
      type: 'object',
      properties: {
        max_tokens: {
          type: 'integer', minimum: BUNDLE_MIN_TOKENS, maximum: BUNDLE_HARD_CAP,
          description: PARAM_DESC.max_tokens,
        },
        task: { type: 'string', maxLength: 120, description: PARAM_DESC.task },
      },
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => [{ type: 'text', text: renderBundle(value) }],
    },
    async execute(rawArgs, exec) {
      if (!isEnabled()) return { ok: false, message: MSG.disabled }
      const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {}
      const cwd = exec?.agent?.session?.header?.cwd
      // Refuse before any backend call: a bundle built from the plugin checkout
      // would describe the wrong project, and "wrong but plausible" is worse
      // than "refused".
      if (typeof cwd !== 'string' || cwd === '') return { ok: false, message: MSG.needsCwd }
      const argv = ['bundle', '--cwd', cwd, '--format', 'json']
      const tokens = clampTokens(args.max_tokens ?? BUNDLE_DEFAULT_TOKENS)
      argv.push('--max-tokens', String(tokens))
      if (typeof args.task === 'string' && args.task.trim() !== '') {
        argv.push('--task', args.task.trim())
      }
      const outcome = mem.run(argv)
      if (outcome.state !== MEM_STATES.OK) {
        return {
          ok: false,
          message: outcome.state === MEM_STATES.REFUSED
            ? MSG.refused(outcome.detail ?? 'refused')
            : `${MSG.unavailable}（${outcome.detail ?? outcome.outcome ?? 'unknown'}）`,
        }
      }
      const data = outcome.payload?.data
      if (!data || data.ok !== true) {
        return { ok: false, message: MSG.backendError(outcome.payload?.error?.message ?? 'no data') }
      }
      try {
        return toBundleOutput(data)
      } catch (error) {
        // A host tool must never throw: an exception reads as an opaque failure
        // and the caller cannot tell "not built" from "unknown".
        return { ok: false, message: MSG.backendError(error?.message ?? String(error)) }
      }
    },
  }
}

/** Human rendering for the tool card: budget + provenance header, then the pack. */
export function renderBundle(value) {
  if (!value || value.ok !== true) return `上下文包未取得：${value?.message ?? 'unknown'}`
  const header = [
    `上下文包 ${value.project || '-'}@${value.branch || '-'}  ` +
      `预算 ${value.budget.used_tokens}/${value.budget.effective_tokens} tokens  ` +
      `条目 ${value.entries.length}` +
      (value.omitted.count ? `  省略 ${value.omitted.count}` : ''),
    `generation_key ${value.generation_key || '-'}` +
      (value.degraded.length ? `  降级 ${value.degraded.join(',')}` : '') +
      (value.conflicts.open ? `  开放冲突 ${value.conflicts.open}` : ''),
  ].join('\n')
  return `${header}\n\n${value.rendered || '(空包)'}`
}
