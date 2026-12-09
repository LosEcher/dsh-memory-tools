/**
 * dsh-memory-tools — the ONLY backend boundary: spawn `los-memory mem ...`.
 *
 * Why a subprocess and not sqlite: the ledger has exactly one writer
 * implementation (`memory_tool.memory_tool.ledger.store`). Opening the same
 * database from the host process would be a second writer with its own
 * transaction/retention rules — the kind of "two implementations, one file"
 * arrangement that drifts silently.
 *
 * Three-state contract (identical to the CLI's own EXIT_OK/EXIT_REFUSED/
 * EXIT_UNJUDGEABLE):
 *
 *   ok          exit 0  AND stdout parses AND payload.ok === true
 *   refused     exit 1  AND stdout parses AND payload.ok === false   (真否定:
 *               id 不存在 / 项目未指定 …)
 *   unjudgeable everything else — exit 2/3/4/5, spawn failures, ENOENT,
 *               timeouts, non-JSON stdout, or a payload that contradicts its
 *               own exit code (judged nothing, so never reported as success
 *               and never as a business "no")
 *
 * The "unparseable output is unjudgeable, not refused" rule is load-bearing:
 * `python3 -m memory_tool` run from the wrong cwd exits **1** with
 * "No module named memory_tool" on stderr. Mapping exit 1 to "business
 * negative" would report a missing backend as "entry not found" — a
 * false negative the caller cannot tell from a real one.
 *
 * @module dsh-memory-tools/mem-cli
 */

import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'

/** Three-state outcomes. */
export const MEM_STATES = Object.freeze({
  OK: 'ok',
  REFUSED: 'refused',
  UNJUDGEABLE: 'unjudgeable',
})

/** Output cap for one CLI call. spawnSync's default is 1 MiB, which turns a
 * large `list` into `errno ENOBUFS` / an empty stdout — i.e. a silently
 * truncated read. 8 MiB is ~50k 160-char excerpts. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/**
 * Split a command prefix into argv tokens.
 *
 * Quote-aware (`'…'` / `"…"`), because the executable itself may contain a
 * space: on this machine `process.execPath` lives under
 * `~/Library/Application Support/fnm/…`, and a whitespace-only split turns that
 * into two tokens and an `ENOENT` that names nothing useful.
 * Still NOT a shell: no globbing, no `&&`, no environment expansion, no
 * escaping. Anything needing those belongs in a wrapper script.
 * @param {string} command - e.g. `python3 -m memory_tool mem`.
 * @returns {string[]} argv tokens (argv[0] = executable).
 * @throws {Error} when the command is empty or quotes are unbalanced.
 */
export function splitCommand(command) {
  const text = String(command ?? '')
  const tokens = []
  let current = ''
  let started = false
  let quote = null
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) { quote = null; continue }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (quote !== null) throw new Error(`dsh-memory-tools: memCommand 引号未闭合: ${command}`)
  if (started) tokens.push(current)
  if (tokens.length === 0) throw new Error('dsh-memory-tools: memCommand 为空')
  return tokens
}

/**
 * Parse a CLI failure payload into a short human detail.
 * @param {object|null} payload - parsed stdout, or null when unparsable.
 * @returns {string} e.g. `unit_not_found`.
 */
export function detailOf(payload) {
  const error = payload && typeof payload === 'object' ? payload.error : undefined
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : ''
    const detail = typeof error.detail === 'string' && error.detail !== '' ? error.detail : ''
    const message = typeof error.message === 'string' ? error.message : ''
    const parts = [code, detail, message].filter((part) => part !== '')
    if (parts.length > 0) return [...new Set(parts)].join('/')
  }
  return ''
}

/**
 * Parse stdout as the CLI's JSON envelope.
 * @param {string} stdout - captured stdout.
 * @returns {{ok: true, payload: object} | {ok: false}} parsed payload or a parse failure.
 */
export function parsePayload(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return { ok: false }
  try {
    const payload = JSON.parse(text)
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false }
    return { ok: true, payload }
  } catch {
    return { ok: false }
  }
}

/**
 * Classify one completed CLI invocation into the three states.
 * Pure function — the whole point is that this decision is testable without a
 * subprocess (and identical to what the client does at runtime).
 * @param {{exitCode: number|null, stdout: string, stderr?: string, spawnError?: NodeJS.ErrnoException|null}} run
 *   one invocation result.
 * @returns {{state: string, payload: object|null, detail: string, exitCode: number|null}}
 */
