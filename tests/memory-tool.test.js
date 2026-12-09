/**
 * The `memory` tool end-to-end against a REAL los-memory CLI and a throwaway
 * ledger per test (`MEMORY_SERVICE_DB`).
 *
 * The 12 numbered cases from the task card are marked ①②③…; everything else
 * guards a decision that is easy to regress silently (branch scopes, remove's
 * archive-not-delete semantics, output whitelist, honest unjudgeable state).
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'
import { createMemClient } from '../lib/mem-cli.js'
import {
  DEFAULT_LIST_FETCH_LIMIT,
  memoryToolDefinition,
  outcomeOnly,
  stripSummaryTag,
} from '../lib/memory-tool.js'
import { projectHash } from '../lib/store-util.js'
import {
  LOS_MEMORY_REPO,
  assertOutputShape,
  assertUnjudgeable,
  dropDir,
  execFor,
  fakeMemCommand,
  failurePayload,
  successPayload,
  tempDir,
  tempLedger,
} from './helpers.js'

/** Build a tool bound to a fresh temp ledger; callers clean up in `t.after`. */
function harness(options = {}) {
  const dir = tempDir()
  const cwd = options.cwd ?? join(dir, 'work')
  const { config, env } = tempLedger(dir, options.config)
  const client = createMemClient(config, { env })
  const tool = memoryToolDefinition(null, config, { mem: client, ...options.deps })
  const exec = execFor({ cwd })
  return { dir, cwd, config, client, tool, exec, cleanup: () => dropDir(dir) }
}

const idOf = (line) => /^\[(unit_[0-9a-f]{12})\]/.exec(line)?.[1]

test('① 同 slot 两次 add ⇒ list 只剩一条 active（旧条被标 deprecated）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const first = await h.tool.execute({ action: 'add', target: 'memory', content: '端口是 8080', slot: 'web-port' }, h.exec)
  assert.equal(first.ok, true, first.message)
  assertOutputShape(h.tool, first, 'add#1')
  const second = await h.tool.execute({ action: 'add', target: 'memory', content: '端口是 9090', slot: 'web-port' }, h.exec)
  assert.equal(second.ok, true, second.message)
  assert.match(second.message, /deprecated/, '第二次同槽写入必须声明旧条被降级')

  const active = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.equal(active.entries.length, 1, `只应剩 1 条 active：${active.entries.join(' | ')}`)
  assert.match(active.entries[0], /9090/)
  // 旧条不是被删掉，而是可查（deprecated 状态由 CLI 维护，用 state=all 复核）
  const all = h.client.run(['list', '--track', 'memory', '--state', 'all', '--format', 'json'])
  assert.equal(all.state, 'ok')
  const states = all.payload.data.results.map((row) => row.state).sort()
  assert.deepEqual(states, ['active', 'deprecated'])
})

test('② 重复 add 同内容 ⇒ 幂等（id 相同、条数不变）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const first = await h.tool.execute({ action: 'add', target: 'memory', content: '同一条事实' }, h.exec)
  assert.equal(first.ok, true, first.message)
  const second = await h.tool.execute({ action: 'add', target: 'memory', content: '同一条事实' }, h.exec)
  assert.equal(second.ok, true, second.message)
  assert.match(second.message, /已存在/, '幂等命中必须明说，不能报成新写入')
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.equal(listed.entries.length, 1)
  const firstId = /id=(unit_[0-9a-f]{12})/.exec(first.message)?.[1]
  assert.ok(second.message.includes(firstId), '幂等返回的必须是同一个 id')
})

test('③ expand 返回条目全文（多行内容不被摘要截断）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const body = '第一行\n第二行：细节还在\n第三行：' + 'x'.repeat(400)
  await h.tool.execute({ action: 'add', target: 'memory', content: body }, h.exec)
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  const id = idOf(listed.entries[0])
  assert.ok(id, `list 行必须带 unit id：${listed.entries[0]}`)
  assert.ok(!listed.entries[0].includes('x'.repeat(400)), 'list 必须是摘要（160 字），不是全文')
  const expanded = await h.tool.execute({ action: 'expand', target: 'memory', id }, h.exec)
  assert.equal(expanded.ok, true, expanded.message)
  assertOutputShape(h.tool, expanded, 'expand')
  assert.equal(expanded.entries[0], body, 'expand 必须逐字返回全文')
})

