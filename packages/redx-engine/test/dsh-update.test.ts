import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdtemp, mkdir, readFile, readlink, writeFile, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { serveEngine } from '../src/index.ts'

test('runtime source copying preserves portable relative symlinks', async () => {
  const url = pathToFileURL(path.resolve(import.meta.dirname, '../../../scripts/update-dsh.mjs')).href
  const { prepareRuntime } = await import(url)
  const root = await mkdtemp(path.join(os.tmpdir(), 'redx-dsh-links-'))
  const source = path.join(root, 'source'), destination = path.join(root, 'destination')
  try {
    for (const name of ['packages', 'vendor', 'native', 'patches']) await mkdir(path.join(source, name), { recursive: true })
    await writeFile(path.join(source, 'packages/AGENTS.md'), 'fixture')
    await symlink('AGENTS.md', path.join(source, 'packages/CLAUDE.md'), 'file')
    for (const name of ['lib', 'node_modules']) {
      await mkdir(path.join(source, 'packages/fixture', name), { recursive: true })
      await writeFile(path.join(source, 'packages/fixture', name, 'generated.js'), 'generated')
    }
    await writeFile(path.join(source, 'packages/fixture/tsconfig.tsbuildinfo'), 'generated')
    // The closure validator rejects a source missing its profile packages, so stub the closure dirs.
    const { planDshRuntime } = await import(pathToFileURL(path.resolve(import.meta.dirname, '../../../scripts/dsh-runtime.mjs')).href)
    for (const directory of planDshRuntime().buildPackages) {
      await mkdir(path.join(source, directory), { recursive: true })
      await writeFile(path.join(source, directory, 'package.json'), JSON.stringify({ name: directory }))
    }
    // The sparse source stops at scripts/types after the runtime directories have been copied.
    await assert.rejects(prepareRuntime(source, destination), { code: 'ENOENT' })
    assert.equal(await readlink(path.join(destination, 'packages/CLAUDE.md')), 'AGENTS.md')
    assert.equal(await readFile(path.join(destination, 'packages/CLAUDE.md'), 'utf8'), 'fixture')
    for (const name of ['lib', 'node_modules', 'tsconfig.tsbuildinfo']) await assert.rejects(access(path.join(destination, 'packages/fixture', name)), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('runtime workspace matches the product closure and keeps native and package build dependencies', async () => {
  const repository = path.resolve(import.meta.dirname, '../../..')
  const { planDshRuntime } = await import(pathToFileURL(path.join(repository, 'scripts/dsh-runtime.mjs')).href)
  const plan = planDshRuntime()
  const { createRequire } = await import('node:module')
  const require = createRequire(path.join(repository, 'packages/redx-engine/package.json'))
  const yaml = require('yaml'), ts = require('typescript')
  const workspace = yaml.parse(await readFile(path.join(plan.vendorRoot, 'pnpm-workspace.yaml'), 'utf8'))
  assert.deepEqual(workspace.packages, plan.buildPackages)
  const selected = new Set(plan.buildPackages.map((directory: string) => path.resolve(plan.vendorRoot, directory)))
  for (const config of plan.tsconfigPaths) {
    const filename = path.join(plan.vendorRoot, config)
    const parsed = ts.readConfigFile(filename, ts.sys.readFile)
    assert.equal(parsed.error, undefined)
    for (const reference of parsed.config.references ?? []) {
      const target = path.resolve(path.dirname(filename), reference.path).replace(/[\\/]tsconfig(?:\.[^/\\]+)?\.json$/, '')
      assert.ok(selected.has(target), config + ' -> ' + reference.path)
    }
  }
  const root = JSON.parse(await readFile(path.join(plan.vendorRoot, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(root.devDependencies).sort(), ['@types/node', 'tsdown', 'tsx', 'typescript'])
  const pty = JSON.parse(await readFile(path.join(plan.vendorRoot, 'packages/subprocess/subprocess-local/package.json'), 'utf8'))
  assert.ok(pty.scripts.postinstall)
  assert.ok(workspace.patchedDependencies['node-pty@1.2.0-beta.15'])
})

test('DSH update API protects active runs, rejects cross-origin calls and keeps scheduling paused until restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'redx-dsh-update-'))
  await mkdir(path.join(root, 'vendor/deepseek-harness'), { recursive: true })
  await mkdir(path.join(root, 'scripts'))
  const pkg = path.join(root, 'vendor/deepseek-harness/package.json')
  await writeFile(pkg, JSON.stringify({ version: '0.1.0' }))
  await writeFile(path.join(root, 'scripts/update-dsh.mjs'), `
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
await delay(200)
const mode = await readFile('scripts/mode', 'utf8')
if (mode === 'fail') {
  console.error("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vite' imported from fixture\\n" + '    at fixture (node:internal/modules/esm/resolve:1:1)\\n'.repeat(80) + 'fixture build failed')
  process.exit(1)
}
const changed = mode === 'success'
if (changed) await writeFile('vendor/deepseek-harness/package.json', JSON.stringify({version:'0.2.0'}))
console.log('DSH_UPDATE_RESULT ' + JSON.stringify({changed, version: changed ? '0.2.0' : '0.1.0'}))
`)
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const url = `http://127.0.0.1:${(engine.server.address() as { port: number }).port}`
  const get = async () => (await fetch(url + '/runtime/dsh')).json()
  const update = (headers = {}) => fetch(url + '/runtime/dsh/update', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' })
  const settled = async () => { for (let i = 0; i < 100; i++) { const value = await get(); if (value.state && value.state !== 'running') return value; await delay(20) }; throw new Error('Update did not settle') }
  try {
    assert.equal((await get()).runningVersion, '0.1.0')
    assert.equal((await update({ Origin: 'https://other.test' })).status, 403)
    assert.equal((await update({ Origin: 'null' })).status, 403)
    assert.equal((await fetch(url + '/runtime/dsh/update', { method: 'POST' })).status, 422)
    const { project } = engine.store.createProject({ title: 'fixture', origin: 'fixture', goal: 'fixture', bootstrap: false })
    const run = engine.store.claim(project.id, 'execute', { name: 'mock', backend: 'mock' },engine.store.addStep(project.id,{description:'DSH update running guard',sourceIds:['origin']}).id)
    assert.equal((await update()).status, 409)
    engine.store.finishRun(run.id, 'cancelled')
    engine.legion.claimCommand();assert.equal((await update()).status,409);engine.legion.finishCommand({},'fixture Commander stopped before update')
    await writeFile(path.join(root, 'scripts/mode'), 'fail')
    assert.equal((await update()).status, 202); assert.equal(engine.scheduler.maintenance, true)
    assert.equal((await update()).status, 409)
    const failed = await settled()
    assert.equal(failed.state, 'failed'); assert.match(failed.message, /fixture build failed/)
    assert.match(failed.message, /Cannot find package 'vite'/)
    assert.doesNotMatch(failed.message, /at fixture/)
    assert.equal(engine.scheduler.maintenance, false)
    assert.equal(JSON.parse(await readFile(pkg, 'utf8')).version, '0.1.0')
    await writeFile(path.join(root, 'scripts/mode'), 'noop')
    assert.equal((await update()).status, 202)
    assert.equal((await settled()).restartRequired, false); assert.equal(engine.scheduler.maintenance, false)
    await writeFile(path.join(root, 'scripts/mode'), 'success')
    assert.equal((await update()).status, 202)
    const success = await settled()
    assert.equal(success.state, 'succeeded'); assert.equal(success.restartRequired, true)
    assert.equal(success.installedVersion, '0.2.0'); assert.equal(success.runningVersion, '0.1.0')
    assert.equal(engine.scheduler.maintenance, true)
    assert.equal((await update()).status, 409)
  } finally { await engine.close(); await rm(root, { recursive: true, force: true }) }
})

test('updater includes RC releases, detects source edits and leaves the runtime intact on failure', async () => {
  const url = pathToFileURL(path.resolve(import.meta.dirname, '../../../scripts/update-dsh.mjs')).href
  const { compareVersions, latestRelease, pristineDigest, sourceDigest, updateDsh } = await import(url)
  const root = await mkdtemp(path.join(os.tmpdir(), 'redx-dsh-source-'))
  const vendor = path.join(root, 'vendor/deepseek-harness')
  await mkdir(vendor, { recursive: true }); await mkdir(path.join(vendor, 'lib'))
  await writeFile(path.join(vendor, 'package.json'), JSON.stringify({ version: '0.1.0' }))
  const upstream = await sourceDigest(vendor), patch = path.join(root, 'scripts/dsh-local.patch')
  await mkdir(path.join(root, 'scripts'))
  await writeFile(patch, '--- /dev/null\n+++ b/registered.ts\n@@ -0,0 +1 @@\n+registered edit\n')
  await writeFile(path.join(vendor, 'registered.ts'), 'registered edit\n')
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify([
      { draft: true, tag_name: 'dsh-v0.3.0', html_url: 'draft' },
      { draft: false, tag_name: 'desktop-v1', html_url: 'desktop' },
      { draft: false, prerelease: true, tag_name: 'dsh-v0.1.9-rc.5', html_url: 'backport published later' },
      { draft: false, prerelease: true, tag_name: 'dsh-v0.2.0-rc.2', html_url: 'release' },
    ]))
    assert.equal((await latestRelease()).version, '0.2.0-rc.2')
    assert.deepEqual(['0.2.0', '0.10.0-alpha.1', '0.2.0-rc.10', '0.2.0-rc.2', '0.2.0-alpha.3'].sort(compareVersions), ['0.2.0-alpha.3', '0.2.0-rc.2', '0.2.0-rc.10', '0.2.0', '0.10.0-alpha.1'])
    const cache = path.join(root, '.redx/dsh-updates'), lock = path.join(cache, 'lock')
    await writeFile(path.join(vendor, 'package.json'), JSON.stringify({ version: '0.3.0' }))
    await mkdir(path.join(cache, 'update-killed'), { recursive: true })
    await writeFile(lock, String(process.pid))
    await assert.rejects(updateDsh({ root }), /Another DSH update is running/)
    // A finished child leaves a PID that no longer runs, like an update killed before its cleanup.
    await writeFile(lock, String(spawnSync(process.execPath, ['-e', '']).pid))
    assert.deepEqual(await updateDsh({ root }), { version: '0.3.0', changed: false }, 'an older published release must not downgrade')
    for (const name of [lock, path.join(cache, 'update-killed')]) await assert.rejects(access(name), { code: 'ENOENT' })
    await writeFile(path.join(vendor, 'package.json'), JSON.stringify({ version: '0.1.0' }))
    const digest = await pristineDigest(vendor, patch)
    assert.equal(digest, upstream)
    await writeFile(path.join(vendor, 'upstream.json'), JSON.stringify({ digest }))
    await writeFile(path.join(vendor, 'lib/index.js'), 'generated')
    assert.equal(await pristineDigest(vendor, patch), digest)
    await writeFile(path.join(vendor, 'local.ts'), 'local edit')
    assert.notEqual(await pristineDigest(vendor, patch), digest)
    await assert.rejects(updateDsh({ root, release: { version: '0.2.0', tag: 'dsh-v0.2.0' } }), /local changes/)
    assert.equal(JSON.parse(await readFile(path.join(vendor, 'package.json'), 'utf8')).version, '0.1.0')
    await rm(path.join(vendor, 'local.ts'))
    const source = path.join(root, 'source'); await mkdir(source)
    await writeFile(path.join(source, 'package.json'), JSON.stringify({ version: 'wrong' }))
    await assert.rejects(updateDsh({ root, source, release: { version: '0.2.0', tag: 'dsh-v0.2.0' } }), /does not match/)
    assert.equal(JSON.parse(await readFile(path.join(vendor, 'package.json'), 'utf8')).version, '0.1.0')
  } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }) }
})

test('every edit to the vendored DSH source is registered in dsh-local.patch', async () => {
  const repository = path.resolve(import.meta.dirname, '../../..'), vendor = path.join(repository, 'vendor/deepseek-harness')
  const { pristineDigest } = await import(pathToFileURL(path.join(repository, 'scripts/update-dsh.mjs')).href)
  assert.equal(await pristineDigest(vendor, path.join(repository, 'scripts/dsh-local.patch')), JSON.parse(await readFile(path.join(vendor, 'upstream.json'), 'utf8')).digest,
    'Add the vendor edit to scripts/dsh-local.patch; never re-record the digest by hand')
})
