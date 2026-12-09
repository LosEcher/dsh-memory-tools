#!/usr/bin/env node
/**
 * Schema parity gate: re-derive dsh-memory-evolve's `memory` tool contract from
 * ITS SOURCE and diff it against this plugin's definition.
 *
 * Why parse the source instead of comparing against a hand-written list: a
 * hand-written "expected schema" is the same author's memory of the contract,
 * so it agrees with whatever drift was introduced. Reading evolve's
 * `memoryTool()` parameters/output blocks is the only comparison that fails
 * when evolve changes — which is exactly the event that must stop the cutover.
 *
 *   node scripts/parity-check.mjs                 # compare against the frozen fixture (exit 0/1/2)
 *   node scripts/parity-check.mjs --from-source   # re-derive from an evolve checkout (dev only)
 *   node scripts/parity-check.mjs --write         # refresh the frozen fixture from source
 *   node scripts/parity-check.mjs --evolve <path> # another evolve checkout (implies --from-source)
 *
 * Exit codes: 0 = identical, 1 = real difference (printed), 2 = 判不了 (evolve
 * source missing/unparsable). 2 is NOT success — a gate that cannot read its
 * input has judged nothing.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveConfig } from '../lib/config.js'
import { memoryToolDefinition } from '../lib/memory-tool.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(HERE, '..')
const FIXTURE = join(PLUGIN_ROOT, 'tests', 'fixtures', 'memory-schema.json')

/**
 * v1.1 is additive on top of the frozen evolve contract.  These keys may be
 * present in our schema without failing live parity; anything else still
 * fails, and an evolve key we dropped still fails.
 */
export const V1_1_ADDITIVE = Object.freeze({
  input: Object.freeze({ properties: Object.freeze(['client_event_id', 'base_revision']) }),
  output: Object.freeze({ properties: Object.freeze(['receipt', 'replayed']) }),
})

/**
 * Blank out string/template literals, regex literals and comments while keeping
 * the source length and newlines intact, so brace counting cannot be fooled by
 * a `{count}` placeholder inside a description, or by a `"` inside a regex
 * character class (`/[|\n\r§"]/g` — which silently unbalances the mask if
 * regexes are not recognised as literals).
 * @param {string} src - source text.
 * @returns {string} same-length masking of the source.
 */