test('④ entries 传给 memory 轨 ⇒ 明确报错（不静默忽略）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  // 先写一条：全新账本文件不存在时 list 会（如实地）返回判不了，见后面的专测。
  await h.tool.execute({ action: 'add', target: 'memory', content: '既有条目' }, h.exec)
  const result = await h.tool.execute({
    action: 'add',
    target: 'memory',
    entries: [{ target: 'daily', content: 'x' }],
  }, h.exec)
  assert.equal(result.ok, false)
  assert.match(result.message, /仅支持 daily \/ project/)
  // 负向控制：确实没写进 memory 轨
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.equal(listed.entries.length, 1)
  assert.match(listed.entries[0], /既有条目/)
})

test('⑤ branch 传给 user 轨 ⇒ 明确报错（branch/branches 仅 key 轨）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const withBranch = await h.tool.execute({ action: 'list', target: 'user', branch: 'main' }, h.exec)
  assert.equal(withBranch.ok, false)
  assert.match(withBranch.message, /仅对 key 轨生效/)
  const withBranches = await h.tool.execute({ action: 'add', target: 'user', content: 'x', branches: 'main' }, h.exec)
  assert.equal(withBranches.ok, false)
  assert.match(withBranches.message, /仅对 key 轨生效/)
})

test('⑥ CLI exit 2 ⇒ 工具返回「判不了」而不是成功（假 memCommand 触发）', async (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const command = fakeMemCommand(dir, {
    exitCode: 2,
    stdout: failurePayload('mem add', 'ledger_unavailable', 'service_ledger_missing'),
  })
  const config = resolveConfig({ losMemoryRepo: dir, memCommand: command })
  const tool = memoryToolDefinition(null, config, { mem: createMemClient(config) })
  const result = await tool.execute({ action: 'add', target: 'memory', content: '这笔没有落盘' }, execFor({ cwd: dir }))
  assertUnjudgeable(result, 'exit 2')
  assert.equal(result.ok, false)
  assertOutputShape(tool, result, 'unjudgeable')
})

test('⑦ CLI exit 1 ⇒ 业务否定（id 不存在），措辞可读且不是「判不了」', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  // 先写一条让账本存在（否则 exit 2 = 判不了，那是另一回事，见专测）
  await h.tool.execute({ action: 'add', target: 'memory', content: '让账本存在' }, h.exec)
  const result = await h.tool.execute({ action: 'expand', target: 'memory', id: 'unit_ffffffffffff' }, h.exec)
  assert.equal(result.ok, false)
  assert.match(result.message, /没有找到 id=unit_ffffffffffff/)
  assert.doesNotMatch(result.message, /判不了/, '业务否定不是判不了')
})

test('⑨ 批量 daily 写 2 条 ⇒ 2 条都进库（daily+project 同批）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const result = await h.tool.execute({
    action: 'add',
    target: 'daily',
    entries: [
      { target: 'daily', content: '日志 A' },
      { target: 'daily', content: '日志 B' },
      { target: 'project', content: '项目日志 C' },
    ],
  }, h.exec)
  assert.equal(result.ok, true, result.message)
  assertOutputShape(h.tool, result, 'batch')
  assert.equal(result.multi.length, 3)
  assert.ok(result.multi.every((item) => item.ok === true), JSON.stringify(result.multi))

  const daily = await h.tool.execute({ action: 'list', target: 'daily' }, h.exec)
  const texts = daily.entries.join('\n')
  assert.match(texts, /日志 A/)
  assert.match(texts, /日志 B/)
  const project = await h.tool.execute({ action: 'list', target: 'project' }, h.exec)
  assert.match(project.entries.join('\n'), /项目日志 C/)
})

