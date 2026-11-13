/**
 * dsh-memory-tools — identity/format helpers shared by the tool layer.
 *
 * `projectHash` is a **contract**, not an implementation detail: it is how the
 * ledger names one working directory (`sha1(absolute cwd)[:12]`), and it is the
 * same value dsh-memory-evolve uses for `projects/<hash>/`. Byte-compatible on
 * purpose — recomputing it differently would split one project into two
 * identities nobody can join.
 *
 * `todayStamp` and `gitBranch` exist so the host, not the Python subprocess,
 * decides "今天" and "当前分支": both are locale/PATH-dependent if left to the
 * child, and a memory write must not land on a different day depending on which
 * interpreter ran it.
 *
 * Zero runtime dependencies (node:crypto / node:child_process only).
 *
 * @module dsh-memory-tools/store-util
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

/**
 * Stable 12-hex project key for one working directory (sha1(cwd)[:12]).
 * Reference value (do not "fix" it): sha1('/Users/echerlos/syncfolder/project/dsfolder')[:12]
 * === '2d4994d462af'.
 * @param {string} cwd - absolute working directory.
 * @returns {string} 12 lowercase hex chars.
 */
export function projectHash(cwd) {
  return createHash('sha1').update(String(cwd)).digest('hex').slice(0, 12)
}

/** Today's date as `YYYY-MM-DD` in the host's local time zone. */
export function todayStamp(now = new Date()) {
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${mm}-${dd}`
}

/**
 * Current git branch of `cwd`.
 * @param {string|undefined} cwd - working directory.
 * @returns {string|undefined} branch name, or undefined when not a repo /
 *   detached HEAD / git missing (callers must treat undefined as "no scope",
 *   never as the literal string "HEAD").
 */
export function gitBranch(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  const result = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error || result.status !== 0) return undefined
  const branch = String(result.stdout ?? '').trim()
  if (branch === '' || branch === 'HEAD') return undefined
  return branch
}