export function stripLiterals(src) {
  const out = src.split('')
  const blank = (from, to) => {
    for (let k = Math.max(0, from); k < Math.min(to, src.length); k += 1) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  /** Previous non-whitespace character (for the regex-vs-division decision). */
  const previousSignificant = (at) => {
    for (let k = at - 1; k >= 0; k -= 1) {
      if (src[k] === ' ' || src[k] === '\t' || src[k] === '\n' || src[k] === '\r') continue
      return src[k]
    }
    return undefined
  }
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') {
      let end = src.indexOf('\n', i)
      if (end === -1) end = src.length
      blank(i, end)
      i = end
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      let end = src.indexOf('*/', i + 2)
      end = end === -1 ? src.length : end + 2
      blank(i, end)
      i = end
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      let k = i + 1
      let closed = false
      while (k < src.length) {
        if (src[k] === '\\') { k += 2; continue }
        if (src[k] === quote) { k += 1; closed = true; break }
        k += 1
      }
      blank(i + 1, closed ? k - 1 : k)
      i = k
      continue
    }
    if (ch === '/') {
      // Regex literal only where an expression may start; `a / b` is division.
      const prev = previousSignificant(i)
      const mayStartExpression = prev === undefined || /[([{,;:=!&|?+\-*%<>~^]/.test(prev)
      if (mayStartExpression) {
        let k = i + 1
        let inClass = false
        let closed = false
        while (k < src.length) {
          const c = src[k]
          if (c === '\\') { k += 2; continue }
          if (c === '\n') break
          if (c === '[') { inClass = true; k += 1; continue }
          if (c === ']') { inClass = false; k += 1; continue }
          if (c === '/' && !inClass) { k += 1; closed = true; break }
          k += 1
        }
        if (closed) {
          blank(i + 1, k - 1)
          i = k
          continue
        }
      }
    }
    i += 1
  }
  return out.join('')
}

/**
 * Find the matching closing brace for the `{` at `openIndex`.
 * @param {string} masked - literal-stripped source.
 * @param {number} openIndex - index of `{`.
 * @returns {number} index of the matching `}` (or -1).
 */
export function matchBrace(masked, openIndex) {
  let depth = 0
  for (let i = openIndex; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1
    else if (masked[i] === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Top-level property names of an object literal starting at `openIndex`.
 * @param {string} masked - literal-stripped source.
 * @param {string} original - the original source (names are read from here).
 * @param {number} openIndex - index of the object's `{`.
 * @returns {string[]} keys in declaration order, de-duplicated.
 */
export function topLevelKeys(masked, original, openIndex) {
  const end = matchBrace(masked, openIndex)
  if (end === -1) throw new Error('unbalanced object literal')
  const keys = []
  let depth = 0
  for (let i = openIndex; i < end; i += 1) {
    const ch = masked[i]
    if (ch === '{' || ch === '[' || ch === '(') { depth += 1; continue }
    if (ch === '}' || ch === ']' || ch === ')') { depth -= 1; continue }
    if (depth !== 1) continue
    if (!/[A-Za-z_$]/.test(ch)) continue
    const prev = masked[i - 1]
    if (prev !== undefined && /[A-Za-z0-9_$.]/.test(prev)) continue
    let j = i
    while (j < end && /[A-Za-z0-9_$]/.test(masked[j])) j += 1
    let k = j
    while (k < end && (masked[k] === ' ' || masked[k] === '\t')) k += 1
    if (masked[k] !== ':') continue
    const name = original.slice(i, j)
    if (!keys.includes(name)) keys.push(name)
    i = j
  }
  return keys
}

/**
 * Read `required: [...]` directly inside the object at `openIndex`.
 * @param {string} masked - literal-stripped source.
 * @param {string} original - original source.
 * @param {number} openIndex - index of the object's `{`.
 * @returns {string[]} required keys (empty when absent).
 */
export function requiredKeys(masked, original, openIndex) {
  const end = matchBrace(masked, openIndex)
  if (end === -1) throw new Error('unbalanced object literal')
  let depth = 0
  let scan = openIndex
  while (scan < end) {
    const ch = masked[scan]
    if (ch === '{' || ch === '[' || ch === '(') depth += 1
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1
    else if (ch === 'r' && depth === 1 && masked.startsWith('required:', scan)) {
      const arrStart = masked.indexOf('[', scan)
      const arrEnd = masked.indexOf(']', arrStart)
      if (arrStart === -1 || arrEnd === -1) throw new Error('unbalanced required array')
      return [...original.slice(arrStart, arrEnd).matchAll(/'([^']*)'|"([^"]*)"/g)]
        .map((match) => match[1] ?? match[2])
    }
    scan += 1
  }
  return []
}

/**
 * Index of `label` inside the object at `openIndex`, else -1.
 * @param {string} masked - literal-stripped source.
 * @param {number} openIndex - index of the object's `{`.
 * @param {string} label - member name.
 * @param {number} [atDepth] - required nesting depth (default 1 = direct member);
 *   pass 0 to search at any depth (used for `parameters`, which sits inside the
 *   `return { … }` object of the factory function).
 * @returns {number} index of the member name, or -1.
 */
export function findMember(masked, openIndex, label, atDepth = 1) {
  const end = matchBrace(masked, openIndex)
  let depth = 0
  for (let i = openIndex; i < end; i += 1) {
    const ch = masked[i]
    if (ch === '{' || ch === '[' || ch === '(') { depth += 1; continue }
    if (ch === '}' || ch === ']' || ch === ')') { depth -= 1; continue }
    if (atDepth === 0 ? depth >= 1 : depth === atDepth) {
      if (masked.startsWith(`${label}:`, i)) return i
    }
  }
  return -1
}

/** Index of the first `{` after `from` (the value object of a member). */
function objectAfter(masked, from) {
  const open = masked.indexOf('{', from)
  if (open === -1) throw new Error('no object literal')
  return open
}

/**
 * Extract the contract from evolve's `lib/index.js`.
 * @param {string} source - evolve's index.js text.
 * @returns {object} the contract: input/output keys + required + nested shapes.
 */
export function extractEvolveContract(source) {
  const masked = stripLiterals(source)
  const fn = masked.indexOf('export function memoryTool(')
  if (fn === -1) throw new Error('memoryTool() not found')
  const bodyStart = masked.indexOf('{', fn)
  const paramsAt = findMember(masked, bodyStart, 'parameters', 0)
  if (paramsAt === -1) throw new Error('parameters block not found')
  const paramsObj = objectAfter(masked, paramsAt)
  const propsAt = findMember(masked, paramsObj, 'properties')
  if (propsAt === -1) throw new Error('parameters.properties not found')
  const propsObj = objectAfter(masked, propsAt)

  const entriesAt = findMember(masked, propsObj, 'entries')
  const entriesObj = objectAfter(masked, entriesAt)
  const entryItemsAt = findMember(masked, entriesObj, 'items')
  const entryItemsObj = objectAfter(masked, entryItemsAt)
  const entryPropsAt = findMember(masked, entryItemsObj, 'properties')
  const entryPropsObj = objectAfter(masked, entryPropsAt)
  const entryFeedbackAt = findMember(masked, entryPropsObj, 'feedback')
  const entryFeedbackSchemaObj = objectAfter(masked, entryFeedbackAt)
  const entryFeedbackPropsAt = findMember(masked, entryFeedbackSchemaObj, 'properties')
  const entryFeedbackObj = objectAfter(masked, entryFeedbackPropsAt)

  const feedbackAt = findMember(masked, propsObj, 'feedback')
  const feedbackSchemaObj = objectAfter(masked, feedbackAt)
  const feedbackPropsAt = findMember(masked, feedbackSchemaObj, 'properties')
  const feedbackObj = objectAfter(masked, feedbackPropsAt)

  // `output` is a SIBLING of `parameters` (both members of the returned tool
  // definition), so it is located after the parameters block — searching inside
  // the parameters object finds nothing and silently yields an empty contract.
  const paramsEnd = matchBrace(masked, paramsObj)
  const outputAt = masked.indexOf('output:', paramsEnd)
  if (outputAt === -1) throw new Error('output block not found')
  const outputObj = objectAfter(masked, outputAt)
  const schemaAt = findMember(masked, outputObj, 'schema')
  const schemaObj = objectAfter(masked, schemaAt)
  const outPropsAt = findMember(masked, schemaObj, 'properties')
  const outPropsObj = objectAfter(masked, outPropsAt)
  const multiAt = findMember(masked, outPropsObj, 'multi')
  const multiObj = objectAfter(masked, multiAt)
  const multiItemsAt = findMember(masked, multiObj, 'items')
  const multiItemsSchemaObj = objectAfter(masked, multiItemsAt)
  const multiItemsPropsAt = findMember(masked, multiItemsSchemaObj, 'properties')
  const multiItemsObj = objectAfter(masked, multiItemsPropsAt)

  return {
    input: {
      properties: topLevelKeys(masked, source, propsObj),
      // `required` is a member of the parameters object, not of properties.
      required: requiredKeys(masked, source, paramsObj),
    },
    entriesItem: {
      properties: topLevelKeys(masked, source, entryPropsObj),
      required: requiredKeys(masked, source, entryItemsObj),
    },
    feedback: {
      properties: topLevelKeys(masked, source, feedbackObj),
      required: requiredKeys(masked, source, feedbackSchemaObj),
    },
    entriesFeedback: {
      properties: topLevelKeys(masked, source, entryFeedbackObj),
      required: requiredKeys(masked, source, entryFeedbackSchemaObj),
    },
    output: {
      properties: topLevelKeys(masked, source, outPropsObj),
      required: requiredKeys(masked, source, schemaObj),
    },
    multiItem: {
      properties: topLevelKeys(masked, source, multiItemsObj),
      required: requiredKeys(masked, source, multiItemsSchemaObj),
    },
  }
}

/** Read our own contract off the tool definition. */
export function ownContract() {
  const config = resolveConfig({})
  const definition = memoryToolDefinition(null, config, { mem: { run: () => ({ state: 'unjudgeable' }) } })
  const props = definition.parameters.properties
  return {
    input: {
      properties: Object.keys(props),
      required: definition.parameters.required,
    },
    entriesItem: {
      properties: Object.keys(props.entries.items.properties),
      required: props.entries.items.required,
    },
    feedback: {
      properties: Object.keys(props.feedback.properties),
      required: props.feedback.required,
    },
    entriesFeedback: {
      properties: Object.keys(props.entries.items.properties.feedback.properties),
      required: props.entries.items.properties.feedback.required,
    },
    output: {
      properties: Object.keys(definition.output.schema.properties),
      required: definition.output.schema.required,
    },
    multiItem: {
      properties: Object.keys(definition.output.schema.properties.multi.items.properties),
      required: definition.output.schema.properties.multi.items.required,
    },
  }
}

/** Set-compare two string arrays; return `{onlyA, onlyB, same}`. */
function diffSets(a, b) {
  const setA = new Set(a)
  const setB = new Set(b)
  return {
    onlyA: a.filter((item) => !setB.has(item)),
    onlyB: b.filter((item) => !setA.has(item)),
    same: setA.size === setB.size && a.every((item) => setB.has(item)),
  }
}

/**
 * Diff two contracts.
 * @param {object} expected - evolve's contract.
 * @param {object} actual - ours.
 * @returns {{equal: boolean, lines: string[]}} verdict + printable rows.
 */
export function diffContracts(expected, actual, { allowedExtra = {} } = {}) {
  const lines = []
  let equal = true
  for (const section of Object.keys(expected)) {
    for (const field of ['properties', 'required']) {
      const exp = expected[section]?.[field] ?? []
      const act = actual[section]?.[field] ?? []
      const diff = diffSets(exp, act)
      const allowed = new Set(allowedExtra[section]?.[field] ?? [])
      const onlyB = diff.onlyB.filter((item) => !allowed.has(item))
      if (diff.onlyA.length === 0 && onlyB.length === 0) {
        const extra = diff.onlyB.length > 0 ? `（+v1.1: ${diff.onlyB.join(', ')}）` : ''
        lines.push(`ok    ${section}.${field}: ${exp.join(', ') || '(none)'}${extra}`)
        continue
      }
      equal = false
      lines.push(`DIFF  ${section}.${field}`)
      if (diff.onlyA.length > 0) lines.push(`      evolve 有、本插件缺: ${diff.onlyA.join(', ')}`)
      if (onlyB.length > 0) lines.push(`     本插件有、evolve 无: ${onlyB.join(', ')}`)
    }
  }
  return { equal, lines }
}

/**
 * Compare our contract against one evolve source text.
 * @param {string} source - evolve's index.js content.
 * @returns {{code: number, equal: boolean, lines: string[]}} verdict.
 */
export function compareSource(source) {
  let expected
  try {
    expected = extractEvolveContract(source)
  } catch (error) {
    return { code: 2, equal: false, lines: [`判不了: 无法解析 evolve 的 memory 工具契约: ${error.message}`] }
  }
  const actual = ownContract()
  const { equal, lines } = diffContracts(expected, actual, { allowedExtra: V1_1_ADDITIVE })
  return { code: equal ? 0 : 1, equal, lines }
}

/**
 * Compare our contract against one evolve checkout.
 * @param {string} path - path to evolve's lib/index.js.
 * @returns {{code: number, equal: boolean, lines: string[]}} verdict.
 */
export function compareAt(path) {
  if (!existsSync(path)) return { code: 2, equal: false, lines: [`判不了: evolve 源码不存在: ${path}`] }
  let source
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    return { code: 2, equal: false, lines: [`判不了: 读不到 evolve 源码: ${error.message}`] }
  }
  return compareSource(source)
}

/** Resolve evolve's lib/index.js path. */
function evolvePath(argv) {
  const flag = argv.indexOf('--evolve')
  if (flag !== -1 && argv[flag + 1]) return resolve(argv[flag + 1])
  return resolve(PLUGIN_ROOT, '..', 'dsh-memory-evolve', 'lib', 'index.js')
}

/**
 * Compare our contract against the **frozen fixture** — the default after the
 * 2026-11-18 cutover. The fixture is the contract as of the switch, so the gate
 * keeps working after `dsh-memory-evolve` is uninstalled; `--from-source` is the
 * dev-only mode that re-derives it from an evolve checkout.
 * @returns {{code: number, equal: boolean, lines: string[]}} verdict.
 */
export function compareFixture(fixturePath = FIXTURE) {
  if (!existsSync(fixturePath)) {
    return { code: 2, equal: false, lines: [`判不了: 冻结夹具不存在: ${fixturePath}`] }
  }
  let expected
  try {
    expected = JSON.parse(readFileSync(fixturePath, 'utf8'))
  } catch (error) {
    return { code: 2, equal: false, lines: [`判不了: 夹具不是 JSON: ${error.message}`] }
  }
  const actual = ownContract()
  const { equal, lines } = diffContracts(expected, actual)
  return { code: equal ? 0 : 1, equal, lines }
}

/**
 * Self-test: the gate must be able to FAIL. A parity checker that only ever
 * prints "ok" is indistinguishable from a checker that reads nothing.
 * Controls:
 *   1. positive  — the current contract compares equal to the frozen fixture;
 *   2. negative  — one extra property in OUR contract must be reported;
 *   3. negative  — one fixture property removed must be reported;
 *   4. unjudgeable — a missing fixture must exit 2, not 0/1.
 * The source-derived controls run only when an evolve checkout is present; after
 * the cutover they are dev conveniences, not the contract.
 * @returns {number} process exit code (0 = all controls behaved).
 */
export function selfTest() {
  const actual = ownContract()
  let failures = 0
  const check = (label, condition) => {
    console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}`)
    if (!condition) failures += 1
  }
  const fixtureVerdict = compareFixture()
  check('positive: 当前契约与冻结夹具一致', fixtureVerdict.equal)

  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const extra = structuredClone(actual)
  extra.input.properties = [...extra.input.properties, 'made_up_key']
  check('negative: 多一个参数键必须被报出', !diffContracts(expected, extra).equal)

  const missing = structuredClone(actual)
  missing.input.properties = missing.input.properties.filter((key) => key !== 'summary')
  check('negative: 少一个参数键必须被报出', !diffContracts(expected, missing).equal)

  check('unjudgeable: 缺失夹具必须 exit 2',
    compareFixture(resolve(PLUGIN_ROOT, 'tests', 'fixtures', 'absent.json')).code === 2)

  const source = resolve(PLUGIN_ROOT, '..', 'dsh-memory-evolve', 'lib', 'index.js')
  if (existsSync(source)) {
    const sourceText = readFileSync(source, 'utf8')
    const mutated = sourceText.replace('        summary: {', '        summaryRenamed: {')
    let detected = false
    try {
      detected = !diffContracts(extractEvolveContract(mutated), actual).equal
    } catch {
      detected = true
    }
    check('negative: evolve 源码改名一个参数键必须被报出（开发期控制）', detected)
    check('unjudgeable: 缺失 evolve 源码必须 exit 2（开发期控制）',
      compareAt(resolve(PLUGIN_ROOT, '..', 'dsh-memory-evolve-nonexistent', 'lib', 'index.js')).code === 2)
  } else {
    console.log('skip 源码控制：evolve 已卸载（冻结夹具已是默认判据）')
  }

  console.log(`\nSELF-TEST ${failures === 0 ? 'OK' : `FAILED (${failures})`}`)
  return failures === 0 ? 0 : 1
}
function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) return selfTest()
  const fromSource = argv.includes('--from-source') || argv.includes('--evolve')
    || argv.includes('--write')
  if (!fromSource) {
    const verdict = compareFixture()
    console.log(`fixture: ${FIXTURE}\nplugin: ${join(PLUGIN_ROOT, 'lib', 'memory-tool.js')}\n`)
    for (const line of verdict.lines) console.log(line)
    console.log(`\nPARITY ${verdict.equal ? 'OK — schema 与冻结夹具逐键一致' : 'FAILED — 存在差异（见上）'}`)
    return verdict.code
  }
  const path = evolvePath(argv)
  const verdict = compareAt(path)
  if (verdict.code === 2) {
    for (const line of verdict.lines) console.error(line)
    return 2
  }
  if (argv.includes('--write')) {
    const expected = extractEvolveContract(readFileSync(path, 'utf8'))
    writeFileSync(FIXTURE, `${JSON.stringify(expected, null, 2)}\n`, 'utf8')
    console.log(`fixture written: ${FIXTURE}`)
    return 0
  }
  console.log(`evolve: ${path}\nplugin: ${join(PLUGIN_ROOT, 'lib', 'memory-tool.js')}\n`)
  for (const line of verdict.lines) console.log(line)
  console.log(`\nPARITY ${verdict.equal ? 'OK — schema 与 evolve 逐键一致' : 'FAILED — 存在差异（见上）'}`)
  return verdict.code
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main())
}