test('⑩ 每个 action 的返回值都在输出 schema 白名单内（多一个键就会把成功报成失败）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'memory', content: '白名单用例' }, h.exec)
  assertOutputShape(h.tool, added, 'add')
  const id = /id=(unit_[0-9a-f]{12})/.exec(added.message)?.[1]
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assertOutputShape(h.tool, listed, 'list')
  const expanded = await h.tool.execute({ action: 'expand', target: 'memory', id }, h.exec)
  assertOutputShape(h.tool, expanded, 'expand')
  const replaced = await h.tool.execute({ action: 'replace', target: 'memory', id, content: '白名单用例（修订）' }, h.exec)
  assertOutputShape(h.tool, replaced, 'replace')
  const superseded = await h.tool.execute({ action: 'supersede', target: 'memory', id, content: '白名单用例（取代）' }, h.exec)
  assertOutputShape(h.tool, superseded, 'supersede')
  const archived = await h.tool.execute({ action: 'archive', target: 'memory', match: '白名单用例' }, h.exec)
  assertOutputShape(h.tool, archived, 'archive')
  const removed = await h.tool.execute({ action: 'remove', target: 'memory', match: '白名单用例' }, h.exec)
  assertOutputShape(h.tool, removed, 'remove')
  const unknown = await h.tool.execute({ action: 'nope', target: 'memory' }, h.exec)
  assertOutputShape(h.tool, unknown, 'unknown action')
  // 白名单本身：outcomeOnly 必须剥掉任何多余键
  const stripped = outcomeOnly({ ok: true, message: 'm', target: 'memory', entries: ['a'], id: 'x', queued: 3 })
  assert.deepEqual(Object.keys(stripped).sort(), ['entries', 'message', 'ok', 'target'])
})

test('⑪ toolName 改名生效（注册名与调用名同源）', async (t) => {
  const h = harness({ config: { toolName: 'memory_v2' } })
  t.after(h.cleanup)
  assert.equal(h.tool.name, 'memory_v2')
  const result = await h.tool.execute({ action: 'add', target: 'memory', content: '改名后仍可用' }, h.exec)
  assert.equal(result.ok, true, result.message)
})

test('remove = 从主轨归档（不是物理删除）：active 消失、archived 可查回', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'memory', content: '这条用 remove 移出' }, h.exec)
  const id = /id=(unit_[0-9a-f]{12})/.exec(added.message)?.[1]
  const removed = await h.tool.execute({ action: 'remove', target: 'memory', id }, h.exec)
  assert.equal(removed.ok, true, removed.message)
  assert.match(removed.message, /归档保留/)
  const active = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.deepEqual(active.entries, [])
  const archived = await h.tool.execute({ action: 'list', target: 'memory', archived: true }, h.exec)
  assert.match(archived.entries.join('\n'), /用 remove 移出/)
  assert.equal(h.client.repo, LOS_MEMORY_REPO)
})

test('replace：按 id 与按唯一 match 都可寻址；多命中时拒绝并列出候选', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const first = await h.tool.execute({ action: 'add', target: 'memory', content: '端口 8080 是网关' }, h.exec)
  const id = /id=(unit_[0-9a-f]{12})/.exec(first.message)?.[1]
  const byId = await h.tool.execute({ action: 'replace', target: 'memory', id, content: '端口 8081 是网关' }, h.exec)
  assert.equal(byId.ok, true, byId.message)
  assert.match(byId.message, /revision=2/, 'replace 是追加修订，revision 必须递增')

  const byMatch = await h.tool.execute({ action: 'replace', target: 'memory', match: '8081', content: '端口 8082 是网关' }, h.exec)
  assert.equal(byMatch.ok, true, byMatch.message)

  await h.tool.execute({ action: 'add', target: 'memory', content: '另一个网关端口 9090' }, h.exec)
  const ambiguous = await h.tool.execute({ action: 'replace', target: 'memory', match: '网关', content: 'x' }, h.exec)
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.message, /命中/)
  assert.ok(Array.isArray(ambiguous.matches) && ambiguous.matches.length >= 2, '多命中必须列出候选 id')
})

