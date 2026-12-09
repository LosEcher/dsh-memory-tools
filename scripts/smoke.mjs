#!/usr/bin/env node
/**
 * Smoke test — the whole write/read chain against a THROWAWAY ledger.
 *
 *   node scripts/smoke.mjs            # real CLI, temp DB (default)
 *   node scripts/smoke.mjs --keep     # keep the temp dir and print its path
 *
 * What it proves (and nothing more): the plugin's tool definition can be
 * called for add → list → expand through the REAL los-memory CLI, and the
 * three-state boundary reports what happened. It never touches the default
 * service ledger: MEMORY_SERVICE_DB is pinned to a temp file for the whole run.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createMemClient } from '../lib/mem-cli.js'
import { memoryToolDefinition } from '../lib/memory-tool.js'
import { memoryBundleDefinition } from '../lib/memory-bundle-tool.js'

const keep = process.argv.includes('--keep')
const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-tools-smoke-'))
const env = { ...process.env, MEMORY_SERVICE_DB: join(dir, 'smoke.db') }
const config = resolveConfig({
  losMemoryRepo: process.env.LOS_MEMORY_TEST_REPO
    || join(process.env.HOME ?? '', 'syncfolder', 'project', 'los-memory'),
})
const mem = createMemClient(config, { env })
const tool = memoryToolDefinition(null, config, { mem })
const exec = { agent: { session: { id: 'smoke', header: { cwd: process.cwd() } } } }

let failures = 0
const check = (label, condition, extra = '') => {
  const verdict = condition ? 'ok  ' : 'FAIL'
  if (!condition) failures += 1
  console.log(`${verdict} ${label}${extra ? ` — ${extra}` : ''}`)
}

console.log(`repo   ${config.losMemoryRepo}`)
console.log(`ledger ${env.MEMORY_SERVICE_DB}`)
console.log(`tool   ${tool.name}\n`)

const added = await tool.execute({ action: 'add', target: 'memory', content: 'smoke: 后端端口是 8080' }, exec)
check('add memory → ok', added.ok === true, added.message)

const listed = await tool.execute({ action: 'list', target: 'memory' }, exec)
check('list memory → 1 entry', listed.ok === true && listed.entries?.length === 1, listed.message)
check('list line is [id] excerpt', /^\[unit_[0-9a-f]{12}\] /.test(listed.entries?.[0] ?? ''), listed.entries?.[0])

const id = /^\[(unit_[0-9a-f]{12})\]/.exec(listed.entries?.[0] ?? '')?.[1]
const expanded = await tool.execute({ action: 'expand', target: 'memory', id }, exec)
check('expand returns the full text', expanded.ok === true && expanded.entries?.[0] === 'smoke: 后端端口是 8080', expanded.entries?.[0])

const slotted = await tool.execute({ action: 'add', target: 'memory', content: 'smoke: 端口是 9090', slot: 'smoke-port' }, exec)
check('add with slot → ok', slotted.ok === true, slotted.message)
const slotList = await tool.execute({ action: 'list', target: 'memory', filter: 'smoke:' }, exec)
check('filter finds both entries (full-text)', slotList.ok === true && slotList.entries?.length === 2, slotList.message)

const daily = await tool.execute({
  action: 'add',
  target: 'daily',
  entries: [
    { target: 'daily', content: 'smoke: 今日日志 A' },
    { target: 'project', content: 'smoke: 项目日志 B' },
  ],
}, exec)
check('batch add (daily + project) → ok', daily.ok === true, daily.message)

const badBatch = await tool.execute({ action: 'add', target: 'memory', entries: [{ target: 'daily', content: 'x' }] }, exec)
check('entries on memory track → refused with a named reason', badBatch.ok === false && /仅支持 daily/.test(badBatch.message), badBatch.message)

const badBranch = await tool.execute({ action: 'list', target: 'user', branch: 'main' }, exec)
check('branch on user track → refused with a named reason', badBranch.ok === false && /仅对 key 轨生效/.test(badBranch.message), badBranch.message)

const removed = await tool.execute({ action: 'remove', target: 'memory', id }, exec)
check('remove → archive (not hard delete)', removed.ok === true, removed.message)
const afterRemove = await tool.execute({ action: 'list', target: 'memory' }, exec)
check('removed entry left the main track', !JSON.stringify(afterRemove.entries ?? []).includes(id), afterRemove.message)
const archived = await tool.execute({ action: 'list', target: 'memory', archived: true }, exec)
check('archived entry is still readable', JSON.stringify(archived.entries ?? []).includes(id), archived.message)

// --- memory_bundle: the second tool, on the same temp ledger ---------------
const bundleTool = memoryBundleDefinition(null, config, { mem })
const pack = await bundleTool.execute({ max_tokens: 200 }, exec)
check('bundle → ok, bounded by the budget', pack.ok === true && pack.budget.used_tokens <= pack.budget.effective_tokens, pack.message)
check('bundle entries carry provenance', (pack.entries ?? []).length > 0 &&
  (pack.entries ?? []).every((entry) => entry.unit_id && entry.revision_id && entry.digest))
check('bundle exposes generation_key and omission count',
  typeof pack.generation_key === 'string' && pack.generation_key !== '' && typeof pack.omitted.count === 'number')

const noCwd = await bundleTool.execute({}, { agent: { session: { header: {} } } })
check('bundle without cwd → refused (never packs the plugin checkout)',
  noCwd.ok === false && /工作目录/.test(noCwd.message), noCwd.message)

// Negative control for the boundary: a CLI that exits 2 must never read as ok.
const broken = memoryToolDefinition(null, config, {
  mem: { run: () => ({ state: 'unjudgeable', payload: null, detail: 'ledger_unavailable', exitCode: 2 }) },
})
const broke = await broken.execute({ action: 'add', target: 'memory', content: 'x' }, exec)
check('backend exit 2 → 判不了, not success', broke.ok === false && /判不了/.test(broke.message), broke.message)

console.log(`\n${failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`}`)
if (keep) console.log(`kept: ${dir}`)
else rmSync(dir, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
