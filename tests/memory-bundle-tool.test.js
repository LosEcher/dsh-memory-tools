/**
 * `memory_bundle`: the entry point B4 was missing.
 *
 * The assertions that matter are the refusals: a pack built from the plugin's
 * own checkout would describe the wrong project, and a pack that silently drops
 * provenance (revision/digest/generation_key) cannot be checked later.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUNDLE_HARD_CAP,
  BUNDLE_MIN_TOKENS,
  BUNDLE_TOOL_NAME,
  OMITTED_ID_LIMIT,
  memoryBundleDefinition,
  renderBundle,
  toBundleOutput,
} from '../lib/memory-bundle-tool.js'

const CWD = '/tmp/some-project'

function bundlePayload(overrides = {}) {
  return {
    data: {
      ok: true,
      project: 'abc123def456',
      branch: 'main',
      cwd: CWD,
      degraded: ['principal_not_enforced'],
      rendered: '- [unit_a] (memory r1) 第一条',
      budget: { max_tokens: 2000, effective_tokens: 2000, used_tokens: 1994, clamped: false },
      sections: { preferences: { count: 1, emitted: 1, omitted: 0 } },
      entries: [{
        unit_id: 'unit_a', section: 'preferences', track: 'user', revision: 3,
        revision_id: 'rev_1', digest: 'digest-1', summary: 's', cost_tokens: 12,
        expand: { command: 'mem expand --id unit_a' },
      }],
      omitted: { count: 2, unit_ids: ['unit_b', 'unit_c'] },
      conflicts: { open: 1, ids: ['conflict-1'] },
      invalidation: { generation_key: 'sha256:abc' },
      ...overrides,
    },
  }
}

function fakeMem(payload = bundlePayload(), state = 'ok') {
  const calls = []
  return {
    calls,
    run(argv) {
      calls.push(argv)
      return { state, payload: payload.data ? payload : undefined, detail: state === 'ok' ? null : 'boom' }
    },
  }
}

function definition(mem, extra = {}) {
  return memoryBundleDefinition(null, { enabled: true }, { mem, isEnabled: () => true, ...extra })
}

function execWith(cwd) {
  return { agent: { session: { header: cwd === undefined ? {} : { cwd } } } }
}

test('工具名固定为 memory_bundle（不参与 evolve parity 的枚举）', () => {
  assert.equal(BUNDLE_TOOL_NAME, 'memory_bundle')
})

test('正常取包：输出只含白名单字段，并带上 revision/digest/generation_key', async () => {
  const mem = fakeMem()
  const output = await definition(mem).execute({}, execWith(CWD))

  assert.equal(output.ok, true)
  assert.equal(output.project, 'abc123def456')
  assert.equal(output.branch, 'main')
  assert.equal(output.generation_key, 'sha256:abc')
  assert.deepEqual(output.entries, [{
    unit_id: 'unit_a', section: 'preferences', track: 'user',
    revision: 3, revision_id: 'rev_1', digest: 'digest-1',
  }])
  assert.equal(output.budget.used_tokens, 1994)
  assert.equal(output.omitted.count, 2)
  assert.deepEqual(output.degraded, ['principal_not_enforced'])
  assert.match(output.message, /1 条/)
  assert.deepEqual(mem.calls, [['bundle', '--cwd', CWD, '--format', 'json', '--max-tokens', '2000']])
})

test('缺会话 cwd：明确拒绝，且一次后端调用都不发（避免误取插件仓库上下文）', async () => {
  const mem = fakeMem()

  const output = await definition(mem).execute({}, execWith(undefined))

  assert.equal(output.ok, false)
  assert.match(output.message, /工作目录/)
  assert.deepEqual(mem.calls, [])
})

test('后端判不了：不抛异常，返回 ok:false 并带判不了标记', async () => {
  const mem = fakeMem(bundlePayload(), 'unjudgeable')

  const output = await definition(mem).execute({}, execWith(CWD))

  assert.equal(output.ok, false)
  assert.match(output.message, /判不了/)
})

test('后端拒绝：报拒绝原因，不伪装成空包', async () => {
  const mem = fakeMem(bundlePayload(), 'refused')

  const output = await definition(mem).execute({}, execWith(CWD))

  assert.equal(output.ok, false)
  assert.match(output.message, /打包被拒绝/)
})

test('max_tokens 被夹到账本的硬上限与下限', async () => {
  const high = fakeMem()
  await definition(high).execute({ max_tokens: 99999 }, execWith(CWD))
  assert.deepEqual(high.calls[0].slice(-2), ['--max-tokens', String(BUNDLE_HARD_CAP)])

  const low = fakeMem()
  await definition(low).execute({ max_tokens: 1 }, execWith(CWD))
  assert.deepEqual(low.calls[0].slice(-2), ['--max-tokens', String(BUNDLE_MIN_TOKENS)])
})

test('task 参与 generation_key，空串不传', async () => {
  const withTask = fakeMem()
  await definition(withTask).execute({ task: '  B6 采集  ' }, execWith(CWD))
  assert.deepEqual(withTask.calls[0].slice(-2), ['--task', 'B6 采集'])

  const blank = fakeMem()
  await definition(blank).execute({ task: '   ' }, execWith(CWD))
  assert.equal(blank.calls[0].includes('--task'), false)
})

test('enabled=false：执行期也拒绝（schema 可能已被缓存在模型上下文里）', async () => {
  const mem = fakeMem()
  const disabled = memoryBundleDefinition(null, { enabled: false }, { mem, isEnabled: () => false })

  const output = await disabled.execute({}, execWith(CWD))

  assert.equal(output.ok, false)
  assert.deepEqual(mem.calls, [])
})

test('被省略的 id 列表有上限，并标出 truncated', () => {
  const ids = Array.from({ length: 40 }, (_, index) => `unit_${index}`)
  const output = toBundleOutput({ ...bundlePayload().data, omitted: { count: 40, unit_ids: ids } })

  assert.equal(output.omitted.count, 40)
  assert.equal(output.omitted.unit_ids.length, OMITTED_ID_LIMIT)
  assert.equal(output.omitted.truncated, true)
})

test('未知字段被丢弃（输出 schema 是白名单，不是黑名单）', () => {
  const output = toBundleOutput({ ...bundlePayload().data, surprise: 'leak' })

  assert.equal('surprise' in output, false)
})

test('渲染头包含 generation_key 与省略数，空包也不崩', () => {
  const output = toBundleOutput(bundlePayload().data)
  const text = renderBundle(output)
  assert.match(text, /sha256:abc/)
  assert.match(text, /省略 2/)
  assert.match(text, /第一条/)

  assert.match(renderBundle({ ok: false, message: '判不了' }), /未取得/)
})
