/**
 * The backend boundary: three-state classification + the real client.
 *
 * Every "unjudgeable" case here has a twin in production: a wrong cwd (python
 * exits 1 with "No module named memory_tool"), a hung ledger (timeout), a
 * missing checkout (ENOENT), a ledger locked by another writer (exit 2). The
 * one shape that must NEVER be produced is "success without a parsed ok:true".
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'
import {
  MAX_OUTPUT_BYTES,
  MEM_STATES,
  classify,
  createMemClient,
  detailOf,
  parsePayload,
  splitCommand,
} from '../lib/mem-cli.js'
import {
  failurePayload,
  fakeMemCommand,
  successPayload,
  tempDir,
  tempLedger,
} from './helpers.js'

test('splitCommand：按空白切分，空命令抛错（不支持引号/shell 语法，文档已声明）', () => {
  assert.deepEqual(splitCommand('python3 -m memory_tool mem'), ['python3', '-m', 'memory_tool', 'mem'])
  assert.deepEqual(splitCommand('  /usr/bin/python3   -m  x '), ['/usr/bin/python3', '-m', 'x'])
  assert.throws(() => splitCommand('   '), /memCommand 为空/)
})

test('parsePayload：非 JSON / 空 / 数组都必须判为不可解析', () => {
  assert.equal(parsePayload('').ok, false)
  assert.equal(parsePayload('Traceback (most recent call last):').ok, false)
  assert.equal(parsePayload('[1,2,3]').ok, false)
  assert.equal(parsePayload('null').ok, false)
  assert.equal(parsePayload('{"ok":true}').ok, true)
})

test('detailOf：从 error 信封拼出 short detail，坏信封返回空串', () => {
  const payload = JSON.parse(failurePayload('mem expand', 'ledger_refused', 'unit_not_found'))
  assert.equal(detailOf(payload), 'ledger_refused/unit_not_found')
  assert.equal(detailOf(null), '')
  assert.equal(detailOf({ error: 'x' }), '')
})

test('classify：exit 0 + ok:true → ok', () => {
  const verdict = classify({
    exitCode: 0,
    stdout: successPayload('mem add', { id: 'unit_aaaaaaaaaaaa', created: true }),
  })
  assert.equal(verdict.state, MEM_STATES.OK)
  assert.equal(verdict.payload.data.id, 'unit_aaaaaaaaaaaa')
})

test('负向控制：exit 0 但没有可解析输出 → 判不了（绝不当成功）', () => {
  const verdict = classify({ exitCode: 0, stdout: 'partial garbage' })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
  assert.match(verdict.detail, /mem_output_unparsable/)
})

test('负向控制：exit 0 但 payload.ok !== true → 判不了', () => {
  const verdict = classify({ exitCode: 0, stdout: failurePayload('mem add', 'weird') })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
  assert.match(verdict.detail, /mem_payload_not_ok/)
})

test('exit 1 + JSON ok:false → 真否定（业务拒绝），detail 可读', () => {
  const verdict = classify({
    exitCode: 1,
    stdout: failurePayload('mem expand', 'ledger_refused', 'unit_not_found'),
  })
  assert.equal(verdict.state, MEM_STATES.REFUSED)
  assert.match(verdict.detail, /unit_not_found/)
})

test('负向控制：exit 1 但没有 JSON（python 缺模块/参数错）→ 判不了，不是业务否定', () => {
  const verdict = classify({
    exitCode: 1,
    stdout: '',
    stderr: 'No module named memory_tool',
  })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
  assert.match(verdict.detail, /mem_command_failed\(exit=1\)/)
})

test('exit 2（账本不可用）→ 判不了', () => {
  const verdict = classify({
    exitCode: 2,
    stdout: failurePayload('mem list', 'ledger_unavailable', 'service_ledger_missing'),
  })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
  assert.match(verdict.detail, /mem_backend_unavailable\(exit=2/)
})

test('exit 1 但 payload 自称 ok:true（自相矛盾）→ 判不了，不采信任何一侧', () => {
  const verdict = classify({ exitCode: 1, stdout: successPayload('mem add', {}) })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
})

test('spawn 失败：ENOENT / ETIMEDOUT 都必须判不了', () => {
  const enoent = classify({ exitCode: null, stdout: '', spawnError: Object.assign(new Error('x'), { code: 'ENOENT' }) })
  assert.equal(enoent.state, MEM_STATES.UNJUDGEABLE)
  assert.match(enoent.detail, /mem_spawn_failed\(ENOENT\)/)
  const timedOut = classify({ exitCode: null, stdout: '', spawnError: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) })
  assert.equal(timedOut.state, MEM_STATES.UNJUDGEABLE)
  assert.match(timedOut.detail, /mem_timeout/)
})

test('client 预检：checkout 目录不存在 → 判不了，且不启动子进程（detail 点名路径）', () => {
  const dir = tempDir()
  const { config } = tempLedger(dir, { losMemoryRepo: `${dir}/does-not-exist` })
  let spawned = false
  const client = createMemClient(config, {
    env: { MEMORY_SERVICE_DB: `${dir}/ledger.db` },
    spawn: () => { spawned = true; return { status: 0, stdout: '{}' } },
  })
  const outcome = client.run(['list', '--track', 'memory'])
  assert.equal(outcome.state, MEM_STATES.UNJUDGEABLE)
  assert.match(outcome.detail, /los_memory_repo_missing/)
  assert.equal(spawned, false, '预检失败时不得启动子进程')
})

test('client：真实子进程 exit 2 → 判不了（负向控制，用假 CLI 触发）', () => {
  const dir = tempDir()
  const command = fakeMemCommand(dir, {
    exitCode: 2,
    stdout: failurePayload('mem add', 'ledger_unavailable', 'service_ledger_missing'),
  })
  const { config } = tempLedger(dir, { losMemoryRepo: dir, memCommand: command })
  const client = createMemClient(config)
  const outcome = client.run(['add', '--track', 'memory'])
  assert.equal(outcome.state, MEM_STATES.UNJUDGEABLE)
  assert.equal(outcome.exitCode, 2)
})

test('client：真实子进程 exit 1 + 无 JSON → 判不了（不是"没找到条目"）', () => {
  const dir = tempDir()
  const command = fakeMemCommand(dir, { exitCode: 1, stderr: 'No module named memory_tool' })
  const { config } = tempLedger(dir, { losMemoryRepo: dir, memCommand: command })
  const outcome = createMemClient(config).run(['expand', '--id', 'unit_x'])
  assert.equal(outcome.state, MEM_STATES.UNJUDGEABLE)
  assert.match(outcome.detail, /mem_command_failed/)
})

test('client：真实子进程 exit 1 + JSON → 真否定', () => {
  const dir = tempDir()
  const command = fakeMemCommand(dir, {
    exitCode: 1,
    stdout: failurePayload('mem expand', 'ledger_refused', 'unit_not_found'),
  })
  const { config } = tempLedger(dir, { losMemoryRepo: dir, memCommand: command })
  const outcome = createMemClient(config).run(['expand', '--id', 'unit_missing'])
  assert.equal(outcome.state, MEM_STATES.REFUSED)
})

test('client：超时 → 判不了（timeoutMs 真的会杀掉挂住的子进程）', () => {
  const dir = tempDir()
  const command = fakeMemCommand(dir, { exitCode: 0, stdout: successPayload('mem list', {}), sleepMs: 5000 })
  const { config } = tempLedger(dir, { losMemoryRepo: dir, memCommand: command, timeoutMs: 150 })
  const started = Date.now()
  const outcome = createMemClient(config).run(['list', '--track', 'memory'])
  const elapsed = Date.now() - started
  assert.equal(outcome.state, MEM_STATES.UNJUDGEABLE)
  assert.match(outcome.detail, /mem_timeout/)
  assert.ok(elapsed < 4000, `超时必须生效（实际 ${elapsed}ms）`)
})

test('client：输出上限显式设置（spawnSync 默认 1 MiB 会把大 list 变成 ENOBUFS 空读）', () => {
  assert.ok(MAX_OUTPUT_BYTES >= 4 * 1024 * 1024, 'maxBuffer 必须明显高于 1 MiB 默认值')
})

test('client：stdin 传正文（长内容不进 argv，规避 argv 长度与转义问题）', () => {
  const dir = tempDir()
  // 假 CLI 把 stdin 原样回显到成功载荷里
  const file = `${dir}/echo-mem.mjs`
  const body = [
    "let input = ''",
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', (chunk) => { input += chunk })",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ ok: true, command: 'mem add', data: { echo: input } }))",
    '})',
    '',
  ].join('\n')
  writeFileSync(file, body, 'utf8')
  const { config } = tempLedger(dir, { losMemoryRepo: dir, memCommand: `"${process.execPath}" "${file}"` })
  const longContent = `${'x'.repeat(5000)}\n第二行`
  const outcome = createMemClient(config).run(['add', '--track', 'memory', '--content-file', '-'], { stdin: longContent })
  assert.equal(outcome.state, MEM_STATES.OK)
  assert.equal(outcome.payload.data.echo.trimEnd(), longContent)
})

test('classify：exit 2 + ledger_busy 是 typed 的判不了（可重试）', () => {
  const verdict = classify({
    exitCode: 2,
    stdout: failurePayload('mem add', 'ledger_busy', 'ledger_busy'),
  })
  assert.equal(verdict.state, MEM_STATES.UNJUDGEABLE)
  assert.equal(verdict.detail, 'ledger_busy')
  assert.equal(verdict.payload.error.code, 'ledger_busy')
})

test('client：busy 默认 5000，批量调用可覆盖为 30000', () => {
  const dir = tempDir()
  const seen = []
  const config = resolveConfig({ losMemoryRepo: dir })
  const client = createMemClient(config, {
    env: { MEMORY_SERVICE_DB: `${dir}/ledger.db` },
    spawn: (executable, args, options) => {
      seen.push(options.env.MEMORY_SERVICE_BUSY_MS)
      return { status: 0, stdout: successPayload('mem add', { id: 'unit_aaaaaaaaaaaa' }) }
    },
  })
  client.run(['add', '--track', 'memory'])
  client.run(['add', '--track', 'daily'], { env: { MEMORY_SERVICE_BUSY_MS: '30000' } })
  assert.deepEqual(seen, ['5000', '30000'])
})
