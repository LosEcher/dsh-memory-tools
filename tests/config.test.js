/**
 * Config resolution: defaults, fail-closed unknown keys (named), typing,
 * timeout bounds, and the `~`-expansion trap.
 */

import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_MEM_COMMAND,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOOL_NAME,
  DEFAULTS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  expandHome,
  resolveConfig,
} from '../lib/config.js'
import { tempDir } from './helpers.js'

test('默认配置：6 个键，toolName=memory（与 evolve 同名），CLI 前缀与超时取默认', () => {
  const config = resolveConfig()
  assert.equal(config.enabled, true)
  assert.equal(config.toolName, DEFAULT_TOOL_NAME)
  assert.equal(config.toolName, 'memory')
  assert.equal(config.memCommand, DEFAULT_MEM_COMMAND)
  assert.equal(config.memCommand, 'python3 -m memory_tool mem')
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(config.defaultBranch, null)
  assert.equal(config.losMemoryRepo, resolve(join(homedir(), 'syncfolder', 'project', 'los-memory')))
})

test('未知配置键必须抛错且消息里点名该键（负向控制）', () => {
  assert.throws(
    () => resolveConfig({ losMemoryRepos: '/tmp/x' }), // typo: plural
    (error) => {
      assert.match(error.message, /未知配置项/)
      assert.match(error.message, /losMemoryRepos/)
      return true
    },
  )
})

test('未知配置键：拼错的 taolName 同样被点名', () => {
  assert.throws(() => resolveConfig({ taolName: 'mem' }), /taolName/)
})

test('布尔/字符串/整数类型错误都必须抛错', () => {
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /enabled 必须是布尔值/)
  assert.throws(() => resolveConfig({ memCommand: '' }), /memCommand 必须是非空字符串/)
  assert.throws(() => resolveConfig({ toolName: 42 }), /toolName 必须是非空字符串/)
  assert.throws(() => resolveConfig({ timeoutMs: '5000' }), /timeoutMs 必须是整数毫秒/)
})

test('toolName 必须是标识符（否则注册会炸在更晚的地方）', () => {
  assert.throws(() => resolveConfig({ toolName: 'mem ory' }), /toolName "mem ory" 不合法/)
  assert.equal(resolveConfig({ toolName: 'memory_v2' }).toolName, 'memory_v2')
})

test('timeoutMs 有上下界（0 与 5 分钟都是配置 bug，不是偏好）', () => {
  assert.throws(() => resolveConfig({ timeoutMs: MIN_TIMEOUT_MS - 1 }), /timeoutMs 必须在/)
  assert.throws(() => resolveConfig({ timeoutMs: MAX_TIMEOUT_MS + 1 }), /timeoutMs 必须在/)
  assert.equal(resolveConfig({ timeoutMs: MIN_TIMEOUT_MS }).timeoutMs, MIN_TIMEOUT_MS)
})

test('~ 展开发生在 resolve 之前（否则会造出一个字面 "~" 目录）', () => {
  assert.equal(expandHome('~/syncfolder'), join(homedir(), 'syncfolder'))
  assert.equal(expandHome('~'), homedir())
  assert.equal(expandHome('/abs/path'), '/abs/path')
  const config = resolveConfig({ losMemoryRepo: '~/syncfolder/project/los-memory' })
  assert.ok(config.losMemoryRepo.startsWith('/'), 'losMemoryRepo 必须是绝对路径')
  assert.ok(!config.losMemoryRepo.includes('~'), '不得留下字面 ~')
})

test('相对路径被 resolve 到绝对路径；memCommand 只去首尾空白（引号内的空白必须保留）', async () => {
  const dir = tempDir()
  const config = resolveConfig({ losMemoryRepo: `${dir}/repo`, memCommand: '  python3   -m  memory_tool   mem ' })
  assert.equal(config.losMemoryRepo, resolve(dir, 'repo'))
  assert.equal(config.memCommand, 'python3   -m  memory_tool   mem')
  const { splitCommand } = await import('../lib/mem-cli.js')
  assert.deepEqual(splitCommand(config.memCommand), ['python3', '-m', 'memory_tool', 'mem'])
})

test('非对象配置必须抛错', () => {
  assert.throws(() => resolveConfig(null), /配置必须是对象/)
  assert.throws(() => resolveConfig([]), /配置必须是对象/)
})

test('DEFAULTS 键集与 README 声明的配置面一致（六个键，不多不少）', () => {
  assert.deepEqual(Object.keys(DEFAULTS).sort(), [
    'defaultBranch',
    'enabled',
    'losMemoryRepo',
    'memCommand',
    'timeoutMs',
    'toolName',
  ])
})