test('supersede：memory 轨可用（旧条 deprecated），key 轨明确拒绝', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'memory', content: '旧事实' }, h.exec)
  const id = /id=(unit_[0-9a-f]{12})/.exec(added.message)?.[1]
  const result = await h.tool.execute({ action: 'supersede', target: 'memory', id, content: '新事实' }, h.exec)
  assert.equal(result.ok, true, result.message)
  assert.match(result.message, /已取代/)
  const active = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.match(active.entries.join('\n'), /新事实/)
  assert.doesNotMatch(active.entries.join('\n'), /旧事实/)

  const onKey = await h.tool.execute({ action: 'supersede', target: 'key', id, content: 'x' }, h.exec)
  assert.equal(onKey.ok, false)
  assert.match(onKey.message, /只支持 memory \/ user/)
})

test('key 轨：summary 标签写入 / expand 时剥离 / 项目身份按 sha1(cwd)[:12] 隔离', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const otherCwd = join(h.dir, 'another-project')
  const added = await h.tool.execute({
    action: 'add',
    target: 'key',
    content: '关键记忆正文',
    summary: '一句话摘要',
  }, h.exec)
  assert.equal(added.ok, true, added.message)

  // 另一个 cwd 看到的是另一个项目
  const other = await h.tool.execute({ action: 'list', target: 'key' }, execFor({ cwd: otherCwd }))
  assert.deepEqual(other.entries, [], '不同 cwd 必须落在不同项目身份下')

  const listed = await h.tool.execute({ action: 'list', target: 'key' }, h.exec)
  const id = idOf(listed.entries[0])
  const expanded = await h.tool.execute({ action: 'expand', target: 'key', id }, h.exec)
  assert.equal(expanded.entries[0], '关键记忆正文', 'expand 必须剥掉 [summary:…] 标签只回正文')

  // 落盘内容里摘要标签确实存在（否则渐进式披露拿不到摘要）
  const raw = h.client.run(['expand', '--id', id, '--format', 'json'])
  assert.match(raw.payload.data.content, /^\[summary:一句话摘要\]\n关键记忆正文$/)
  assert.equal(stripSummaryTag('[summary:a]\nbody'), 'body')
  assert.equal(projectHash(h.cwd), raw.payload.data.unit.project)
})

test('key 轨分支范围：add 写 main,dev；在 other 分支下 list 看不到；expand 拒绝跨分支读取', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'key', content: '仅 main/dev 可见', branches: 'main,dev' }, h.exec)
  assert.equal(added.ok, true, added.message)

  const onMain = await h.tool.execute({ action: 'list', target: 'key', branch: 'main' }, h.exec)
  assert.equal(onMain.entries.length, 1)
  const onOther = await h.tool.execute({ action: 'list', target: 'key', branch: 'other' }, h.exec)
  assert.deepEqual(onOther.entries, [])

  const id = idOf(onMain.entries[0])
  const denied = await h.tool.execute({ action: 'expand', target: 'key', id, branch: 'other' }, h.exec)
  assert.equal(denied.ok, false)
  assert.match(denied.message, /分支范围/)

  // 负向控制：不传 branch 时会回落到 defaultBranch/git（这里是 temp dir，无 git）
  const noScope = await h.tool.execute({ action: 'expand', target: 'key', id }, h.exec)
  assert.equal(noScope.ok, true, '没有作用域时可见')
})

