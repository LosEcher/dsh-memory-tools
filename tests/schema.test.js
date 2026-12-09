/**
 * Schema contract tests.
 *
 * Two layers, and both are needed:
 *   1. **Frozen fixture** (hermetic, always runs): the contract captured from
 *      dsh-memory-evolve's source at cutover time. A change to our schema fails
 *      here without needing an evolve checkout.
 *   2. **Live parity** (runs when evolve is present): re-derives the contract
 *      from evolve's current source, so an evolve-side change also fails here.
 *      When evolve is absent the test is SKIPPED — explicitly, never silently
 *      passed (a gate that cannot read its input has judged nothing).
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MEMORY_ACTIONS, MEMORY_TARGETS, memoryToolDefinition } from '../lib/memory-tool.js'
import { resolveConfig } from '../lib/config.js'
import { ownContract } from '../scripts/parity-check.mjs'
import { compareAt, diffContracts } from '../scripts/parity-check.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const FIXTURE = join(PLUGIN_ROOT, 'tests', 'fixtures', 'memory-schema.json')
const EVOLVE_INDEX = resolve(PLUGIN_ROOT, '..', 'dsh-memory-evolve', 'lib', 'index.js')

const tool = () => memoryToolDefinition(null, resolveConfig({}), { mem: { run: () => ({ state: 'unjudgeable' }) } })

test('冻结契约：本插件的 schema 与 tests/fixtures/memory-schema.json 逐键一致', () => {
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const { equal, lines } = diffContracts(expected, ownContract())
  assert.ok(equal, `与冻结契约不一致：\n${lines.join('\n')}`)
})

test('live parity：evolve 源码在场时必须逐键一致（不在场则显式 skip，不当通过）', (t) => {
  if (!existsSync(EVOLVE_INDEX)) {
    t.skip(`evolve 源码不在场：${EVOLVE_INDEX}`)
    return
  }
  const verdict = compareAt(EVOLVE_INDEX)
  assert.equal(verdict.code, 0, `live parity 失败：\n${verdict.lines.join('\n')}`)
})

test('参数键集与任务卡一致（含 evolve 有、卡片漏写的 match）', () => {
  const props = Object.keys(tool().parameters.properties).sort()
  assert.deepEqual(props, [
    'action', 'archived', 'base_revision', 'branch', 'branches', 'client_event_id', 'content', 'entries', 'feedback',
    'filter', 'id', 'limit', 'match', 'recent', 'since', 'slot', 'summary',
    'target', 'until',
  ])
})

test('枚举与常量同源：action 7 个、target 5 个，schema 直接取常量而非另写一份', () => {
  const definition = tool()
  assert.deepEqual(definition.parameters.properties.action.enum, [...MEMORY_ACTIONS])
  assert.deepEqual(definition.parameters.properties.target.enum, [...MEMORY_TARGETS])
  assert.deepEqual([...MEMORY_ACTIONS], ['add', 'replace', 'remove', 'archive', 'list', 'expand', 'supersede'])
  assert.deepEqual([...MEMORY_TARGETS], ['memory', 'user', 'project', 'key', 'daily'])
})

test('output schema 是封闭白名单，required 为 ok+message', () => {
  const schema = tool().output.schema
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required, ['ok', 'message'])
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'backup', 'chars', 'earliest', 'entries', 'latest', 'matches',
    'message', 'multi', 'ok', 'receipt', 'replayed', 'target', 'total',
  ])
})

test('nested 对象也都封闭：entries[] 项、feedback、multi[] 项', () => {
  const props = tool().parameters.properties
  assert.equal(props.entries.items.additionalProperties, false)
  assert.equal(props.entries.items.properties.feedback.additionalProperties, false)
  assert.equal(props.feedback.additionalProperties, false)
  const output = tool().output.schema.properties
  assert.equal(output.multi.items.additionalProperties, false)
  assert.equal(output.receipt.additionalProperties, false)
  assert.equal(output.receipt.properties.stages.additionalProperties, false)
  assert.equal(output.receipt.properties.conflict.additionalProperties, false)
})

test('feedback.sentiment 是枚举且为必填（正负两态，不能靠自由文本猜）', () => {
  const props = tool().parameters.properties
  assert.deepEqual(props.feedback.properties.sentiment.enum, ['positive', 'negative'])
  assert.deepEqual(props.feedback.required, ['sentiment'])
  assert.deepEqual(props.entries.items.required, ['target', 'content'])
})

test('tool description 明确写出与 evolve 不同的两处语义（key 直写 / remove 归档）', () => {
  const description = tool().description
  assert.match(description, /los-memory|账本/, '必须说明后端是 los-memory 账本')
  assert.match(description, /归档保留，不物理删除/, 'remove 的语义变化必须在工具描述里可见')
  assert.match(description, /判不了（memory backend unavailable）/, '失败语义必须写进工具描述（模型据此判断是否重试）')
})

test('fixture 与 tool 的 schema 键序无关（比较的是集合，不是文本）', () => {
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const actual = ownContract()
  // 打乱顺序后再比较，证明 diffContracts 不看顺序
  const shuffled = structuredClone(actual)
  shuffled.input.properties = [...shuffled.input.properties].reverse()
  assert.ok(diffContracts(expected, shuffled).equal)
})
