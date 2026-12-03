/**
 * Installing declared plugins after a restore.
 *
 * A snapshot carries the user's *choice* of plugins (dependency specs), not the
 * packages themselves. Restoring the config without installing leaves a profile
 * where every plugin is declared but none of them can activate — which is exactly
 * the "half the plugins did not sync" symptom. This module closes that last gap.
 *
 * The hard part is finding `pnpm`. A GUI- or systemd-launched DSH inherits almost
 * none of the login shell's PATH, and `profileContext.packageManager` is `null`
 * on both the macOS desktop and the devcloud CLI launch (measured on each). What
 * the process *does* know reliably is `process.execPath` — the exact node binary
 * running it — and on an nvm install that binary's directory contains `pnpm`.
 * So the search order is:
 *
 *   1. the DSH-provided `packageManager` invocation, when present (best: it
 *      carries the app's own runtime and env);
 *   2. `pnpm` next to `process.execPath` (nvm / standalone node layouts);
 *   3. `pnpm` on PATH (a normal terminal launch);
 *   4. the usual install locations, matching what dsh-market already does.
 *
 * Nothing here runs a shell: every command goes through `execFile` with an
 * argument array, so a dependency spec can never become a command line.
 *
 * @module dsh-settings-sync/install
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Timeout for one `pnpm install`. A cold install of many plugins needs room. */
const INSTALL_TIMEOUT_MS = 300_000

/** Timeout for the resolution preflight, which fetches metadata but no packages. */
const RESOLVE_TIMEOUT_MS = 180_000

/** Extra places a pnpm executable is commonly installed. */
function fallbackDirs() {
  const home = homedir()
  return [
    process.env.PNPM_HOME,
    join(home, '.local', 'share', 'pnpm'),
    join(home, 'Library', 'pnpm'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter((dir) => typeof dir === 'string' && dir !== '')
}

/**
 * Build the pnpm invocation for this Host.
 *
 * @param {{ packageManager?: { command: string, args?: readonly string[], env?: Record<string,string> } }} [profileContext] - The optional DSH-provided invocation.
 * @returns {{ command: string, prefixArgs: string[], env: Record<string,string> } | null} How to run pnpm, or null when it cannot be found.
 */
export function resolvePnpm(profileContext) {
  const provided = profileContext?.packageManager
  if (provided !== undefined && provided !== null && typeof provided.command === 'string' && provided.command !== '') {
    return {
      command: provided.command,
      prefixArgs: Array.isArray(provided.args) ? [...provided.args] : [],
      env: provided.env ?? {},
    }
  }

  const candidates = [
    join(dirname(process.execPath), 'pnpm'),
    join(dirname(process.execPath), 'pnpm.cjs'),
    'pnpm',
    ...fallbackDirs().map((dir) => join(dir, 'pnpm')),
  ]
  for (const command of candidates) {
    // `pnpm` on PATH is resolved by execFile itself; absolute ones are checked.
    if (command === 'pnpm' || existsSync(command)) return { command, prefixArgs: [], env: {} }
  }
  return null
}

/**
 * Run `pnpm install` in a profile directory.
 *
 * Installs whatever the manifest declares; it does not add or remove anything,
 * which keeps the caller in control of *which* plugins were chosen.
 *
 * @param {object} options - Inputs.
 * @param {string} options.profileDir - The profile directory.
 * @param {{ packageManager?: object }} [options.profileContext] - Optional DSH invocation.
 * @param {(args: string[], timeout: number) => Promise<{ ok: boolean, message: string }>} [options.runPnpm] - Test seam: replaces the real `pnpm` invocation.
 * @returns {Promise<{ ok: boolean, command: string|null, phase?: 'resolve'|'install', message: string }>} The outcome.
 */
export async function installDeclaredPlugins(options) {
  const pnpm = resolvePnpm(options.profileContext)
  if (pnpm === null) {
    return {
      ok: false,
      command: null,
      message: '找不到 pnpm：请在设置里关闭自动安装后手动运行 dsh plugin --profile <name> install',
    }
  }
  const run = typeof options.runPnpm === 'function'
    ? options.runPnpm
    : (args, timeout) => runPnpm(pnpm, args, options.profileDir, timeout)

  // Resolve before touching `node_modules`.
  //
  // `pnpm install` on this profile's hoisted layout rewrites `node_modules` in
  // place, so a dependency that cannot be fetched leaves the profile worse off
  // than before the sync: the pull reports one failed install, but every plugin
  // that was working is gone until someone fixes the network and reinstalls.
  // The usual trigger is a private registry (`https://cnb.woa.com/...`) whose
  // token lives in `~/.npmrc` — a file this plugin deliberately never syncs.
  //
  // `--lockfile-only` walks the same resolution graph without installing
  // anything. When it fails, nothing on this machine changed, and the message
  // names the package and the HTTP status instead of a generic "install failed".
  const resolved = await run([...pnpm.prefixArgs, 'install', '--lockfile-only', '--ignore-scripts'], RESOLVE_TIMEOUT_MS)
  if (!resolved.ok) {
    return {
      ok: false,
      command: pnpm.command,
      phase: 'resolve',
      message: `依赖解析失败，未改动已安装插件：${resolved.message}`,
    }
  }

  const installed = await run([...pnpm.prefixArgs, 'install'], INSTALL_TIMEOUT_MS)
  return {
    ok: installed.ok,
    command: pnpm.command,
    phase: 'install',
    message: installed.message,
  }
}

/**
 * Run one pnpm command and reduce its output to a single diagnostic line.
 *
 * @param {{ command: string, env: Record<string,string> }} pnpm - Invocation from {@link resolvePnpm}.
 * @param {string[]} args - Arguments after the executable.
 * @param {string} cwd - Directory to run in.
 * @param {number} timeout - Milliseconds before pnpm is killed.
 * @returns {Promise<{ ok: boolean, message: string, lines: string[] }>} The outcome.
 */
export function runPnpm(pnpm, args, cwd, timeout, exec = execFile) {
  return new Promise((resolvePromise) => {
    exec(pnpm.command, args, {
      cwd,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        ...pnpm.env,
        // Never let a git credential prompt hang the Host process.
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: 'echo',
      },
    }, (error, stdout, stderr) => {
      const lines = `${String(stderr ?? '')}\n${String(stdout ?? '')}`
        .split('\n').map((line) => line.trim()).filter((line) => line !== '')
      if (error !== null && error !== undefined) {
        // pnpm prints the actual failure as an `ERR_PNPM_*` line, then appends
        // progress/supply-chain notices that also contain words like "error" or
        // "verified". A loose first-match picks one of those instead, which is
        // how a real ERR_PNPM_IGNORED_BUILDS was once reported as the harmless
        // "✓ Lockfile passes supply-chain policies". Prefer the pnpm error code;
        // fall back to the first error-like line, then to the whole output.
        const coded = lines.filter((line) => /(?:^|\[)ERR_PNPM_[A-Z_]+/.test(line))
        const errors = lines.filter((line) => /\berror\b|\bfailed\b|401|403|404/i.test(line))
        const diagnostic = (coded.length > 0 ? coded : errors.length > 0 ? errors : lines).join(' | ')
          || error.message
        resolvePromise({
          ok: false,
          message: diagnostic.length > 600 ? `${diagnostic.slice(0, 600)}…` : diagnostic,
          lines,
        })
        return
      }
      resolvePromise({
        ok: true,
        message: lines.filter((line) => /Done|Already up|Packages:/i.test(line)).slice(-1)[0] ?? 'pnpm install 完成',
        lines,
      })
    })
  })
}