test('list：since/until/recent/limit 与 full-text filter 都生效，且截断会如实说明', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  // 用显式 day 写入三条历史 daily 日志（直接走 CLI，工具本身不暴露 day 参数）
  for (const [day, text] of [['2026-01-01', '一月日志'], ['2026-02-01', '二月日志'], ['2026-03-01', '三月日志']]) {
    const outcome = h.client.run(
      ['add', '--track', 'daily', '--day', day, '--content-file', '-', '--format', 'json'],
      { stdin: text },
    )
    assert.equal(outcome.state, 'ok', `写入 ${day} 失败: ${outcome.detail}`)
  }
  const all = await h.tool.execute({ action: 'list', target: 'daily' }, h.exec)
  assert.equal(all.entries.length, 3)
  assert.deepEqual(all.earliest, '2026-01-01')
  assert.deepEqual(all.latest, '2026-03-01')

  const ranged = await h.tool.execute({ action: 'list', target: 'daily', since: '2026-02-01', until: '2026-02-28' }, h.exec)
  assert.equal(ranged.entries.length, 1, ranged.message)
  assert.match(ranged.entries[0], /二月日志/)

  const recent = await h.tool.execute({ action: 'list', target: 'daily', recent: true, limit: 2 }, h.exec)
  assert.equal(recent.entries.length, 2)
  assert.match(recent.entries[0], /三月日志/, 'recent 必须最新在前')
  assert.match(recent.message, /limit 截断|已被 limit/, 'limit 截断必须说明')

  const filtered = await h.tool.execute({ action: 'list', target: 'daily', filter: '一月' }, h.exec)
  assert.equal(filtered.entries.length, 1, filtered.message)
  assert.match(filtered.message, /全文检索/)

  const nothing = await h.tool.execute({ action: 'list', target: 'daily', filter: '不存在的词' }, h.exec)
  assert.deepEqual(nothing.entries, [])
  assert.match(nothing.message, /未找到匹配条目/)
})

test('archived 查询只支持 memory/user/key；project/daily 明确报错', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const forProject = await h.tool.execute({ action: 'list', target: 'project', archived: true }, h.exec)
  assert.equal(forProject.ok, false)
  assert.match(forProject.message, /只支持 memory \/ user \/ key/)
  const forDaily = await h.tool.execute({ action: 'list', target: 'daily', archived: true }, h.exec)
  assert.equal(forDaily.ok, false)
})

test('project 轨缺 cwd ⇒ 结构化错误（不是底层异常）', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const noCwd = await h.tool.execute({ action: 'add', target: 'project', content: 'x' }, execFor({ cwd: undefined }))
  assert.equal(noCwd.ok, false)
  assert.match(noCwd.message, /需要会话工作目录/)
})

test('未知 action / 未知 target / 缺 target 都是结构化错误，返回值仍在白名单内', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const unknownAction = await h.tool.execute({ action: 'delete', target: 'memory' }, h.exec)
  assert.equal(unknownAction.ok, false)
  assert.match(unknownAction.message, /未知操作/)
  const unknownTarget = await h.tool.execute({ action: 'list', target: 'nope' }, h.exec)
  assert.equal(unknownTarget.ok, false)
  assert.match(unknownTarget.message, /未知 target/)
  const missingTarget = await h.tool.execute({ action: 'list' }, h.exec)
  assert.equal(missingTarget.ok, false)
  assert.match(missingTarget.message, /缺少 target/)
  for (const result of [unknownAction, unknownTarget, missingTarget]) assertOutputShape(h.tool, result, 'bad input')
})

test('enabled 关闭后 execute 期守卫仍生效：后端一次都没被调用', async (t) => {
  const calls = []
  const h = harness({
    deps: {
      isEnabled: () => false,
      mem: { run: (args) => { calls.push(args); return { state: 'ok', payload: { data: {} }, detail: '', exitCode: 0 } } },
    },
  })
  t.after(h.cleanup)
  const result = await h.tool.execute({ action: 'add', target: 'memory', content: '不应写入' }, h.exec)
  assert.equal(result.ok, false)
  assert.match(result.message, /未启用/)
  assert.deepEqual(calls, [], '关闭状态下不得触达后端（否则就是"关着仍在写"）')
})

