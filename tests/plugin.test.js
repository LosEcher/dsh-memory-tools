/**
 * Registration contract: one tool, name from config, disposed on unload,
 * fail-closed config errors surfaced at load time.
 *
 * The "exactly one registration" assertion is the mechanical half of the P5
 * cutover requirement: after the atomic batch, the host must see `memory`
 * registered once — a duplicate name breaks the tool registry.
 */

import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import test from 'node:test'
import { TOOL_NAMES, inject, name, apply } from '../lib/index.js'
import { fakeCtx, tempDir, dropDir } from './helpers.js'

test('插件元信息：名字与注入面最小化（只 inject tools）', () => {
  assert.equal(name, 'dsh-memory-tools')
  assert.deepEqual(inject, ['tools'])
  assert.deepEqual(TOOL_NAMES, ['memory', 'memory_bundle'])
})

test('默认装配：注册且只注册一个 memory 工具，注册包在 ctx.effect 里', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  const result = apply(ctx, { losMemoryRepo: dir })
  assert.deepEqual(ctx.registeredNames(), ['memory', 'memory_bundle'])
  assert.deepEqual(result.tools, ['memory', 'memory_bundle'])
  assert.equal(ctx.effectLabels().length, 2)
  assert.match(ctx.effectLabels()[0], /memory tool/)
  assert.match(ctx.effectLabels()[1], /memory_bundle tool/)
  const definitions = ctx.registered()
  assert.deepEqual(definitions.map((d) => d.name), ['memory', 'memory_bundle'])
  for (const definition of definitions) assert.equal(typeof definition.execute, 'function')
  assert.equal(result.config.toolName, 'memory')
})

test('卸载即注销：unload 后工具不再注册（切换期"旧工具还在"的判据）', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  apply(ctx, { losMemoryRepo: dir })
  assert.deepEqual(ctx.registeredNames(), ['memory', 'memory_bundle'])
  ctx.unload()
  assert.deepEqual(ctx.registeredNames(), [])
})

test('enabled:false ⇒ 一个工具都不注册，但配置仍然合法解析', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  const result = apply(ctx, { losMemoryRepo: dir, enabled: false })
  assert.deepEqual(ctx.registeredNames(), [])
  assert.deepEqual(result.tools, [])
  assert.equal(result.config.enabled, false)
})

test('toolName 可配：注册名与 execute 期语义同源', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  apply(ctx, { losMemoryRepo: dir, toolName: 'memory_v2' })
  assert.deepEqual(ctx.registeredNames(), ['memory_v2', 'memory_bundle'])
})

test('未知配置键在装配期 fail-closed 且点名（不是运行时才炸）', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  assert.throws(() => apply(ctx, { losMemoryRepo: dir, memCommmand: 'python3' }), /未知配置项 "memCommmand"/)
  assert.deepEqual(ctx.registeredNames(), [], '配置错时不得留下半注册的工具')
})

test('返回的 mem client 绑定到配置的 checkout（接线可核对）', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  const result = apply(ctx, { losMemoryRepo: dir })
  assert.equal(result.mem.repo, dir)
  assert.equal(statSync(dir).isDirectory(), true)
})

test('两个 profile 行并存也不会重复注册同名工具（同一 ctx 内 register 幂等覆盖）', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const ctx = fakeCtx()
  apply(ctx, { losMemoryRepo: dir })
  apply(ctx, { losMemoryRepo: dir })
  assert.deepEqual(ctx.registeredNames(), ['memory', 'memory_bundle'], '同名工具只能有一个有效注册')
})
