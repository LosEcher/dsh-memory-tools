#!/usr/bin/env node
/**
 * Manual end-to-end demo — the shortest honest answer to "does the write side
 * actually work?".
 *
 *   node scripts/demo.mjs          # temp ledger, printed transcript
 *   node scripts/demo.mjs --keep   # same, but keep the ledger and print its path
 *
 * It runs the REAL los-memory CLI (subprocess) with MEMORY_SERVICE_DB pinned to
 * a throwaway file, so the default service ledger is never touched. Every step
 * prints the tool's own ok/message, i.e. what an agent would actually see.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createMemClient } from '../lib/mem-cli.js'
import { memoryToolDefinition } from '../lib/memory-tool.js'

const keep = process.argv.includes('--keep')
const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-tools-demo-'))
const env = { ...process.env, MEMORY_SERVICE_DB: join(dir, 'ledger.db') }
const config = resolveConfig({ losMemoryRepo: join(process.env.HOME ?? '', 'syncfolder', 'project', 'los-memory') })
const tool = memoryToolDefinition(null, config, { mem: createMemClient(config, { env }) })
const exec = { agent: { session: { id: 'demo', header: { cwd: process.cwd() } } } }

const show = async (label, args) => {
  const result = await tool.execute(args, exec)
  console.log(`\n### ${label}`)
  console.log(`ok=${result.ok}`)
  console.log(result.message)
  if (result.entries?.length) result.entries.forEach((entry, index) => console.log(`  ${index + 1}. ${entry}`))
  return result
}

console.log(`repo   ${config.losMemoryRepo}`)
console.log(`ledger ${env.MEMORY_SERVICE_DB}`)
console.log(`tool   ${tool.name}`)

// 最容易误读的一条先演：账本文件还不存在时，list 是「判不了」而不是「0 条」。
await show('1) 全新账本（文件还不存在）上 list ⇒ 判不了，并给出原因', { action: 'list', target: 'memory' })

await show('2) add → memory 轨', { action: 'add', target: 'memory', content: 'dsfolder 的网关端口是 8080' })
const listed = await show('3) list → memory 轨（摘要：[id] 摘要）', { action: 'list', target: 'memory' })
const id = /^\[(unit_[0-9a-f]{12})\]/.exec(listed.entries?.[0] ?? '')?.[1]
await show(`4) expand → id=${id ?? '(未取到 id)'}（全文）`, { action: 'expand', target: 'memory', id })
await show('5) entries 传给 memory 轨 ⇒ 明确报错', {
  action: 'add',
  target: 'memory',
  entries: [{ target: 'daily', content: 'x' }],
})

if (keep) console.log(`\nkept ledger dir: ${dir}`)
else rmSync(dir, { recursive: true, force: true })