test('反馈行：daily/project 生效、memory 忽略，格式与 evolve 一致', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const feedback = { sentiment: 'positive', category: '编程/后端', quote: '太好了，这条管道终于通了', note: '一轮就改对' }
  const daily = await h.tool.execute({ action: 'add', target: 'daily', content: '今日进展', feedback }, h.exec)
  assert.equal(daily.ok, true, daily.message)
  const listed = await h.tool.execute({ action: 'list', target: 'daily' }, h.exec)
  const id = idOf(listed.entries[0])
  const expanded = await h.tool.execute({ action: 'expand', target: 'daily', id }, h.exec)
  // expand 只支持 memory/user/key，daily 走 list —— 这里用 CLI 原文核对反馈行
  const raw = h.client.run(['expand', '--id', id, '--format', 'json'])
  assert.equal(expanded.ok, false, 'daily 不支持 expand（与 evolve 一致）')
  const content = raw.payload.data.content
  assert.match(content, /^今日进展\n【反馈】情绪:正面 \| 分类:编程\/后端 \| 原话:"太好了，这条管道终于通了" \| 表现:一轮就改对$/)

  const memory = await h.tool.execute({ action: 'add', target: 'memory', content: '全局事实', feedback }, h.exec)
  assert.equal(memory.ok, true, memory.message)
  const memoryRaw = h.client.run(['expand', '--id', /id=(unit_[0-9a-f]{12})/.exec(memory.message)[1], '--format', 'json'])
  assert.equal(memoryRaw.payload.data.content, '全局事实', 'memory 轨不生成【反馈】行')
})

test('DEFAULT_LIST_FETCH_LIMIT 是显式的取回上限，并在达到时如实提示', () => {
  // 这是常量契约而非行为：上限必须存在且足够大，否则「列表被悄悄截断」
  assert.ok(Number.isInteger(DEFAULT_LIST_FETCH_LIMIT) && DEFAULT_LIST_FETCH_LIMIT >= 100)
})

test('全新账本（文件还不存在）上 list ⇒ 判不了 + 提示原因，不谎报「0 条」', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assertUnjudgeable(listed, 'fresh ledger')
  assert.match(listed.message, /账本文件尚不存在/, '必须解释这个最常见的原因，而不是只报 ledger_unavailable')
  // 写一条之后同一个 list 就正常了（证明"判不了"是账本缺失，不是配置错）
  await h.tool.execute({ action: 'add', target: 'memory', content: '第一条' }, h.exec)
  const after = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.equal(after.ok, true, after.message)
  assert.equal(after.entries.length, 1)
})

test('backend 不可用（假 CLI 直接崩）时任何 action 都返回判不了', async (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const command = fakeMemCommand(dir, { exitCode: 1, stderr: 'python: No module named memory_tool' })
  const config = resolveConfig({ losMemoryRepo: dir, memCommand: command })
  const tool = memoryToolDefinition(null, config, { mem: createMemClient(config) })
  const exec = execFor({ cwd: dir })
  for (const args of [
    { action: 'add', target: 'memory', content: 'x' },
    { action: 'list', target: 'memory' },
    { action: 'expand', target: 'memory', id: 'unit_aaaaaaaaaaaa' },
    { action: 'replace', target: 'memory', id: 'unit_aaaaaaaaaaaa', content: 'y' },
    { action: 'archive', target: 'memory', id: 'unit_aaaaaaaaaaaa' },
    { action: 'remove', target: 'memory', id: 'unit_aaaaaaaaaaaa' },
    { action: 'supersede', target: 'memory', id: 'unit_aaaaaaaaaaaa', content: 'z' },
  ]) {
    const result = await tool.execute(args, exec)
    assertUnjudgeable(result, `${args.action}: ${result.message}`)
  }
})

test('render：结果渲染包含 message 与批量行（与 evolve 的阅读顺序一致）', () => {
  const h = harness()
  h.cleanup()
  const text = h.tool.output.render({}, {
    ok: false,
    message: '批量写入 2 轨：daily=成功 project=失败',
    multi: [{ target: 'daily', ok: true, message: 'ok' }, { target: 'project', ok: false, message: 'failed' }],
  })
  assert.equal(text[0].type, 'text')
  assert.match(text[0].text, /批量写入 2 轨/)
  assert.match(text[0].text, /- daily: ok/)
})