export function classify({ exitCode, stdout, stderr = '', spawnError = null }) {
  if (spawnError) {
    const code = spawnError.code ?? 'spawn_failed'
    return {
      state: MEM_STATES.UNJUDGEABLE,
      payload: null,
      detail: code === 'ETIMEDOUT' ? 'mem_timeout' : `mem_spawn_failed(${code})`,
      exitCode,
    }
  }
  const parsed = parsePayload(stdout)
  if (exitCode === 0) {
    if (!parsed.ok) {
      // Exit 0 with unparsable output means "I did not read a result".
      const stderrHead = String(stderr ?? '').trim().split('\n')[0] ?? ''
      return {
        state: MEM_STATES.UNJUDGEABLE,
        payload: null,
        detail: `mem_output_unparsable${stderrHead ? `(${stderrHead.slice(0, 120)})` : ''}`,
        exitCode,
      }
    }
    if (parsed.payload.ok !== true) {
      return { state: MEM_STATES.UNJUDGEABLE, payload: parsed.payload, detail: 'mem_payload_not_ok', exitCode }
    }
    return { state: MEM_STATES.OK, payload: parsed.payload, detail: '', exitCode }
  }
  if (exitCode === 1) {
    if (parsed.ok && parsed.payload.ok === false) {
      return {
        state: MEM_STATES.REFUSED,
        payload: parsed.payload,
        detail: detailOf(parsed.payload) || 'mem_refused',
        exitCode,
      }
    }
    // exit 1 + no JSON ⇒ the command never ran (missing module / bad argv /
    // traceback). Judged nothing ⇒ unjudgeable, NOT a business "no".
    const stderrHead = String(stderr ?? '').trim().split('\n').slice(-1)[0] ?? ''
    return {
      state: MEM_STATES.UNJUDGEABLE,
      payload: parsed.ok ? parsed.payload : null,
      detail: `mem_command_failed(exit=1)${stderrHead ? `(${stderrHead.slice(0, 120)})` : ''}`,
      exitCode,
    }
  }
  if (exitCode === 2 && parsed.ok && parsed.payload.ok === false
      && parsed.payload.error?.code === 'ledger_busy') {
    return {
      state: MEM_STATES.UNJUDGEABLE,
      payload: parsed.payload,
      detail: 'ledger_busy',
      exitCode,
    }
  }
  return {
    state: MEM_STATES.UNJUDGEABLE,
    payload: parsed.ok ? parsed.payload : null,
    detail: `mem_backend_unavailable(exit=${exitCode ?? 'null'}${detailOf(parsed.payload) ? `,${detailOf(parsed.payload)}` : ''})`,
    exitCode,
  }
}

/**
 * Build the mem CLI client bound to one config.
 * @param {object} config - resolved config (`resolveConfig`).
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] - base environment (tests pin
 *   MEMORY_SERVICE_DB here; never mutated).
 * @param {(args: object) => object} [options.spawn] - injection point for
 *   tests (defaults to `spawnSync`).
 * @returns {{run: (args: string[], options?: {stdin?: string}) => object, repo: string, repoExists: () => boolean}}
 *   `run` returns `{state, payload, detail, exitCode}`; it never throws.
 */
export function createMemClient(config, options = {}) {
  const baseEnv = { ...(options.env ?? process.env) }
  // B6 evidence: name the caller so a host-tool query is not counted as a CLI probe.
  // An explicit value wins (tests and other hosts pin their own).
  if (!baseEnv.LOS_MEMORY_SOURCE) baseEnv.LOS_MEMORY_SOURCE = 'dsh'
  // Interactive reads/writes default to a 5 s lock budget; batch callers
  // override this to 30 s.  The ledger CLI accepts the override via
  // MEMORY_SERVICE_BUSY_MS and returns a typed ledger_busy when it expires.
  if (!baseEnv.MEMORY_SERVICE_BUSY_MS) baseEnv.MEMORY_SERVICE_BUSY_MS = '5000'
  const spawn = options.spawn ?? spawnSync
  const [executable, ...prefix] = splitCommand(config.memCommand)
  const repo = config.losMemoryRepo

  return {
    repo,
    /** Whether the configured checkout directory is present (preflight). */
    repoExists() {
      try {
        return existsSync(repo) && statSync(repo).isDirectory()
      } catch {
        return false
      }
    },
    /**
     * Run one `mem` subcommand.
     * @param {string[]} args - subcommand tokens (e.g. ['add','--track','memory']).
     * @param {{stdin?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv}} [opts]
     *   stdin body (content is passed this way so long/多行 content never becomes
     *   argv), optional per-operation timeout (defaults to config.timeoutMs) and
     *   environment overrides (the batch path raises `MEMORY_SERVICE_BUSY_MS`).
     * @returns {{state: string, payload: object|null, detail: string, exitCode: number|null}}
     */
    run(args, opts = {}) {
      // Preflight beats a confusing ENOENT/traceback: name the path.
      if (!this.repoExists()) {
        return {
          state: MEM_STATES.UNJUDGEABLE,
          payload: null,
          detail: `los_memory_repo_missing(${repo})`,
          exitCode: null,
        }
      }
      const result = spawn(executable, [...prefix, ...args], {
        cwd: repo,
        input: opts.stdin ?? '',
        encoding: 'utf8',
        timeout: Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : config.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: opts.env ? { ...baseEnv, ...opts.env } : baseEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      return classify({
        exitCode: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        spawnError: result.error ?? null,
      })
    },
  }
}
