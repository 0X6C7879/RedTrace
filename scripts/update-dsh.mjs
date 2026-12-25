import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readlink, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { existsSync, lstatSync } from 'node:fs'
import { installDsh, prepareDshRuntime, planDshRuntime, stampDsh } from './dsh-runtime.mjs'

const repository = fileURLToPath(new URL('../', import.meta.url))
const ignored = new Set(['node_modules', 'lib', '.git', 'dist', 'bin'])
const json = async filename => JSON.parse(await readFile(filename, 'utf8'))
const save = (filename, value) => writeFile(filename, JSON.stringify(value, null, 2) + '\n')

export async function sourceDigest(root) {
  const hash = createHash('sha256')
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (ignored.has(entry.name) || entry.name.endsWith('.tsbuildinfo') || entry.name === 'upstream.json') continue
      const filename = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(filename)
      else if (entry.isSymbolicLink()) { hash.update(path.relative(root, filename).replaceAll('\\', '/')); hash.update('\0link\0'); hash.update(await readlink(filename)); hash.update('\0') }
      else if (entry.isFile()) { hash.update(path.relative(root, filename).replaceAll('\\', '/')); hash.update('\0'); hash.update(await readFile(filename)); hash.update('\0') }
    }
  }
  await walk(root)
  return hash.digest('hex')
}

/** Digest of the vendored tree with dsh-local.patch reversed, so every RedX edit must live in the patch. */
export async function pristineDigest(vendor, patch) {
  const copy = await mkdtemp(path.join(os.tmpdir(), 'redx-dsh-pristine-'))
  try {
    await cp(vendor, copy, { recursive: true, verbatimSymlinks: true, filter: filename => filename === vendor || !ignored.has(path.basename(filename)) })
    await run('git', ['apply', '-R', patch], copy)
    return await sourceDigest(copy)
  } finally { await rm(copy, { recursive: true, force: true }) }
}

/** Numeric version order; `~` keeps a final release above its alpha/beta/rc builds. */
export function compareVersions(a, b) {
  const parts = version => version.match(/^(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)\.(\d+))?$/).slice(1).map((part, index) => index === 3 ? part ?? '~' : Number(part ?? 0))
  const left = parts(a), right = parts(b), index = left.findIndex((part, i) => part !== right[i])
  return index < 0 ? 0 : left[index] < right[index] ? -1 : 1
}

export async function latestRelease() {
  // GitHub's /releases/latest excludes prereleases; DSH currently publishes RCs.
  const response = await fetch('https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=30', { signal: AbortSignal.timeout(30000), headers: { Accept: 'application/vnd.github+json' } })
  if (!response.ok) throw new Error(`GitHub release check failed (${response.status})`)
  // GitHub orders by publish date, so a backport can precede a higher version.
  const release = (await response.json()).filter(item => !item.draft && /^dsh-v\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/.test(item.tag_name))
    .sort((a, b) => compareVersions(b.tag_name.slice(5), a.tag_name.slice(5)))[0]
  if (!release) throw new Error('No DSH release found')
  return { version: release.tag_name.slice(5), tag: release.tag_name, url: release.html_url }
}

function run(command, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit', shell: process.platform === 'win32' && command.endsWith('.cmd'), timeout: 20 * 60 * 1000 })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${command} failed (${signal ?? code})`)))
  })
}

