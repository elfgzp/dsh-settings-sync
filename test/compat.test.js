/**
 * Regression tests for the three post-restore safety improvements.
 *
 * These are pure/unit checks (no git, no real pnpm): they pin down the exact
 * failure modes that made a successful restore look broken in the UI.
 *
 * Run: node --test test/*.test.js
 *
 * @module dsh-settings-sync/test/compat
 */

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { checkClientPlugins, collectCompatibility, compareDshVersion } from '../lib/compat.js'
import { runPnpm } from '../lib/install.js'

describe('runPnpm error extraction', () => {
  const pnpm = { command: 'pnpm', prefixArgs: [], env: {} }

  it('reports the ERR_PNPM_ line, not a supply-chain notice that also says "verified"', async () => {
    const fakeExec = (_cmd, _args, _opts, cb) => {
      cb(new Error('exit 1'), [
        '✓ Lockfile passes supply-chain policies (verified 5m ago)',
        'Already up to date',
        '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @mongodb-js/zstd@2.0.1',
        'Run "pnpm approve-builds" to pick which dependencies should be allowed.',
      ].join('\n'), '')
    }
    const result = await runPnpm(pnpm, ['install'], '/tmp', 1000, fakeExec)
    assert.equal(result.ok, false)
    assert.match(result.message, /ERR_PNPM_IGNORED_BUILDS/)
    assert.match(result.message, /@mongodb-js\/zstd/)
    assert.doesNotMatch(result.message, /supply-chain policies/)
  })

  it('keeps every ERR_PNPM_ line when several are printed', async () => {
    const fakeExec = (_cmd, _args, _opts, cb) => {
      cb(new Error('exit 1'), [
        'progress noise',
        '[ERR_PNPM_FETCH_401] Unauthorized',
        '[ERR_PNPM_FETCH_404] Not Found',
      ].join('\n'), '')
    }
    const result = await runPnpm(pnpm, ['install'], '/tmp', 1000, fakeExec)
    assert.equal(result.ok, false)
    assert.match(result.message, /ERR_PNPM_FETCH_401/)
    assert.match(result.message, /ERR_PNPM_FETCH_404/)
  })

  it('falls back to error-like lines when pnpm emits no code', async () => {
    const fakeExec = (_cmd, _args, _opts, cb) => {
      cb(new Error('exit 1'), 'Done in 2s\nrequest failed with 403\n', '')
    }
    const result = await runPnpm(pnpm, ['install'], '/tmp', 1000, fakeExec)
    assert.equal(result.ok, false)
    assert.match(result.message, /403/)
    assert.doesNotMatch(result.message, /^Done/)
  })

  it('still reports success', async () => {
    const fakeExec = (_cmd, _args, _opts, cb) => {
      cb(null, 'Packages: +3\nDone in 2.1s using pnpm v11.28.5\n', '')
    }
    const result = await runPnpm(pnpm, ['install'], '/tmp', 1000, fakeExec)
    assert.equal(result.ok, true)
    assert.match(result.message, /Done/)
  })
})

describe('compareDshVersion', () => {
  it('warns when the snapshot and running version differ', () => {
    const r = compareDshVersion({ host: { dsh: '0.2.2' } }, '0.2.3-alpha.2')
    assert.equal(r.same, false)
    assert.match(r.message, /0\.2\.2/)
    assert.match(r.message, /0\.2\.3-alpha\.2/)
    assert.match(r.message, /菜单|面板/)
  })

  it('is quiet when they match', () => {
    const r = compareDshVersion({ host: { dsh: '0.2.3-alpha.2' } }, '0.2.3-alpha.2')
    assert.equal(r.same, true)
    assert.equal(r.message, null)
  })

  it('treats an old snapshot without host.dsh as unknown, not a mismatch', () => {
    const r = compareDshVersion({ host: { platform: 'linux' } }, '0.2.3-alpha.2')
    assert.equal(r.same, null)
    assert.equal(r.message, null)
    assert.equal(r.snapshot, 'unknown')
  })

  it('never invents a mismatch when the running version is unknown', () => {
    const r = compareDshVersion({ host: { dsh: '0.2.3-alpha.2' } }, 'unknown')
    assert.equal(r.same, null)
    assert.equal(r.message, null)
  })
})

