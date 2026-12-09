/**
 * dsh-memory-tools — the `memory` tool: five-track read/write, backed by the
 * los-memory writable ledger CLI.
 *
 * The **tool contract** (name, `action`/`target` enums, every parameter key,
 * the output whitelist) starts from
 * `dsh-memory-evolve/lib/index.js:1106-1345` (`memoryTool`), because that is
 * what the model has been trained and prompted against. v1.1 adds only the
 * optional `client_event_id` input and `receipt` / `replayed` outputs; the
 * frozen fixture and parity gate distinguish those additive keys from any
 * other drift.
 *
 * What is deliberately DIFFERENT from evolve (all visible in README 「与
 * evolve 的差异」):
 *   - `target=key` add writes directly (evolve enqueued a suggestion that
 *     needed confirmation; P4a has no confirmation UI and the deploy's policy
 *     is already `enforce`);
 *   - `remove` archives instead of deleting (the ledger keeps history: there is
 *     no hard delete, and "gone from recall" is the observable effect);
 *   - `match`-addressed replace/remove/archive resolve the match to an id first
 *     (the ledger addresses units by id) — a match hitting >1 entry is refused
 *     with the candidates listed, same as evolve's unique-match rule;
 *   - `filter` is a full-text search (`mem search`), not a scan of full bodies
 *     held in memory;
 *   - messages are zh-only (this deployment's locale);
 *   - the subagent approval gate for memory/user writes is not carried over.
 *
 * @module dsh-memory-tools/memory-tool
 */

import { DEFAULT_TIMEOUT_MS } from './config.js'
import { createMemClient, MEM_STATES } from './mem-cli.js'
import { gitBranch, projectHash, todayStamp } from './store-util.js'

/** Default tool name — identical to evolve's (the cutover must be invisible). */
export const MEMORY_TOOL_NAME = 'memory'

/** The seven actions. Order/labels copied from evolve. */
export const MEMORY_ACTIONS = Object.freeze([
  'add', 'replace', 'remove', 'archive', 'list', 'expand', 'supersede',
])

/** The five memory tracks. */
export const MEMORY_TARGETS = Object.freeze(['memory', 'user', 'project', 'key', 'daily'])

/** Tracks that carry an archive (project/daily are append-only logs). */
export const MEMORY_ARCHIVE_TARGETS = Object.freeze(['memory', 'user', 'key'])

/** Tracks `expand` can address (logs are read with `list`). */
export const MEMORY_EXPAND_TARGETS = Object.freeze(['memory', 'user', 'key'])

/** Tracks the batch `entries` form accepts. */
export const MEMORY_BATCH_TARGETS = Object.freeze(['daily', 'project'])

/** Tracks `supersede` can address (key goes through add+slot; logs are logs). */
export const MEMORY_SUPERSEDE_TARGETS = Object.freeze(['memory', 'user'])

/**
 * The output-schema whitelist — evolve's v1 list plus the v1.1 optional
 * `receipt` / `replayed` fields.
 * Load-bearing (evolve 2026-11-01 real incident): a write that succeeded on
 * disk but returned one undeclared key (id/queued/duplicate) failed output
 * schema validation, so the tool layer reported the whole call as an error
 * while the data was already written. A whitelist makes extra fields harmless
 * forever; a blacklist re-breaks on every new field.
 */
export const MEMORY_RESULT_KEYS = Object.freeze([
  // Every key the output schema declares — and nothing else. Unlike evolve's
  // constant of the same name (which was only ever applied to *write* results
  // and therefore excluded `entries`), this list is the single sanitizer for
  // all seven actions: `list`/`expand` legitimately return `entries`, while
  // write actions only ever *set* ok/message/target, so the "writes return only
  // the outcome" contract is held by the handlers, not by dropping a key here.
  'ok', 'message', 'target', 'entries', 'matches', 'chars', 'backup',
  'total', 'earliest', 'latest', 'multi', 'receipt', 'replayed',
])

/** Rows fetched per `list` call (the ledger's own default is 50). */
export const DEFAULT_LIST_FETCH_LIMIT = 500

/** The ledger caps `mem search` results at 50 (`store.MAX_RESULTS`); passing
 * more is a hard `invalid_limit` refusal (exit 2), so this is a ceiling, not a
 * preference. */
export const SEARCH_RESULT_LIMIT = 50

/** The log-track guard rail: without explicit range args return the latest N. */
export const PROTECTED_VIEW_LIMIT = 50

/** Marker the caller (and tests) can match to detect "judged nothing". */
export const UNJUDGEABLE_MARKER = '判不了（memory backend unavailable）'

/** Messages (zh — this deployment's locale; evolve carried a full i18n table). */
const MSG = {
  contentRequired: '内容不能为空',
  missingTarget: '缺少 target（记忆轨必填；每轮收尾批量写请用 add + entries 数组）',
  unknownTarget: (target) => `未知 target "${target}"（支持 ${MEMORY_TARGETS.join(' / ')}）`,
  unknownAction: (action) => `未知操作 "${action}"（支持 ${MEMORY_ACTIONS.join(' / ')}）`,
  disabled: '记忆工具未启用（enabled=false）',
  needsCwd: (target) => `${target} 轨需要会话工作目录（cwd 缺失，无法确定项目身份）`,
  batchTracksOnly: (target) => `entries 仅支持 daily / project 轨（收到 target=${target}；其他轨请用单轨参数）`,
  archivedQueryOnly: 'archived 查询只支持 memory / user / key（project / daily 不归档）',
  archiveTracksOnly: 'archive 只支持 memory / user / key 三个归档轨（project / daily 不归档）',
  expandTracksOnly: 'expand 仅支持 memory / user / key（project / daily 用 list 读取）',
  expandNeedsId: 'expand 需要提供 id 参数',
  supersedeNeedsId: 'supersede 需要 id（用 list 查到的 unit id）：按 id 取代，不按子串猜',
  supersedeTracksOnly: 'supersede 只支持 memory / user 两轨（key 请用 add + slot；project/daily 是日志）',
  branchOnlyKey: (param, target) => `${param} 仅对 key 轨生效（target=${target} 不支持）`,
  branchBothGiven: 'key 轨 add 请只给 branches（branch 是 list/expand 的过滤参数）；两者同时给会造成范围歧义',
  replaceNeedsTargeting: 'replace 需要 id 或 match（match 必须唯一命中一个条目）',
  clientEventIdBatch: 'client_event_id 只用于单条写入；entries 批量写不能共用一条事件 id（请拆成独立调用，或不传）',
  noMatch: (track, match) => `没有条目包含片段 "${match}"（${track} 轨）`,
  multiMatch: (track, count) => `片段在所有 ${count} 条条目里都命中（${track} 轨）——请改用 id 精确指定`,
  expandNotFound: (id, target) => `没有找到 id=${id} 的条目（${target} 轨）`,
  expandTrackMismatch: (id, actual, target) => `id=${id} 属于 ${actual} 轨，不是 ${target} 轨`,
  expandBranchHidden: (id, entryBranch, current) =>
    `条目 ${id} 的分支范围是 "${entryBranch}"，当前分支是 "${current}"——不返回（避免跨分支越权读写）`,
  expandFullText: '条目全文',
  batchUnsupportedTrack: 'entries 仅支持 daily / project 轨（其他轨请用单轨参数）',
  batchSummary: (count) => `批量写入 ${count} 轨：`,
  ok: '成功',
  failed: '失败',
  writeError: (detail) => `写入异常：${detail}`,
  /**
   * The load-bearing line: exit 2 / spawn failure / timeout / unparsable output
   * must never look like success AND never look like a business "no".
   */
  unjudgeable: (detail) =>
    `${UNJUDGEABLE_MARKER}：${detail}｜既未确认成功也未确认失败——不要假设已生效，可稍后用 list 复核`,
  refused: (detail) => `账本拒绝：${detail}`,
  added: (target, id) => `已添加（${target}：id=${id}）`,
  deduped: (id) => `条目已存在，未重复添加（id=${id}）`,
  slotDeprecated: (ids) => `；同槽旧条目已标为 deprecated：${ids.join(', ')}`,
  replaced: (id, revision) => `已替换条目（id=${id}，revision=${revision}）`,
  superseded: (oldId, newId) => `已取代（新 id=${newId}，旧 id=${oldId} 标为 deprecated）`,
  removedToArchive: (id) => `已从主轨移除（归档保留：id=${id}；可 list + archived=true 查回）`,
  archived: (id) => `已归档（id=${id}；不再注入，可 list + archived=true 查回）`,
  listMatched: (target, count) => `${target}：${count} 条匹配`,
  archiveList: (target, count) => `${target} 归档：${count} 条（归档不注入，可按 id 用 expand 读取）`,
  rangeHint: (total, earliest, latest) =>
    `（该轨共 ${total} 条，时间跨度 ${earliest || '?'} ~ ${latest || '?'}）`,
  protectedHint: (total, earliest, latest, sample) =>
    `（该轨共 ${total} 条，时间跨度 ${earliest || '?'} ~ ${latest || '?'}，默认只返回最近 ${PROTECTED_VIEW_LIMIT} 条——查询更早记录请加 since/until（如 since=${sample || 'YYYY-MM-DD'}）或增大 limit）`,
  noMatchesRetry: '（未找到匹配条目——可去掉过滤条件重新 list 读取全文核对）',
  filteredBySearch: '（filter 走全文检索，不是只看摘要）',
  filterTruncated: (cap) =>
    `（filter 的全文检索命中达到上限 ${cap} 条，结果可能不完整——请加更具体的关键词）`,
  fetchTruncated: (cap) =>
    `（本次取回上限 ${cap} 条，结果可能不完整——请加 filter/since/until 或增大 limit）`,
  limitTruncated: '（已被 limit 截断）',
}

