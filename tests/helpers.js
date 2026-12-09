/**
 * Shared test helpers (not a test file itself — `npm test` only globs
 * `tests/*.test.js`).
 *
 * Two isolation rules, both load-bearing:
 *   1. Every database is a fresh file under a temp dir (`MEMORY_SERVICE_DB`).
 *      The real service ledger (`~/.dsh/.../memory.db`) is NEVER opened: a test
 *      that writes the production ledger is worse than no test.
 *   2. `DSH_HOME` is never needed here (this plugin has no `~/.dsh` data面), so
 *      an accidental fallback to the default DB would show up as a visible
 *      failure rather than a silent write.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { MEM_STATES, createMemClient } from '../lib/mem-cli.js'

/** Fresh temp directory (caller removes it in t.after). */
export function tempDir(prefix = 'dsh-memory-tools-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Remove a temp directory, ignoring errors. */
export function dropDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/** The los-memory checkout the CLI runs from (present on this machine).
 * `LOS_MEMORY_TEST_REPO` lets the v1.1 tests point at the B3 worktree without
 * changing production config.
 */
export const LOS_MEMORY_REPO = process.env.LOS_MEMORY_TEST_REPO || join(
  process.env.HOME ?? '',
  'syncfolder',
  'project',
  'los-memory',
)

/**
 * Build a config whose CLI runs against one temp ledger.
 * @param {string} dir - temp directory.
 * @param {object} [overrides] - extra config keys (enabled/toolName/…).
 * @returns {{config: object, env: object}} config + the env passed to spawn.
 */
export function tempLedger(dir, overrides = {}) {
  const env = { ...process.env, MEMORY_SERVICE_DB: join(dir, 'ledger.db') }
  const config = resolveConfig({ losMemoryRepo: LOS_MEMORY_REPO, ...overrides })
  return { config, env }
}

/** A mem client bound to a temp ledger (real CLI subprocess). */
export function tempClient(dir, overrides = {}) {
  const { config, env } = tempLedger(dir, overrides)
  return { client: createMemClient(config, { env }), config, env }
}

/**
 * Write a fake `mem` CLI stand-in and return a command prefix that runs it.
 * Used for the negative controls that need a specific exit code or a hang —
 * the real CLI cannot be made to fail on demand, and faking it is the point:
 * the three-state mapping must be tested at the boundary, not by hoping
 * sqlite breaks.
 * @param {string} dir - temp directory.
 * @param {object} spec
 * @param {number} [spec.exitCode] - exit code to return.
 * @param {string} [spec.stdout] - stdout body.
 * @param {string} [spec.stderr] - stderr body.
 * @param {number} [spec.sleepMs] - sleep before exiting (for the timeout case).
 * @returns {string} command prefix (`<node> <fixture.mjs>`).
 */
export function fakeMemCommand(dir, { exitCode = 0, stdout = '', stderr = '', sleepMs = 0 } = {}) {
  const file = join(dir, `fake-mem-${Math.random().toString(16).slice(2)}.mjs`)
  writeFileSync(file, [
    `const sleepMs = ${sleepMs}`,
    `const out = ${JSON.stringify(stdout)}`,
    `const err = ${JSON.stringify(stderr)}`,
    `const code = ${exitCode}`,
    'if (sleepMs > 0) {',
    '  const until = Date.now() + sleepMs',
    '  while (Date.now() < until) { /* busy wait: spawnSync timeout must fire */ }',
    '}',
    'if (out !== "") process.stdout.write(out)',
    'if (err !== "") process.stderr.write(err)',
    'process.exit(code)',
    '',
  ].join('\n'), 'utf8')
  // Quote both tokens: execPath may contain a space (fnm lives under
  // "Application Support"), which is exactly the case the tokenizer must honor.
  return `"${process.execPath}" "${file}"`
}

/** A JSON success payload as the real CLI prints it. */
export function successPayload(command, data) {
  return JSON.stringify({ ok: true, command, dry_run: false, db: '/tmp/fake.db', simulated_flags: false, data })
}

/** A JSON failure payload as the real CLI prints it. */
export function failurePayload(command, code, detail = null) {
  return JSON.stringify({
    ok: false,
    command,
    dry_run: false,
    error: { code, detail, message: code },
    details: {},
  })
}

/** Minimal cordis-like context: `tools.register` / `effect` / `get`. */
export function fakeCtx({ services = {} } = {}) {
  const tools = new Map()
  const effects = []
  const disposers = []
  return {
    tools: {
      register(definition) {
        assert.equal(typeof definition?.name, 'string', 'tool definition must carry a name')
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    effect(fn, label) {
      effects.push(label)
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    get(service) {
      return services[service]
    },
    registered() {
      return [...tools.values()]
    },
    registeredNames() {
      return [...tools.keys()]
    },
    effectLabels() {
      return [...effects]
    },
    unload() {
      for (const dispose of [...disposers].reverse()) {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
}

/** Minimal tool exec context (`exec.agent.session`). */
export function execFor({ cwd, sessionId = 'sess-test' } = {}) {
  return { agent: { session: { id: sessionId, header: { cwd } } } }
}

/**
 * Assert that a tool result fits the declared output schema: closed whitelist
 * (no extra keys — the 2026-11-01 evolve false-failure bug), required keys
 * present, and closed item objects.
 * @param {object} definition - the tool definition.
 * @param {object} value - the returned value.
 * @param {string} [label] - assertion label.
 */
export function assertOutputShape(definition, value, label = '') {
  const schema = definition.output?.schema
  assert.ok(schema, 'tool must declare output.schema')
  assert.equal(schema.type, 'object', 'output.schema.type must be object')
  assert.equal(schema.additionalProperties, false, 'output.schema must be a closed whitelist')
  const allowed = Object.keys(schema.properties ?? {})
  const extra = Object.keys(value ?? {}).filter((key) => !allowed.includes(key))
  assert.deepEqual(extra, [], `${label}: return value has keys outside the output schema: ${extra.join(', ')}`)
  for (const key of schema.required ?? []) {
    assert.ok(key in (value ?? {}), `${label}: return value missing required key "${key}"`)
  }
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    // Only object-typed items are objects that can carry extra keys; an
    // array of strings has nothing to close.
    if (prop?.items && prop.items.type === 'object' && value?.[key] !== undefined) {
      assert.equal(prop.items.additionalProperties, false, `${label}: ${key}.items must be a closed whitelist`)
      const itemAllowed = Object.keys(prop.items.properties ?? {})
      for (const item of value[key] ?? []) {
        if (typeof item === 'string') continue
        const itemExtra = Object.keys(item ?? {}).filter((key2) => !itemAllowed.includes(key2))
        assert.deepEqual(itemExtra, [], `${label}: ${key}[] item has keys outside the schema: ${itemExtra.join(', ')}`)
      }
    }
  }
}

/** Assert a result is the "judged nothing" shape (never success, never a "no"). */
export function assertUnjudgeable(value, label = '') {
  assert.equal(value?.ok, false, `${label}: unjudgeable must not report success`)
  assert.match(String(value?.message ?? ''), /判不了（memory backend unavailable）/, `${label}: message must carry the unjudgeable marker`)
}

export { MEM_STATES }