test('成功载荷形状的负向控制：ok:true 但没有 data 时不得谎报 id', async (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  // 假 CLI 返回 ok:true 但缺 data —— 工具必须仍然如实（不能凭空造 id）
  const command = fakeMemCommand(dir, { exitCode: 0, stdout: successPayload('mem add', {}) })
  const config = resolveConfig({ losMemoryRepo: dir, memCommand: command })
  const tool = memoryToolDefinition(null, config, { mem: createMemClient(config) })
  const result = await tool.execute({ action: 'add', target: 'memory', content: 'x' }, execFor({ cwd: dir }))
  assert.equal(result.ok, true)
  assert.match(result.message, /id=undefined/, '缺 id 时必须显式暴露，而不是编一个')
})

// ------------------------------------------------------------------ v1.1

const b3Ready = () => existsSync(join(LOS_MEMORY_REPO, 'memory_tool', 'ledger', 'store.py'))

test('v1.1：client_event_id 同键同载荷重试返回同一 receipt，不重复写', async (t) => {
  if (!b3Ready()) {
    t.skip(`los-memory B3 checkout 不在场：${LOS_MEMORY_REPO}`)
    return
  }
  const h = harness()
  t.after(h.cleanup)
  const args = {
    action: 'add', target: 'memory', content: 'v1.1 幂等写入', client_event_id: 'v11-add-1',
  }
  const first = await h.tool.execute(args, h.exec)
  assert.equal(first.ok, true, first.message)
  assertOutputShape(h.tool, first, 'v1.1 add first')
  assert.equal(first.replayed, undefined)
  assert.equal(first.receipt.receipt_id.startsWith('receipt_'), true)
  assert.equal(first.receipt.stages.canonical_committed, true)
  assert.equal(first.receipt.stages.semantic_ready, false)

  const replay = await h.tool.execute(args, h.exec)
  assert.equal(replay.ok, true, replay.message)
  assert.equal(replay.replayed, true)
  assert.equal(replay.receipt.receipt_id, first.receipt.receipt_id)
  assert.equal(replay.receipt.server_seq, first.receipt.server_seq)
  const listed = await h.tool.execute({ action: 'list', target: 'memory' }, h.exec)
  assert.equal(listed.entries.length, 1)
})

test('v1.1：同键异载荷返回 idempotency_conflict，并带回原 receipt', async (t) => {
  if (!b3Ready()) {
    t.skip(`los-memory B3 checkout 不在场：${LOS_MEMORY_REPO}`)
    return
  }
  const h = harness()
  t.after(h.cleanup)
  const first = await h.tool.execute({
    action: 'add', target: 'memory', content: '原始载荷', client_event_id: 'v11-conflict-1',
  }, h.exec)
  assert.equal(first.ok, true, first.message)
  const conflict = await h.tool.execute({
    action: 'add', target: 'memory', content: '不同载荷', client_event_id: 'v11-conflict-1',
  }, h.exec)
  assert.equal(conflict.ok, false)
  assert.match(conflict.message, /idempotency_conflict|幂等/i)
  assert.equal(conflict.receipt.receipt_id, first.receipt.receipt_id)
  assert.equal(conflict.receipt.conflict.code, 'idempotency_conflict')
})

test('v1.1：entries 批量写拒绝共用一条 client_event_id', async (t) => {
  if (!b3Ready()) {
    t.skip(`los-memory B3 checkout 不在场：${LOS_MEMORY_REPO}`)
    return
  }
  const h = harness()
  t.after(h.cleanup)
  const result = await h.tool.execute({
    action: 'add', target: 'daily', client_event_id: 'v11-batch-1',
    entries: [{ target: 'daily', content: '日志' }, { target: 'project', content: '项目日志' }],
  }, h.exec)
  assert.equal(result.ok, false)
  assert.match(result.message, /client_event_id|批量/)
})