export async function prepareRuntime(source, destination) {
  await mkdir(destination, { recursive: true })
  // Vendor only the runtime+build closure; planDshRuntime throws if the profile no longer matches upstream.
  const kept = new Set(planDshRuntime(source).buildPackages)
  const keptPackageGroups = new Set([...kept].filter(dir => dir.startsWith('packages/')).map(dir => dir.split('/').slice(0, 2).join('/')))
  const inClosure = filename => {
    const rel = path.relative(source, filename).replaceAll('\\', '/')
    const parts = rel.split('/')
    if (parts[0] === 'packages') {
      if (parts.length === 1) return true
      if (parts.length === 2) return keptPackageGroups.has(rel) || !lstatSync(filename).isDirectory()
      return kept.has(parts.slice(0, 3).join('/'))
    }
    if (parts[0] === 'vendor') {
      if (parts.length === 1) return true
      return kept.has(parts.slice(0, 2).join('/')) || (parts.length === 2 && !lstatSync(filename).isDirectory())
    }
    return true
  }
  for (const name of ['packages', 'vendor', 'native', 'patches']) await cp(path.join(source, name), path.join(destination, name), { recursive: true, verbatimSymlinks: true, filter: filename => inClosure(filename) && !['tests', 'test', 'docs', '.agents', '.claude', 'lib', 'node_modules'].includes(path.basename(filename)) && !/^README(?:\.|$)/.test(path.basename(filename)) && !filename.endsWith('.tsbuildinfo') })
  await cp(path.join(source, 'scripts/types'), path.join(destination, 'scripts/types'), { recursive: true })
  if (existsSync(path.join(source, 'scripts/workspace-package-globs.ts'))) await cp(path.join(source, 'scripts/workspace-package-globs.ts'), path.join(destination, 'scripts/workspace-package-globs.ts'))
  for (const name of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', '.gitignore', '.gitattributes', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'tsconfig.base.client.json', 'tsconfig.json', 'tsconfig.host.json', 'tsconfig.client.json', 'tsdown.config.ts']) await cp(path.join(source, name), path.join(destination, name))
  prepareDshRuntime(destination)
  await run('git', ['apply', '--check', path.join(repository, 'scripts/dsh-local.patch')], destination)
  await run('git', ['apply', path.join(repository, 'scripts/dsh-local.patch')], destination)
}

/** The lock records its owner so that a killed update cannot block every later one. */
async function acquireLock(lock) {
  try { return await writeFile(lock, String(process.pid), { flag: 'wx' }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  try { process.kill(Number(await readFile(lock, 'utf8')), 0) }
  catch (error) {
    if (error.code !== 'ESRCH') throw error
    await rm(lock)
    return writeFile(lock, String(process.pid), { flag: 'wx' })
  }
  throw new Error('Another DSH update is running')
}

export async function updateDsh({ root = repository, source, release = undefined } = {}) {
  const vendor = path.join(root, 'vendor/deepseek-harness'), patch = path.join(root, 'scripts/dsh-local.patch'), cache = path.join(root, '.redx/dsh-updates')
  await mkdir(cache, { recursive: true })
  const lock = path.join(cache, 'lock')
  await acquireLock(lock)
  let work
  try {
    const current = await json(path.join(vendor, 'package.json'))
    // Holding the lock with an intact runtime means any staging directory belongs to a killed update.
    for (const name of await readdir(cache)) if (name.startsWith('update-')) await rm(path.join(cache, name), { recursive: true, force: true })
    const requested = release
    release ??= await latestRelease()
    if (requested ? current.version === release.version : compareVersions(current.version, release.version) >= 0) return { version: current.version, changed: false }
    const originalDigest = await sourceDigest(vendor)
    let recorded
    try { recorded = await json(path.join(vendor, 'upstream.json')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (recorded && recorded.digest !== await pristineDigest(vendor, patch)) throw new Error('DSH source has local changes; add them to scripts/dsh-local.patch before updating')
    work = await mkdtemp(path.join(cache, 'update-'))
    if (!source) {
      console.log('Downloading ' + release.tag)
      const archive = path.join(work, 'upstream.tgz')
      // Give up on a stalled connection, not on a slow one: a total deadline rejected healthy downloads.
      await run('curl', ['-fsSL', '--connect-timeout', '30', '--speed-limit', '1024', '--speed-time', '30', '--retry', '3', '-o', archive, `https://api.github.com/repos/deepseek-ai/deepseek-harness/tarball/${release.tag}`], root)
      source = path.join(work, 'source'); await mkdir(source)
      await run('tar', ['-xzf', archive, '-C', source, '--strip-components=1'], root)
    }
    if ((await json(path.join(source, 'package.json'))).version !== release.version) throw new Error('Downloaded version does not match the release')
    const stage = path.join(work, 'stage'), candidate = path.join(stage, 'vendor/deepseek-harness')
    console.log('Preparing runtime and applying RedX patches')
    await prepareRuntime(source, candidate)
    await cp(path.join(root, 'packages/redx-dsh'), path.join(stage, 'packages/redx-dsh'), { recursive: true, filter: filename => !['lib', 'node_modules'].includes(path.basename(filename)) })
    await cp(path.join(root, 'packages/redx-engine'), path.join(stage, 'packages/redx-engine'), { recursive: true, filter: filename => !['node_modules'].includes(path.basename(filename)) })
    await mkdir(path.join(stage, 'scripts'), { recursive: true })
    await cp(path.join(root, 'scripts/build-native.mjs'), path.join(stage, 'scripts/build-native.mjs'))
    await symlink(path.join(root, 'packages/redx-engine/node_modules'), path.join(stage, 'packages/redx-engine/node_modules'), 'junction')
    for (const [name, type] of [['static', 'junction'], ['skills', 'junction'], ['.dockerignore', 'file']]) {
      if (existsSync(path.join(root, name))) await symlink(path.join(root, name), path.join(stage, name), type)
    }
    console.log('Installing dependencies')
    installDsh(planDshRuntime(candidate), '--no-frozen-lockfile')
    console.log('Building DSH and RedX')
    await run(process.execPath, [path.join(root, 'scripts/dsh-runtime.mjs'), 'build'], candidate, { REDX_DSH_PACKAGE_ROOT: candidate })
    await run(process.execPath, [path.join(candidate, 'node_modules/typescript/bin/tsc'), '-p', path.join(stage, 'packages/redx-dsh/tsconfig.json')], stage)
    console.log('Checking runtime compatibility')
    await run(process.execPath, ['--test', ...((await readdir(path.join(stage, 'packages/redx-dsh/test'))).filter(name => name.endsWith('.test.mjs')).map(name => path.join(stage, 'packages/redx-dsh/test', name)))], root, { REDX_SOURCE_ROOT: root, REDX_DSH_ROOT: stage })
    // Engine tests load the candidate runtime through REDX_DSH_ROOT; dsh-update.test.ts covers this script instead, and knowledge-offline.test.ts only needs the optional Python runtime.
    const engineTests = path.join(root, 'packages/redx-engine/test')
    await run(process.execPath, ['--test', ...(await readdir(engineTests)).filter(name => name.endsWith('.test.ts') && !['dsh-update.test.ts', 'knowledge-offline.test.ts'].includes(name)).map(name => path.join(engineTests, name))], root, { REDX_DSH_ROOT: stage })
    await run(process.execPath, [path.join(root, 'scripts/check-dsh-runtime.mjs'), stage], root)
    await save(path.join(candidate, 'upstream.json'), { ...release, digest: await pristineDigest(candidate, path.join(repository, 'scripts/dsh-local.patch')) })
    if (await sourceDigest(vendor) !== originalDigest) throw new Error('DSH source changed during the update; current version retained')
    console.log('Activating verified runtime')
    const lib = path.join(root, 'packages/redx-dsh/lib'), previousLib = path.join(work, 'previous-lib')
    await rename(vendor, path.join(work, 'previous-dsh'))
    let installed = false, libSaved = false
    try {
      await rename(candidate, vendor); installed = true
      await rename(lib, previousLib); libSaved = true
      await rename(path.join(stage, 'packages/redx-dsh/lib'), lib)
      // Shims and Windows junctions still point into the staging directory; relink them at the final path.
      const plan = planDshRuntime(vendor)
      installDsh(plan); stampDsh(plan.vendorRoot, 'build')
    } catch (error) {
      if (libSaved) { await rm(lib, { recursive: true, force: true }); await rename(previousLib, lib) }
      if (installed) await rename(vendor, candidate)
      await rename(path.join(work, 'previous-dsh'), vendor)
      throw error
    }
    return { version: release.version, changed: true }
  } finally {
    if (work) await rm(work, { recursive: true, force: true })
    await rm(lock, { force: true })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { root: { type: 'string' }, source: { type: 'string' }, version: { type: 'string' } } })
  try {
    const release = values.version ? { version: values.version, tag: 'dsh-v' + values.version, url: `https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${values.version}` } : undefined
    console.log('DSH_UPDATE_RESULT ' + JSON.stringify(await updateDsh({ root: values.root, source: values.source, release })))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
