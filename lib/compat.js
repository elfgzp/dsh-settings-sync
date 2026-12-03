/**
 * Post-restore compatibility checks.
 *
 * A pull can succeed at every step the engine measures - files restored,
 * dependencies installed, bundles present - and still leave the user staring
 * at a sidebar with no new menu entries. That happened for real: a client-side
 * plugin was declared, installed and registered, but its `dsh.client` manifest
 * lacked `immediately: true`, so its factory was never materialised on a Host
 * whose boot graph changed. Nothing in the previous pull result could have told
 * the user that.
 *
 * These checks are deliberately read-only and best-effort. They inspect the
 * packages that were just restored; they never decide that a restore failed.
 * The result is attached to the pull result as `compat` so the UI can surface
 * "config restored, but these client plugins were not verified" instead of an
 * unqualified success.
 *
 * @module dsh-settings-sync/compat
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Read a package's `package.json`, or null when it is absent or malformed.
 *
 * @param {string} profileDir - Active profile directory.
 * @param {string} name - Package (bundle) name.
 * @returns {Promise<object|null>} Parsed manifest.
 */
async function readPackage(profileDir, name) {
  try {
    const raw = await readFile(join(profileDir, 'node_modules', name, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Compare the snapshot's recorded DSH version with the running one.
 *
 * Snapshots produced before this field existed have no `host.dsh`; that is a
 * legitimate old snapshot, not a mismatch, and is reported as `unknown`.
 *
 * @param {object|null} manifest - The remote snapshot's manifest.json.
 * @param {string} runningVersion - Running DSH version.
 * @returns {{ same: boolean|null, snapshot: string, running: string, message: string|null }} Comparison.
 */
export function compareDshVersion(manifest, runningVersion) {
  const snapshot = typeof manifest?.host?.dsh === 'string' ? manifest.host.dsh : ''
  const running = typeof runningVersion === 'string' ? runningVersion : ''
  if (snapshot === '' || snapshot === 'unknown' || running === '' || running === 'unknown') {
    return { same: null, snapshot: snapshot || 'unknown', running: running || 'unknown', message: null }
  }
  const same = snapshot === running
  return {
    same,
    snapshot,
    running,
    message: same ? null
      : `远端快照来自 DSH ${snapshot}，本机是 ${running}：客户端插件依赖的 Host class / Slot 形状可能不同，菜单或面板可能不显示，请逐项确认。`,
  }
}

/**
 * Check the client-half declarations of the restored bundles.
 *
 * A `dsh.client` package whose `immediately` is not explicitly true relies on
 * being pulled in by another module's inject graph. When that graph changes
 * between Host versions, the factory can stay registered but never run. Every
 * such package is reported so the user knows to verify its UI by eye.
 *
 * @param {string} profileDir - Active profile directory.
 * @param {string[]} bundleNames - Bundles declared by the restored manifest.
 * @returns {Promise<{ clientPlugins: number, notImmediate: string[], missingClientExport: string[], unreadable: string[] }>} Findings.
 */
export async function checkClientPlugins(profileDir, bundleNames) {
  const notImmediate = []
  const missingClientExport = []
  const unreadable = []
  let clientPlugins = 0
  for (const name of bundleNames) {
    const pkg = await readPackage(profileDir, name)
    if (pkg === null) {
      // Host-shipped bundles are not in the profile's node_modules; that is
      // expected and already handled by missingBundles().
      continue
    }
    const client = pkg?.dsh?.client
    if (client === undefined || client === null) continue
    clientPlugins += 1
    if (client.immediately !== true) notImmediate.push(name)
    const exports = pkg.exports
    // A declared `dsh.client` needs an explicit `./client` export. A bare `.`
    // entry is the Host half, not the browser bundle - accepting it here would
    // hide exactly the "declared but never materialised" failure this check
    // exists to catch.
    const hasClient = typeof exports === 'string'
      || (exports !== null && typeof exports === 'object' && exports['./client'] !== undefined)
    if (!hasClient) missingClientExport.push(name)
  }
  return { clientPlugins, notImmediate, missingClientExport, unreadable }
}

/**
 * Build the compatibility section of a pull result.
 *
 * @param {object} options - Inputs.
 * @param {string} options.profileDir - Active profile directory.
 * @param {string[]} options.bundles - Restored bundle names.
 * @param {object|null} options.manifest - Remote snapshot manifest.
 * @param {string} options.runningVersion - Running DSH version.
 * @returns {Promise<object>} Structured, JSON-safe findings.
 */
export async function collectCompatibility(options) {
  const version = compareDshVersion(options.manifest, options.runningVersion)
  const client = await checkClientPlugins(options.profileDir, options.bundles)
  const warnings = []
  if (version.message !== null) warnings.push(version.message)
  // A missing `immediately` is normal for a plugin pulled in by another
  // module's inject graph. It only becomes a risk when the Host version
  // changed: that graph can differ, leaving the factory registered but never
  // run. Honour that distinction so a healthy same-version restore is not
  // buried in false warnings.
  const versionChanged = version.same === false
  if (versionChanged && client.notImmediate.length > 0) {
    warnings.push(`Host 版本已变，${client.notImmediate.length} 个客户端插件未声明 dsh.client.immediately:true（注入链可能不同，factory 或许不会执行）：${client.notImmediate.join(', ')}`)
  }
  if (client.missingClientExport.length > 0) {
    warnings.push(`${client.missingClientExport.length} 个客户端插件缺少 ./client 导出：${client.missingClientExport.join(', ')}`)
  }
  return {
    dshVersion: version,
    clientPlugins: client.clientPlugins,
    notImmediate: client.notImmediate,
    missingClientExport: client.missingClientExport,
    // Informational: recorded regardless of version, but only a warning when
    // the Host version actually changed.
    notImmediateRisk: versionChanged,
    warnings,
    // A restore can be perfect on paper and still leave UI unverified. Say so.
    note: '配置已恢复；客户端插件的菜单/面板是否被渲染，需在页面上目视确认（同步插件无法读取浏览器 DOM）。',
  }
}