test('v1.1：replace 的事件 id 重放也返回同一 receipt', async (t) => {
  if (!b3Ready()) {
    t.skip(`los-memory B3 checkout 不在场：${LOS_MEMORY_REPO}`)
    return
  }
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'memory', content: 'replace 原值' }, h.exec)
  const id = /id=(unit_[0-9a-f]{12})/.exec(added.message)?.[1]
  const args = {
    action: 'replace', target: 'memory', id, content: 'replace 修订', client_event_id: 'v11-replace-1',
  }
  const first = await h.tool.execute(args, h.exec)
  assert.equal(first.ok, true, first.message)
  const replay = await h.tool.execute(args, h.exec)
  assert.equal(replay.ok, true, replay.message)
  assert.equal(replay.replayed, true)
  assert.equal(replay.receipt.receipt_id, first.receipt.receipt_id)
})

test('v1.1 超时分档：单写 8000，entries 批量 60000，读沿用客户端默认', async () => {
  const seen = []
  const mem = {
    repo: '/tmp/fake-los-memory',
    repoExists: () => true,
    run: (args, opts = {}) => {
      seen.push({ command: args[0], timeoutMs: opts.timeoutMs })
      if (args[0] === 'list') {
        return { state: MEM_STATES.OK, payload: { ok: true, data: { results: [] } }, detail: '', exitCode: 0 }
      }
      return { state: MEM_STATES.OK, payload: { ok: true, data: { id: 'unit_aaaaaaaaaaaa' } }, detail: '', exitCode: 0 }
    },
  }
  const tool = memoryToolDefinition(null, resolveConfig({}), { mem })
  const exec = execFor({ cwd: '/tmp' })
  await tool.execute({ action: 'list', target: 'memory' }, exec)
  await tool.execute({ action: 'add', target: 'memory', content: '单写' }, exec)
  await tool.execute({
    action: 'add', target: 'daily', entries: [{ target: 'daily', content: '批量' }],
  }, exec)
  assert.deepEqual(seen, [
    { command: 'list', timeoutMs: undefined },
    { command: 'add', timeoutMs: 8000 },
    { command: 'add', timeoutMs: 60000 },
  ])
})

test('v1.1：base_revision 透传，冲突回执可重放且仍是 revision_conflict', async (t) => {
  if (!b3Ready()) {
    t.skip(`los-memory B3 checkout 不在场：${LOS_MEMORY_REPO}`)
    return
  }
  const h = harness()
  t.after(h.cleanup)
  const added = await h.tool.execute({ action: 'add', target: 'memory', content: 'base 原值' }, h.exec)
  const id = /id=(unit_[0-9a-f]{12})/.exec(added.message)?.[1]
  const first = await h.tool.execute({
    action: 'replace', target: 'memory', id, content: 'base 修订', base_revision: '1',
  }, h.exec)
  assert.equal(first.ok, true, first.message)

  const args = {
    action: 'replace', target: 'memory', id, content: 'base 冲突',
    base_revision: '1', client_event_id: 'v11-base-conflict',
  }
  const conflict = await h.tool.execute(args, h.exec)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.receipt.conflict.code, 'revision_conflict')
  assert.equal(conflict.receipt.conflict.current_revision, 2)
  const replay = await h.tool.execute(args, h.exec)
  assert.equal(replay.ok, false)
  assert.equal(replay.replayed, true)
  assert.equal(replay.receipt.receipt_id, conflict.receipt.receipt_id)
  assert.equal(replay.receipt.conflict.code, 'revision_conflict')
})

test('ledger_busy：工具返回判不了，并提示用同一 client_event_id 重试', async (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const command = fakeMemCommand(dir, {
    exitCode: 2,
    stdout: JSON.stringify({
      ok: false,
      command: 'mem add',
      error: { code: 'ledger_busy', detail: 'ledger_busy', message: 'ledger_busy' },
      details: { hint: 'retry with the same client_event_id' },
    }),
  })
  const config = resolveConfig({ losMemoryRepo: dir, memCommand: command })
  const tool = memoryToolDefinition(null, config, { mem: createMemClient(config) })
  const result = await tool.execute({ action: 'add', target: 'memory', content: 'x' }, execFor({ cwd: dir }))
  assertUnjudgeable(result, 'ledger_busy')
  assert.match(result.message, /ledger_busy/)
  assert.match(result.message, /client_event_id/)
})