/**
 * Strip the `[summary:…]` progressive-disclosure tag that `add` prepends to
 * key-track content, so `expand` returns the body the caller wrote.
 * @param {string} text - stored content.
 * @returns {string} content without the leading summary tag.
 */
export function stripSummaryTag(text) {
  return String(text ?? '').replace(/^\[summary:[^\]]*\]\n?/, '')
}

/**
 * Sanitize a `summary` value the same way evolve does: newlines would break
 * the tag into two lines, `]` would truncate the parser's `[^\]]*` match.
 * @param {string} summary - raw parameter.
 * @returns {string} sanitized summary (≤120 chars), or '' when unusable.
 */
export function normalizeSummary(summary) {
  return String(summary ?? '').replace(/[\n\r\t\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
}

/**
 * Program-built 【反馈】 line (identical grammar to evolve's `buildFeedbackLine`:
 * the line is DATA written into memory content, so it must stay byte-compatible
 * with what the injection surface and the metrics grep for).
 * @param {object|null} feedback - the `feedback` parameter (or an entries item's).
 * @returns {string} the line, or '' when there is nothing valid to render.
 */
export function buildFeedbackLine(feedback) {
  if (!feedback || typeof feedback !== 'object') return ''
  const sentiment = feedback.sentiment === 'positive'
    ? '正面'
    : feedback.sentiment === 'negative' ? '负面' : null
  if (sentiment === null) return ''
  const clean = (value) => String(value ?? '').replace(/[|\n\r§"]/g, '').trim()
  const category = clean(feedback.category) || '未分类'
  const quote = clean(feedback.quote).slice(0, 20)
  const note = clean(feedback.note)
  const tag = feedback.manual === true ? '【反馈·手动】' : '【反馈】'
  const parts = [`情绪:${sentiment}`, `分类:${category}`]
  if (quote) parts.push(`原话:"${quote}"`)
  if (note) parts.push(`表现:${note}`)
  return `${tag}${parts.join(' | ')}`
}

/**
 * One `list`/`matches` display line: `[<unit id>] <excerpt>`.
 * The id is the ledger's full unit id (not an 8-hex abbreviation) because it is
 * the value `expand`/`replace` must be given back — a shortened id would break
 * the round trip.
 * @param {object} row - a `mem list` result row.
 * @returns {string} display line.
 */
export function formatEntryLine(row) {
  const id = String(row?.id ?? '')
  const excerpt = String(row?.excerpt ?? '').replace(/\s+/g, ' ').trim()
  return `[${id}] ${excerpt}`
}

/** Date key of a row: `day` for the daily track, else the created_at date. */
function rowDateKey(row) {
  const day = row?.day
  if (typeof day === 'string' && day !== '') return day
  const created = String(row?.created_at ?? '')
  return created.slice(0, 10)
}

/** Ascending date order (the ledger returns insertion order, not day order). */
function sortRowsAscending(rows) {
  return [...rows].sort((a, b) => {
    const ka = rowDateKey(a)
    const kb = rowDateKey(b)
    if (ka !== kb) return ka < kb ? -1 : 1
    return String(a?.id ?? '') < String(b?.id ?? '') ? -1 : 1
  })
}

/** Earliest/latest date across rows. */
function dateRange(rows) {
  const dates = rows.map(rowDateKey).filter((date) => date !== '')
  if (dates.length === 0) return { earliest: '', latest: '' }
  return {
    earliest: dates.reduce((a, b) => (a < b ? a : b)),
    latest: dates.reduce((a, b) => (a > b ? a : b)),
  }
}

/**
 * Whitelist a tool result against the output schema.
 * @param {object|undefined} result - candidate result.
 * @returns {object} only schema-allowed keys, with `ok`/`message` enforced
 *   (both are `required`; dropping them would turn a real outcome into a
 *   schema failure — the same false-failure shape the whitelist prevents).
 */
export function outcomeOnly(result) {
  if (result === null || typeof result !== 'object') return { ok: false, message: '' }
  const allowed = new Set(MEMORY_RESULT_KEYS)
  const out = {}
  for (const [key, value] of Object.entries(result)) {
    if (allowed.has(key)) out[key] = value
  }
  if (typeof out.ok !== 'boolean') out.ok = false
  if (typeof out.message !== 'string') out.message = ''
  return out
}

/** Shape one unjudgeable outcome for any action. */
function unjudgeable(detail, target, extra = {}) {
  return { ok: false, message: MSG.unjudgeable(detail) + hintFor(detail), target, ...extra }
}

/**
 * Extra guidance for the two unjudgeable causes whose text alone reads the same
 * as a real failure: a ledger file that does not exist yet (the normal state of
 * a fresh deployment — nothing was ever written) and a wrong checkout path.
 * @param {string} detail - the CLI/spawn detail string.
 * @returns {string} hint text ('' when the cause is self-explanatory).
 */
function hintFor(detail) {
  if (/service_ledger_missing/.test(detail)) {
    return '（账本文件尚不存在：若这是首次使用属正常——写入一条即创建；否则请检查 losMemoryRepo / MEMORY_SERVICE_DB）'
  }
  if (/los_memory_repo_missing/.test(detail)) {
    return '（losMemoryRepo 指向的目录不存在：检查配置或 los-memory 检出位置）'
  }
  if (/ledger_busy/.test(detail)) {
    return '（账本被其他写者锁住，未确认是否落盘；用同一个 client_event_id 重试，不要换键）'
  }
  if (/mem_timeout/.test(detail)) {
    return '（CLI 超时：账本可能被其他写者锁住，未确认是否落盘；用同一个 client_event_id 重试）'
  }
  return ''
}

/** Shape one business-negative (refused) outcome. */
function refused(detail, target, extra = {}) {
  return { ok: false, message: MSG.refused(detail), target, ...extra }
}

/**
 * Normalise a los-memory write receipt to the v1.1 projection.  The CLI
 * carries a larger receipt (payload hash, degradations); the tool schema keeps
 * only the stable fields a caller needs to resume a write: identity, server
 * order, stage bits, replay flag and (on a refusal) the conflict reason.
 * @param {object|null} raw - CLI receipt.
 * @param {{replayed?: boolean, conflict?: object|null}} [options]
 * @returns {object|null} projected receipt, or null when the CLI is older and
 *   did not return one (v1 stays valid).
 */
function normalizeReceipt(raw, { replayed = false, conflict = null } = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const stages = raw.stages
  if (stages === null || typeof stages !== 'object') return null
  const receiptId = String(raw.receipt_id ?? '')
  if (receiptId === '' || !Number.isInteger(raw.server_seq)) return null
  const receipt = {
    receipt_id: receiptId,
    server_seq: raw.server_seq,
    stages: {
      canonical_committed: stages.canonical_committed === true,
      lexical_ready: stages.lexical_ready === true,
      semantic_ready: stages.semantic_ready === true,
      graph_ready: stages.graph_ready === true,
    },
    replayed: replayed === true,
  }
  if (conflict !== null && typeof conflict === 'object') receipt.conflict = conflict
  return receipt
}

/** Build the compact conflict object carried inside a receipt. */
function conflictFromPayload(payload) {
  const code = payload?.error?.code
  if (typeof code !== 'string' || code === '') return null
  const details = payload?.details ?? {}
  const conflict = { code }
  for (const key of [
    'current_revision', 'current_revision_id', 'base_revision',
    'stored_operation', 'submitted_operation',
  ]) {
    const value = details[key]
    if (value !== undefined && value !== null && value !== '') conflict[key] = value
  }
  return conflict
}

/**
 * Extract the v1.1 receipt fields from one CLI envelope.  Accepted writes put
 * the receipt under `data`; refusals put it under `details.receipt`,
 * `details.stored_receipt` (idempotency conflict) or `error.receipt` (an
 * audited add refusal).
 * @param {object|null} payload - the CLI JSON envelope.
 * @param {{success: boolean}} options
 * @returns {object} `{receipt, replayed}` or `{}` when no receipt is available.
 */
function receiptFields(payload, { success }) {
  const data = success ? payload?.data : null
  const details = payload?.details ?? {}
  const error = payload?.error ?? {}
  const raw = data?.receipt ?? details.receipt ?? details.stored_receipt ?? error.receipt
  if (raw === undefined || raw === null) return {}
  const replayed = data?.replayed === true || details.replayed === true || error.replayed === true
  const conflict = success ? null : conflictFromPayload(payload)
  const receipt = normalizeReceipt(raw, { replayed, conflict })
  if (receipt === null) return {}
  return replayed ? { receipt, replayed: true } : { receipt }
}

/** Map a `mem` invocation that must succeed into a result, or a hole. */
function forwardFailure(outcome, target) {
  const extra = receiptFields(outcome.payload, { success: false })
  if (outcome.state === MEM_STATES.REFUSED) return refused(outcome.detail, target, extra)
  if (outcome.state === MEM_STATES.UNJUDGEABLE) return unjudgeable(outcome.detail, target, extra)
  return null
}

/**
 * Parse a `branches` value into a clean, de-duplicated branch list.
 * @param {unknown} value - the `branches` parameter (comma-separated).
 * @returns {string[]} branch names (empty when nothing usable was given).
 */
export function parseBranchList(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return []
  return [...new Set(raw.split(',').map((item) => item.trim()).filter((item) => item !== ''))]
}

/**
 * Whether a unit's branch scope makes it visible on `branch`.
 * An unscoped unit (`null`/empty scope) is visible everywhere; a comma scope is
 * an OR over its members (the ledger's own rule).
 * @param {string|null|undefined} scope - the unit's stored branch scope.
 * @param {string} branch - the branch being asked about.
 * @returns {boolean} true when visible.
 */
export function branchScopeVisible(scope, branch) {
  if (scope === null || scope === undefined || String(scope).trim() === '') return true
  if (branch === null || branch === undefined || String(branch).trim() === '') return true
  return parseBranchList(scope).includes(String(branch).trim())
}

/**
 * Resolve the key-track branch scope.
 * Precedence: explicit parameter > `defaultBranch` config > git branch of the
 * session cwd. Undefined means "no scope" (= visible on every branch).
 * @param {object} args - tool arguments.
 * @param {{forAdd: boolean, config: object, cwd?: string}} options
 * @returns {{branch?: string, error?: string}}
 */
function resolveBranch(args, { forAdd, config, cwd }) {
  let explicit
  if (forAdd) {
    if (args.branches !== undefined && args.branch !== undefined) return { error: MSG.branchBothGiven }
    if (args.branches !== undefined) {
      // The ledger stores a comma scope and matches with a delimited
      // `instr(',main,dev,' …)` test, so `main,dev` is supported natively —
      // exactly evolve's `[branch:main,dev]` semantics.
      const list = parseBranchList(args.branches)
      if (list.length > 0) explicit = list.join(',')
    }
  } else if (args.branch !== undefined) {
    const raw = String(args.branch).trim()
    explicit = raw === '' ? undefined : raw
  }
  if (explicit) return { branch: explicit }
  if (config.defaultBranch) return { branch: config.defaultBranch }
  const fromGit = gitBranch(cwd)
  return fromGit ? { branch: fromGit } : {}
}

/**
 * Track-scope CLI arguments (project identity / day).
 * @param {string} target - memory track.
 * @param {string|undefined} cwd - session working directory.
 * @param {{forAdd: boolean}} options - `daily` only scopes by day on writes
 *   (`list` must see every day).
 * @returns {string[]} extra argv tokens.
 */
function trackScopeArgs(target, cwd, { forAdd }) {
  if (target === 'key' || target === 'project') return ['--project', projectHash(cwd)]
  if (target === 'daily' && forAdd) return ['--day', todayStamp()]
  return []
}

/** Caller-supplied idempotency key (never generated here). */
function clientEventId(args) {
  const raw = args?.client_event_id
  if (raw === undefined || raw === null) return ''
  return String(raw).trim()
}

/** Append `--event-id` only when the caller supplied one. */
function appendClientEventId(argv, args) {
  const eventId = clientEventId(args)
  if (eventId !== '') argv.push('--event-id', eventId)
  return argv
}

/** Append `--base-revision` for replace/supersede when supplied. */
function appendBaseRevision(argv, args) {
  const raw = args?.base_revision
  if (raw === undefined || raw === null) return argv
  const value = String(raw).trim()
  if (value !== '') argv.push('--base-revision', value)
  return argv
}

/**
 * Per-operation timeout.  `config.timeoutMs` remains an explicit override for
 * tests and unusual hosts; the default read is 5 s, interactive write 8 s, and
 * a daily+project batch 60 s (two separate CLI invocations).
 */
function operationTimeout(config, fallback) {
  const configured = Number(config?.timeoutMs)
  if (Number.isInteger(configured) && configured !== DEFAULT_TIMEOUT_MS) return configured
  return fallback
}

/** Fetch one page of `mem list` rows. */
function fetchRows(mem, track, { scopeArgs = [], state = 'active', limit = DEFAULT_LIST_FETCH_LIMIT, offset = 0 } = {}) {
  const argv = [
    'list', '--track', track, ...scopeArgs,
    '--state', state, '--limit', String(limit), '--offset', String(offset),
    '--format', 'json',
  ]
  const outcome = mem.run(argv)
  if (outcome.state !== MEM_STATES.OK) return { ok: false, outcome }
  const data = outcome.payload?.data ?? {}
  const rows = Array.isArray(data.results) ? data.results : []
  return { ok: true, rows }
}

/** Full-text search over one track, returning the matching unit ids. */
function searchIds(mem, track, query, { includeArchived = false, limit = SEARCH_RESULT_LIMIT } = {}) {
  const argv = ['search', String(query), '--track', track, '--limit', String(Math.min(limit, SEARCH_RESULT_LIMIT)), '--format', 'json']
  if (includeArchived) argv.push('--include-archived')
  const outcome = mem.run(argv)
  if (outcome.state !== MEM_STATES.OK) return { ok: false, outcome }
  const results = Array.isArray(outcome.payload?.data?.results) ? outcome.payload.data.results : []
  const ids = results.map((row) => String(row?.id ?? ''))
  // `results.length === limit` means the search itself may have truncated:
  // report it instead of presenting a partial match set as complete.
  return { ok: true, ids: new Set(ids), truncated: ids.length >= Math.min(limit, SEARCH_RESULT_LIMIT) }
}

/**
 * Resolve a `match` (unique substring) to exactly one unit id.
 * Two stages, both full-fidelity: the 160-char `excerpt` first (cheap), then
 * `mem search` for text past the excerpt cut (a 300-char entry whose tail is
 * the only match must still resolve).
 * @param {object} mem - the mem client.
 * @param {string} track - memory track.
 * @param {string} match - the substring.
 * @param {{scopeArgs?: string[], state?: string}} options
 * @returns {{ok: true, id: string} | {ok: false, outcome?: object, ids?: string[]}}
 */
function resolveMatchedIds(mem, track, match, { scopeArgs = [], state = 'active' } = {}) {
  const listed = fetchRows(mem, track, { scopeArgs, state, limit: DEFAULT_LIST_FETCH_LIMIT })
  if (!listed.ok) return { ok: false, outcome: listed.outcome }
  const needle = String(match).toLowerCase()
  const byExcerpt = listed.rows.filter((row) => String(row?.excerpt ?? '').toLowerCase().includes(needle))
  if (byExcerpt.length > 0) return { ok: true, ids: byExcerpt.map((row) => String(row.id)) }
  const searched = searchIds(mem, track, match, { includeArchived: state === 'archived' })
  if (!searched.ok) return { ok: false, outcome: searched.outcome }
  const scoped = new Set(listed.rows.map((row) => String(row.id)))
  return { ok: true, ids: [...searched.ids].filter((id) => scoped.has(id)) }
}

/** Tool description (adapted from evolve: five tracks, backend = los-memory ledger). */
export const MEMORY_DESC = [
  '读写长期记忆（跨会话持久；后端是 los-memory 可写账本，随上下文快照对模型可见）。',
  'target=memory 存全局环境/项目事实，target=user 存用户事实，target=project 存当前工作目录的项目日志（按 sha1(cwd)[:12] 项目身份隔离），',
  'target=key 存当前项目的关键长期记忆（自动注入上下文；支持 branches 限定 git 分支范围，缺省=全部；add 可选 summary 提供一句话摘要用于渐进式披露），',
  'target=daily 追加今日日志（按需读取，不注入）。',
  'add 追加条目（带 slot 时同槽旧条自动标 deprecated：不删除、不再注入、仍可按 id 读回）；',
  'replace 按 id（或唯一子串片段）追加修订；supersede 按 id 取代旧条目（仅 memory/user）；',
  'remove 把条目从主轨移除（**归档保留，不物理删除**——可 list + archived=true 查回）；archive 归档条目（仅 memory/user/key）；',
  'list 查询条目——默认只返回 active 条目（按时间正序），支持 filter（全文检索）、since/until（日期范围 YYYY-MM-DD）、limit（最多条数，配合 recent 取最近 N 条）、recent（最新在前）、branch（仅 key 轨：只返回该分支可见的条目）、',
  '**archived=true（查归档，仅 memory/user/key；归档不注入）**；project/daily 是无参 list 时默认只返回最近 50 条的保护视图；',
  '**expand 按 id 加载条目全文（渐进式披露，仅 memory/user/key）**。',
  '**每轮收尾批量写**：写每日日志+项目日志用一次调用（action=add 且 entries 数组含 target=daily 与 target=project 两项，entries 仅支持这两轨），不要分成两次调用。',
  '**情绪反馈**：若本回合真人用户输入有明显情绪（正面如"太好了/谢谢"，负面如"怎么还没改对/再试一次"），给 daily 和 project 两条都带 feedback 参数（sentiment/category/quote/note，程序自动生成【反馈】行并清洗特殊字符）；daily 的 category 写通用分层（如 编程/后端/数据库），project 的 category 写项目内分层（如 记忆模块/写入链路）；中性任务指令或其他会话 AI 发来的消息不要带 feedback。',
  '写入可选 client_event_id（单条写入的幂等键；重试必须复用同值）；replace/supersede 可选 base_revision 防覆盖；成功返回 receipt（receipt_id/server_seq/stages/replayed），冲突时 receipt.conflict 说明原因。',
  '写入立即落盘，模型上下文将在下一次刷新时更新。',
  '后端不可判断时（CLI 退出码 2/超时/输出不可解析）本工具返回「判不了（memory backend unavailable）」并如实说明——此时**不要**假设写入已生效。',
].join('')

/** Parameter descriptions (zh; same wording as evolve where the key is shared). */
export const PARAM_DESC = Object.freeze({
  action: '要执行的操作',
  target: '记忆轨：memory=全局环境/项目事实，user=用户事实，project=当前项目日志，key=当前项目关键长期记忆（自动注入），daily=今日日志；archive 与 archived 查询只支持 memory/user/key',
  content: '条目内容',
  clientEventId: '可选幂等键（单条写入）：同键同载荷重试返回同一 receipt；同键异载荷拒绝。重试必须复用原值，不要每次随机生成。entries 批量写不支持',
  entries: 'add 可选：批量写入数组（仅 daily/project 两轨；每轮收尾合并写 daily+project 用）',
  entriesTarget: '批量项的记忆轨（仅 daily / project）',
  entriesContent: '条目内容（同顶层 content）',
  feedback: '情绪反馈（仅 daily/project 生效）：程序自动生成【反馈】行并清洗特殊字符；中性任务指令不要带',
  sentiment: '情绪：positive（正面）/ negative（负面）',
  category: '任务分类：daily 写通用分层（如 编程/后端/数据库），project 写项目内分层（如 记忆模块/写入链路）',
  quote: '用户原话摘录（程序自动截断 ≤20 字）',
  note: '表现一句话（好/不好 + 原因）',
  manual: 'true=用户手动要求记录（生成【反馈·手动】前缀）',
  match: 'replace/remove/archive 的匹配片段，必须唯一命中一个条目（不唯一时请改用 id）',
  slot: 'add 可选：主题槽位（如 forgejo-ssh-port）。同一槽位只保留最新一条有效条目——同槽旧条自动标为 deprecated（不删除、不再注入、仍可按 id 读回）。一次性事实不要给槽位。',
  entryId: 'replace/supersede/remove/archive/expand 的条目身份：list 输出的 [unit_xxxxxxxxxxxx] 里的 id（expand 必填）',
  baseRevision: 'replace/supersede 的可选乐观锁：传调用方读到的 revision 数字或 revision_id；不匹配返回 revision_conflict，不覆盖当前版本',
  archived: 'list 可选：true 时查归档（仅 memory/user/key 三轨；归档不注入，可按 id expand 读回）',
  branches: 'add 可选（仅 key 轨）：分支范围（如 main）；缺省=配置 defaultBranch，其次当前 git 分支；留空=所有分支可见。账本每条条目只带一个分支，不支持逗号多值',
  branch: 'list/expand 可选（仅 key 轨）：只返回该分支可见的条目（无分支标记的条目 + 该分支的条目）',
  filter: 'list 可选：只返回内容包含该关键词的条目（走全文检索，大小写不敏感）',
  since: 'list 可选：起始日期 YYYY-MM-DD',
  until: 'list 可选：结束日期 YYYY-MM-DD',
  limit: 'list 可选：最多返回的条数（建议与 recent 搭配取最近 N 条）',
  recent: 'list 可选：按时间倒序返回（最新在前）',
  summary: 'add 可选（仅 key 轨）：一句话摘要（≤120 字），用于渐进式披露时注入；缺省=正文首行',
})

/** The closed `feedback` object schema (shared by the top level and entries[]). */
function feedbackSchema(description) {
  return {
    type: 'object',
    additionalProperties: false,
    description,
    properties: {
      sentiment: { type: 'string', enum: ['positive', 'negative'], description: PARAM_DESC.sentiment },
      category: { type: 'string', description: PARAM_DESC.category },
      quote: { type: 'string', description: PARAM_DESC.quote },
      note: { type: 'string', description: PARAM_DESC.note },
      manual: { type: 'boolean', description: PARAM_DESC.manual },
    },
    required: ['sentiment'],
  }
}

/**
 * Render the tool result for the model/UI. Mirrors evolve's renderer so the
 * transcript reads the same before and after the cutover.
 * @param {object} args - tool arguments (unused; kept for the renderer signature).
 * @param {object} value - the result value.
 * @returns {string} rendered text.
 */
export function renderMemoryResult(args, value) {
  const lines = [String(value?.message ?? '')]
  if (Array.isArray(value?.entries) && value.entries.length > 0) {
    lines.push('当前条目：')
    value.entries.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`))
  }
  if (Array.isArray(value?.matches) && value.matches.length > 0) {
    lines.push('匹配到多条：')
    value.matches.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`))
  }
  if (Array.isArray(value?.multi) && value.multi.length > 0) {
    lines.push('批量写入结果：')
    value.multi.forEach((item) => lines.push(`- ${item.target}: ${item.message}`))
  }
  return lines.join('\n')
}

/**
 * Build the `memory` tool definition.
 * @param {object} ctx - the plugin context (unused today; kept for parity with
 *   the other host tools and for future approval wiring).
 * @param {object} config - resolved config (`resolveConfig`).
 * @param {object} [deps]
 * @param {object} [deps.mem] - mem client (tests inject a stub / a client bound
 *   to a temp `MEMORY_SERVICE_DB`).
 * @param {() => boolean} [deps.isEnabled] - execute-time gate, same source as
 *   the registration switch.
 * @returns {object} a ToolDefinition-shaped object.
 */
export function memoryToolDefinition(ctx, config, deps = {}) {
  const mem = deps.mem ?? createMemClient(config)
  const isEnabled = deps.isEnabled ?? (() => true)

  /** Single-track add (shared by the single and batch forms). */
  async function addOne(target, rawContent, feedback, args, cwd, timeoutMs, env) {
    let content = String(rawContent ?? '').trim()
    const feedbackLine = target === 'daily' || target === 'project' ? buildFeedbackLine(feedback) : ''
    if (feedbackLine !== '') content = content === '' ? feedbackLine : `${content}\n${feedbackLine}`
    if (content === '') return { ok: false, message: MSG.contentRequired, target }
    // Progressive disclosure: the ledger has no summary column, so the tag
    // rides in the content header exactly like evolve wrote it.
    if (target === 'key' && args.summary !== undefined) {
      const summary = normalizeSummary(args.summary)
      if (summary !== '') content = `[summary:${summary}]\n${content}`
    }
    const branch = target === 'key' ? resolveBranch(args, { forAdd: true, config, cwd }) : {}
    if (branch.error) return { ok: false, message: branch.error, target }
    const argv = ['add', '--track', target, ...trackScopeArgs(target, cwd, { forAdd: true })]
    if (branch.branch) argv.push('--branch', branch.branch)
    if (args.slot !== undefined && String(args.slot).trim() !== '') argv.push('--slot', String(args.slot).trim())
    argv.push('--content-file', '-', '--format', 'json')
    appendClientEventId(argv, args)
    const outcome = mem.run(argv, { stdin: content, timeoutMs, ...(env ? { env } : {}) })
    const failure = forwardFailure(outcome, target)
    if (failure) return failure
    const data = outcome.payload?.data ?? {}
    let message = data.deduped === true ? MSG.deduped(data.id) : MSG.added(target, data.id)
    if (Array.isArray(data.deprecated) && data.deprecated.length > 0) message += MSG.slotDeprecated(data.deprecated)
    return { ok: true, message, target, ...receiptFields(outcome.payload, { success: true }) }
  }

  /** add — single track or the daily+project batch. */
  async function addAction(args, exec) {
    const cwd = exec?.agent?.session?.header?.cwd
    // `branch`/`branches` scope the key track only; on any other track they are
    // a caller mistake — silently ignoring them would make the caller believe a
    // scope was applied.
    const scopeGiven = args.branch !== undefined || args.branches !== undefined
    const batchAdd = Array.isArray(args.entries) && args.entries.length > 0
    if (scopeGiven && (batchAdd || args.target !== 'key')) {
      return {
        ok: false,
        message: MSG.branchOnlyKey('branch/branches', batchAdd ? 'entries 批量' : args.target),
        ...(batchAdd ? {} : { target: args.target }),
      }
    }
    const entries = Array.isArray(args.entries) ? args.entries : []
    if (entries.length > 0) {
      if (clientEventId(args) !== '') {
        return { ok: false, message: MSG.clientEventIdBatch, target: args.target }
      }
      // Schema enum already limits entries[].target, but the execute-time guard
      // must not depend on a cached schema: a wrong top-level target here means
      // the caller expected a single-track write.
      if (args.target !== undefined && !MEMORY_BATCH_TARGETS.includes(args.target)) {
        return { ok: false, message: MSG.batchTracksOnly(args.target), target: args.target }
      }
      const multi = []
      const batchTimeout = operationTimeout(config, 60_000)
      for (const item of entries) {
        const itemTarget = item?.target
        if (!MEMORY_BATCH_TARGETS.includes(itemTarget)) {
          multi.push({ target: String(itemTarget ?? '?'), ok: false, message: MSG.batchUnsupportedTrack })
          continue
        }
        if (itemTarget === 'project' && (typeof cwd !== 'string' || cwd === '')) {
          multi.push({ target: itemTarget, ok: false, message: MSG.needsCwd('project') })
          continue
        }
        // Per-item try: one bad track (lock contention, empty content) must not
        // discard the other track's write.
        try {
          const result = await addOne(
            itemTarget, item?.content, item?.feedback, {}, cwd, batchTimeout,
            { MEMORY_SERVICE_BUSY_MS: '30000' },
          )
          multi.push({ target: itemTarget, ok: result.ok === true, message: result.message })
        } catch (error) {
          multi.push({ target: itemTarget, ok: false, message: MSG.writeError(error?.message ?? String(error)) })
        }
      }
      const allOk = multi.every((item) => item.ok)
      return {
        ok: allOk,
        message: MSG.batchSummary(multi.length) + multi.map((item) => `${item.target}=${item.ok ? MSG.ok : MSG.failed}`).join(' '),
        multi,
      }
    }
    const target = args.target
    if (target === 'key' || target === 'project') {
      if (typeof cwd !== 'string' || cwd === '') return { ok: false, message: MSG.needsCwd(target), target }
    }
    return addOne(target, args.content, args.feedback, args, cwd, operationTimeout(config, 8_000))
  }

  /** list — active track or archive, with filter/since/until/recent/limit. */
  async function listAction(args, exec) {
    const target = args.target
    const cwd = exec?.agent?.session?.header?.cwd
    const archived = args.archived === true
    if (archived && !MEMORY_ARCHIVE_TARGETS.includes(target)) {
      return { ok: false, message: MSG.archivedQueryOnly, target }
    }
    if (args.branch !== undefined && target !== 'key') {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    if (args.branches !== undefined) {
      return { ok: false, message: MSG.branchOnlyKey('branches', target), target }
    }
    if (target === 'key' && (typeof cwd !== 'string' || cwd === '')) {
      return { ok: false, message: MSG.needsCwd('key'), target }
    }
    const scopeArgs = trackScopeArgs(target, cwd, { forAdd: false })
    if (target === 'key') {
      const branch = resolveBranch(args, { forAdd: false, config, cwd })
      if (branch.error) return { ok: false, message: branch.error, target }
      if (branch.branch) scopeArgs.push('--branch', branch.branch)
    }
    const listed = fetchRows(mem, target, {
      scopeArgs,
      state: archived ? 'archived' : 'active',
      limit: DEFAULT_LIST_FETCH_LIMIT,
    })
    if (!listed.ok) return forwardFailure(listed.outcome, target)
    const baseRows = listed.rows
    const isLog = target === 'project' || target === 'daily'
    const protectedView = !archived
      && isLog
      && args.limit === undefined
      && args.recent === undefined
      && args.since === undefined
      && args.until === undefined
    let rows = baseRows
    let filteredBySearch = false
    let filterTruncated = false
    const filterText = String(args.filter ?? '').trim()
    if (filterText !== '') {
      const searched = searchIds(mem, target, filterText, { includeArchived: archived })
      if (!searched.ok) return forwardFailure(searched.outcome, target)
      rows = rows.filter((row) => searched.ids.has(String(row.id)))
      filteredBySearch = true
      filterTruncated = searched.truncated === true
    }
    if (args.since !== undefined) {
      const since = String(args.since)
      rows = rows.filter((row) => rowDateKey(row) >= since)
    }
    if (args.until !== undefined) {
      const until = String(args.until)
      rows = rows.filter((row) => rowDateKey(row) <= until)
    }
    const recent = protectedView ? true : args.recent === true
    rows = sortRowsAscending(rows)
    if (recent) rows = [...rows].reverse()
    const requestedLimit = args.limit
    let limit
    if (protectedView) limit = PROTECTED_VIEW_LIMIT
    else if (Number.isInteger(requestedLimit) && requestedLimit > 0) limit = requestedLimit
    else limit = rows.length
    const limitedOut = rows.length > limit
    rows = rows.slice(0, limit)

    const { earliest, latest } = dateRange(baseRows)
    const display = rows.map(formatEntryLine)
    const notes = []
    const narrowed = filterText !== '' || args.since !== undefined || args.until !== undefined
    if (filteredBySearch) notes.push(MSG.filteredBySearch)
    if (filterTruncated) notes.push(MSG.filterTruncated(SEARCH_RESULT_LIMIT))
    if (protectedView) {
      notes.push(MSG.protectedHint(baseRows.length, earliest, latest, earliest))
    } else {
      if (narrowed) notes.push(MSG.rangeHint(baseRows.length, earliest, latest))
      if (limitedOut) notes.push(MSG.limitTruncated)
    }
    if (baseRows.length >= DEFAULT_LIST_FETCH_LIMIT) notes.push(MSG.fetchTruncated(DEFAULT_LIST_FETCH_LIMIT))
    if (rows.length === 0 && narrowed) notes.push(MSG.noMatchesRetry)
    const head = archived ? MSG.archiveList(target, rows.length) : MSG.listMatched(target, rows.length)
    return {
      ok: true,
      message: `${head}${notes.join('')}`,
      target,
      entries: display,
      chars: display.join('\n').length,
      total: baseRows.length,
      earliest,
      latest,
    }
  }

  /** expand — full text of one unit (memory/user/key). */
  async function expandAction(args, exec) {
    const target = args.target
    const cwd = exec?.agent?.session?.header?.cwd
    if (!MEMORY_EXPAND_TARGETS.includes(target)) return { ok: false, message: MSG.expandTracksOnly, target }
    if (args.branch !== undefined && target !== 'key') {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    if (args.branches !== undefined) return { ok: false, message: MSG.branchOnlyKey('branches', target), target }
    if (target === 'key' && (typeof cwd !== 'string' || cwd === '')) {
      return { ok: false, message: MSG.needsCwd('key'), target }
    }
    const id = args.id === undefined ? '' : String(args.id).trim()
    if (id === '') return { ok: false, message: MSG.expandNeedsId, target }
    const outcome = mem.run(['expand', '--id', id, '--format', 'json'])
    const failure = forwardFailure(outcome, target)
    if (failure) {
      // The ledger's `unit_not_found` is a business "no"; keep evolve's wording.
      if (outcome.state === MEM_STATES.REFUSED && outcome.detail.includes('unit_not_found')) {
        return { ok: false, message: MSG.expandNotFound(id, target), target }
      }
      return failure
    }
    const data = outcome.payload?.data ?? {}
    const unit = data.unit ?? {}
    if (unit.track !== target) {
      return { ok: false, message: MSG.expandTrackMismatch(id, unit.track ?? '?', target), target }
    }
    if (target === 'key') {
      const branch = resolveBranch(args, { forAdd: false, config, cwd })
      if (branch.error) return { ok: false, message: branch.error, target }
      if (branch.branch && !branchScopeVisible(unit.branch, branch.branch)) {
        return { ok: false, message: MSG.expandBranchHidden(id, unit.branch, branch.branch), target }
      }
    }
    const text = stripSummaryTag(String(data.content ?? ''))
    return { ok: true, message: MSG.expandFullText, target, entries: [text] }
  }

  /**
   * key-track visibility guard for writes addressed by id.
   * Only runs when the CALLER passed `branch`/`branches` explicitly: the
   * implicit scope (config default / current git branch) must not block a
   * legitimate write, while an explicit scope is a claim that must not be
   * silently written across (evolve refuses to even expand such entries).
   * @param {string} id - unit id.
   * @param {object} args - tool arguments.
   * @param {string|undefined} cwd - session working directory.
   * @returns {{ok: true} | {ok: false, message?: string, outcome?: object}}
   */
  function keyBranchGuard(id, args, cwd) {
    if (args.branch === undefined && args.branches === undefined) return { ok: true }
    const branch = resolveBranch(args, { forAdd: false, config, cwd })
    if (branch.error) return { ok: false, message: branch.error }
    if (!branch.branch) return { ok: true }
    const outcome = mem.run(['expand', '--id', id, '--format', 'json'])
    if (outcome.state !== MEM_STATES.OK) return { ok: false, outcome }
    const unit = outcome.payload?.data?.unit ?? {}
    if (!branchScopeVisible(unit.branch, branch.branch)) {
      return { ok: false, message: MSG.expandBranchHidden(id, unit.branch, branch.branch) }
    }
    return { ok: true }
  }

  /** Resolve a write target to exactly one id, or return a refusal. */
  function resolveWriteId(args, track, scopeArgs) {
    const id = args.id === undefined ? '' : String(args.id).trim()
    if (id !== '') return { ok: true, id }
    const match = String(args.match ?? '').trim()
    if (match === '') return { ok: false, message: MSG.replaceNeedsTargeting }
    const resolved = resolveMatchedIds(mem, track, match, { scopeArgs })
    if (!resolved.ok) return { ok: false, outcome: resolved.outcome }
    if (resolved.ids.length === 0) return { ok: false, message: MSG.noMatch(track, match) }
    if (resolved.ids.length > 1) return {
      ok: false,
      message: MSG.multiMatch(track, resolved.ids.length),
      matches: resolved.ids.slice(0, 5).map((id) => `[${id}]`),
    }
    return { ok: true, id: resolved.ids[0] }
  }

  /** replace — append a revision addressed by id (or a unique match). */
  async function replaceAction(args, exec) {
    const target = args.target
    const cwd = exec?.agent?.session?.header?.cwd
    if ((target === 'key' || target === 'project') && (typeof cwd !== 'string' || cwd === '')) {
      return { ok: false, message: MSG.needsCwd(target), target }
    }
    const content = String(args.content ?? '').trim()
    if (content === '') return { ok: false, message: MSG.contentRequired, target }
    // `branch`/`branches` are key-track parameters; on any other track passing
    // them is a caller mistake that must be named, not ignored.
    if (target !== 'key' && (args.branch !== undefined || args.branches !== undefined)) {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    const resolved = resolveWriteId(args, target, trackScopeArgs(target, cwd, { forAdd: false }))
    if (!resolved.ok) {
      if (resolved.outcome) return forwardFailure(resolved.outcome, target)
      return { ok: false, message: resolved.message, target, ...(resolved.matches ? { matches: resolved.matches } : {}) }
    }
    if (target === 'key') {
      const guard = keyBranchGuard(resolved.id, args, cwd)
      if (!guard.ok) {
        if (guard.outcome) return forwardFailure(guard.outcome, target)
        return { ok: false, message: guard.message, target }
      }
    }
    const argv = ['replace', '--id', resolved.id, '--content-file', '-', '--format', 'json']
    appendBaseRevision(argv, args)
    appendClientEventId(argv, args)
    const outcome = mem.run(argv, { stdin: content, timeoutMs: operationTimeout(config, 8_000) })
    const failure = forwardFailure(outcome, target)
    if (failure) {
      if (outcome.state === MEM_STATES.REFUSED && outcome.detail.includes('unit_not_found')) {
        return {
          ok: false, message: MSG.expandNotFound(resolved.id, target), target,
          ...receiptFields(outcome.payload, { success: false }),
        }
      }
      return failure
    }
    const data = outcome.payload?.data ?? {}
    return {
      ok: true, message: MSG.replaced(resolved.id, data.revision ?? '?'), target,
      ...receiptFields(outcome.payload, { success: true }),
    }
  }

  /** supersede — memory/user only, addressed by id. */
  async function supersedeAction(args, exec) {
    const target = args.target
    if (!MEMORY_SUPERSEDE_TARGETS.includes(target)) return { ok: false, message: MSG.supersedeTracksOnly, target }
    const id = args.id === undefined ? '' : String(args.id).trim()
    if (id === '') return { ok: false, message: MSG.supersedeNeedsId, target }
    const content = String(args.content ?? '').trim()
    if (content === '') return { ok: false, message: MSG.contentRequired, target }
    if (args.branch !== undefined || args.branches !== undefined) {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    const argv = ['supersede', '--id', id]
    if (args.slot !== undefined && String(args.slot).trim() !== '') argv.push('--slot', String(args.slot).trim())
    argv.push('--content-file', '-', '--format', 'json')
    appendBaseRevision(argv, args)
    appendClientEventId(argv, args)
    const outcome = mem.run(argv, { stdin: content, timeoutMs: operationTimeout(config, 8_000) })
    const failure = forwardFailure(outcome, target)
    if (failure) {
      if (outcome.state === MEM_STATES.REFUSED && outcome.detail.includes('unit_not_found')) {
        return {
          ok: false, message: MSG.expandNotFound(id, target), target,
          ...receiptFields(outcome.payload, { success: false }),
        }
      }
      return failure
    }
    const data = outcome.payload?.data ?? {}
    return {
      ok: true, message: MSG.superseded(id, data.id ?? '?'), target,
      ...receiptFields(outcome.payload, { success: true }),
    }
  }

  /** archive / remove — archive a unit addressed by id or a unique match. */
  async function archiveAction(args, exec) {
    const target = args.target
    const cwd = exec?.agent?.session?.header?.cwd
    if (!MEMORY_ARCHIVE_TARGETS.includes(target)) return { ok: false, message: MSG.archiveTracksOnly, target }
    if (target === 'key' && (typeof cwd !== 'string' || cwd === '')) {
      return { ok: false, message: MSG.needsCwd('key'), target }
    }
    if (target !== 'key' && (args.branch !== undefined || args.branches !== undefined)) {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    const resolved = resolveWriteId(args, target, trackScopeArgs(target, cwd, { forAdd: false }))
    if (!resolved.ok) {
      if (resolved.outcome) return forwardFailure(resolved.outcome, target)
      return { ok: false, message: resolved.message, target, ...(resolved.matches ? { matches: resolved.matches } : {}) }
    }
    if (target === 'key') {
      const guard = keyBranchGuard(resolved.id, args, cwd)
      if (!guard.ok) {
        if (guard.outcome) return forwardFailure(guard.outcome, target)
        return { ok: false, message: guard.message, target }
      }
    }
    return finishArchive(resolved.id, target, MSG.archived, '记忆工具归档', args)
  }

  /**
   * remove — same ledger operation as archive, different wording.
   * The ledger is append-only: there is NO hard delete, so the honest statement
   * is "left the main track" (visible again with archived=true), never "deleted".
   */
  async function removeAction(args, exec) {
    const target = args.target
    const cwd = exec?.agent?.session?.header?.cwd
    if ((target === 'key' || target === 'project') && (typeof cwd !== 'string' || cwd === '')) {
      return { ok: false, message: MSG.needsCwd(target), target }
    }
    if (target !== 'key' && (args.branch !== undefined || args.branches !== undefined)) {
      return { ok: false, message: MSG.branchOnlyKey('branch', target), target }
    }
    const resolved = resolveWriteId(args, target, trackScopeArgs(target, cwd, { forAdd: false }))
    if (!resolved.ok) {
      if (resolved.outcome) return forwardFailure(resolved.outcome, target)
      return { ok: false, message: resolved.message, target, ...(resolved.matches ? { matches: resolved.matches } : {}) }
    }
    if (target === 'key') {
      const guard = keyBranchGuard(resolved.id, args, cwd)
      if (!guard.ok) {
        if (guard.outcome) return forwardFailure(guard.outcome, target)
        return { ok: false, message: guard.message, target }
      }
    }
    return finishArchive(resolved.id, target, MSG.removedToArchive, 'memory tool: remove', args)
  }

  /** Shared tail of archive/remove. */
  function finishArchive(id, target, describe, reason = '记忆工具归档', args = {}) {
    const argv = ['archive', '--id', id, '--reason', reason, '--format', 'json']
    appendClientEventId(argv, args)
    const outcome = mem.run(argv, { timeoutMs: operationTimeout(config, 8_000) })
    const failure = forwardFailure(outcome, target)
    if (failure) {
      if (outcome.state === MEM_STATES.REFUSED && outcome.detail.includes('unit_not_found')) {
        return {
          ok: false, message: MSG.expandNotFound(id, target), target,
          ...receiptFields(outcome.payload, { success: false }),
        }
      }
      return failure
    }
    return {
      ok: true, message: describe(id), target,
      ...receiptFields(outcome.payload, { success: true }),
    }
  }

  const handlers = {
    add: addAction,
    replace: replaceAction,
    supersede: supersedeAction,
    archive: archiveAction,
    remove: removeAction,
    list: listAction,
    expand: expandAction,
  }

  return {
    name: config.toolName,
    description: MEMORY_DESC,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...MEMORY_ACTIONS], description: PARAM_DESC.action },
        target: { type: 'string', enum: [...MEMORY_TARGETS], description: PARAM_DESC.target },
        content: { type: 'string', description: PARAM_DESC.content },
        client_event_id: { type: 'string', description: PARAM_DESC.clientEventId },
        entries: {
          type: 'array',
          description: PARAM_DESC.entries,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              target: { type: 'string', enum: [...MEMORY_BATCH_TARGETS], description: PARAM_DESC.entriesTarget },
              content: { type: 'string', description: PARAM_DESC.entriesContent },
              feedback: feedbackSchema(PARAM_DESC.feedback),
            },
            required: ['target', 'content'],
          },
        },
        feedback: feedbackSchema(PARAM_DESC.feedback),
        match: { type: 'string', description: PARAM_DESC.match },
        slot: { type: 'string', description: PARAM_DESC.slot },
        id: { type: 'string', description: PARAM_DESC.entryId },
        base_revision: { type: 'string', description: PARAM_DESC.baseRevision },
        archived: { type: 'boolean', description: PARAM_DESC.archived },
        branches: { type: 'string', description: PARAM_DESC.branches },
        branch: { type: 'string', description: PARAM_DESC.branch },
        filter: { type: 'string', description: PARAM_DESC.filter },
        since: { type: 'string', description: PARAM_DESC.since },
        until: { type: 'string', description: PARAM_DESC.until },
        limit: { type: 'integer', description: PARAM_DESC.limit },
        recent: { type: 'boolean', description: PARAM_DESC.recent },
        summary: { type: 'string', description: PARAM_DESC.summary },
      },
      required: ['action', 'target'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          target: { type: 'string' },
          entries: { type: 'array', items: { type: 'string' } },
          matches: { type: 'array', items: { type: 'string' } },
          chars: { type: 'integer' },
          backup: { type: 'string' },
          total: { type: 'integer' },
          earliest: { type: 'string' },
          latest: { type: 'string' },
          replayed: { type: 'boolean' },
          receipt: {
            type: 'object',
            additionalProperties: false,
            properties: {
              receipt_id: { type: 'string' },
              server_seq: { type: 'integer' },
              stages: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  canonical_committed: { type: 'boolean' },
                  lexical_ready: { type: 'boolean' },
                  semantic_ready: { type: 'boolean' },
                  graph_ready: { type: 'boolean' },
                },
                required: ['canonical_committed', 'lexical_ready', 'semantic_ready', 'graph_ready'],
              },
              replayed: { type: 'boolean' },
              conflict: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  code: { type: 'string' },
                  current_revision: { type: 'integer' },
                  current_revision_id: { type: 'string' },
                  base_revision: { type: 'string' },
                  stored_operation: { type: 'string' },
                  submitted_operation: { type: 'string' },
                },
                required: ['code'],
              },
            },
            required: ['receipt_id', 'server_seq', 'stages', 'replayed'],
          },
          multi: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                target: { type: 'string' },
                ok: { type: 'boolean' },
                message: { type: 'string' },
              },
              required: ['target', 'ok', 'message'],
            },
          },
        },
        required: ['ok', 'message'],
      },
      render: (args, value) => [{ type: 'text', text: renderMemoryResult(args, value) }],
    },
    async execute(rawArgs, exec) {
      // Execute-time gate: the schema may already be cached in the model
      // context, so a disabled plugin must still refuse instead of writing.
      if (!isEnabled()) return outcomeOnly({ ok: false, message: MSG.disabled })
      const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {}
      const action = typeof args.action === 'string' ? args.action : ''
      const target = typeof args.target === 'string' ? args.target : ''
      const isEntriesAdd = action === 'add' && Array.isArray(args.entries) && args.entries.length > 0
      if (!MEMORY_ACTIONS.includes(action)) {
        return outcomeOnly(refused(MSG.unknownAction(action), target))
      }
      if (!isEntriesAdd && !MEMORY_TARGETS.includes(target)) {
        return outcomeOnly({
          ok: false,
          message: target === '' ? MSG.missingTarget : MSG.unknownTarget(target),
          ...(target === '' ? {} : { target }),
        })
      }
      let result
      try {
        result = await handlers[action](args, exec)
      } catch (error) {
        // A host tool must never throw: an uncaught exception becomes an opaque
        // tool failure and the caller cannot tell "not written" from "unknown".
        result = { ok: false, message: MSG.writeError(error?.message ?? String(error)), target }
      }
      return outcomeOnly(result)
    },
  }
}