describe('checkClientPlugins', () => {
  const roots = []
  after(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true })
  })

  async function makeProfile(specs) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-compat-'))
    roots.push(root)
    for (const [name, pkg] of Object.entries(specs)) {
      const dir = join(root, 'node_modules', name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), `${JSON.stringify(pkg)}\n`, 'utf8')
    }
    return root
  }

  it('flags a client plugin that lacks immediately:true', async () => {
    const root = await makeProfile({
      'dsh-acp-relay-panel': {
        name: 'dsh-acp-relay-panel',
        exports: { '.': './lib/index.js', './client': './lib/client.js' },
        dsh: { client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-sidebar'] } },
      },
      'dsh-godot-live': {
        name: 'dsh-godot-live',
        exports: { './client': './client.js' },
        dsh: { client: { platform: 'web', immediately: true } },
      },
    })
    const r = await checkClientPlugins(root, ['dsh-acp-relay-panel', 'dsh-godot-live'])
    assert.equal(r.clientPlugins, 2)
    assert.deepEqual(r.notImmediate, ['dsh-acp-relay-panel'])
    assert.deepEqual(r.missingClientExport, [])
  })

  it('flags a client plugin with no ./client export', async () => {
    const root = await makeProfile({
      'dsh-broken': {
        name: 'dsh-broken',
        exports: { '.': './index.js' },
        dsh: { client: { platform: 'web', immediately: true } },
      },
    })
    const r = await checkClientPlugins(root, ['dsh-broken'])
    assert.equal(r.clientPlugins, 1)
    assert.deepEqual(r.missingClientExport, ['dsh-broken'])
  })

  it('ignores host-only packages and missing node_modules entries', async () => {
    const root = await makeProfile({
      'host-only': { name: 'host-only', exports: { '.': './index.js' } },
    })
    const r = await checkClientPlugins(root, ['host-only', '@deepseek-ai/dsh-base', 'not-installed'])
    assert.equal(r.clientPlugins, 0)
    assert.deepEqual(r.notImmediate, [])
  })
})

describe('collectCompatibility', () => {
  it('surfaces both a version mismatch and a non-immediate client plugin', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-compat-'))
    try {
      const dir = join(root, 'node_modules', 'dsh-acp-relay-panel')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), `${JSON.stringify({
        name: 'dsh-acp-relay-panel',
        exports: { './client': './lib/client.js' },
        dsh: { client: { platform: 'web' } },
      })}\n`, 'utf8')
      const r = await collectCompatibility({
        profileDir: root,
        bundles: ['dsh-acp-relay-panel'],
        manifest: { host: { dsh: '0.2.2' } },
        runningVersion: '0.2.3-alpha.2',
      })
      assert.equal(r.dshVersion.same, false)
      assert.deepEqual(r.notImmediate, ['dsh-acp-relay-panel'])
      assert.equal(r.warnings.length, 2)
      assert.equal(r.notImmediateRisk, true)
      assert.match(r.note, /目视确认/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not warn about non-immediate plugins when the DSH version matches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-compat-'))
    try {
      const dir = join(root, 'node_modules', 'dsh-better-sidebar')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), `${JSON.stringify({
        name: 'dsh-better-sidebar',
        exports: { './client': './lib/client.js' },
        dsh: { client: { platform: 'web' } },
      })}\n`, 'utf8')
      const r = await collectCompatibility({
        profileDir: root,
        bundles: ['dsh-better-sidebar'],
        manifest: { host: { dsh: '0.2.3-alpha.2' } },
        runningVersion: '0.2.3-alpha.2',
      })
      assert.deepEqual(r.notImmediate, ['dsh-better-sidebar'], 'still recorded')
      assert.equal(r.notImmediateRisk, false, 'but not a warning')
      assert.deepEqual(r.warnings, [], 'a healthy restore stays quiet')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
