import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const profile = JSON.parse(readFileSync(new URL('../profiles/redx/dsh-packages.json', import.meta.url), 'utf8'))
const packageGlobs = ['vendor/*/package.json', 'packages/*/*/package.json', 'native/system/package.json', 'native/system/packages/*/package.json', 'apps/*/package.json']
const dependencyFields = ['dependencies', 'peerDependencies', 'optionalDependencies']

function readTsconfigReferences(filename) {
  if (!existsSync(filename)) return []
  const raw = readFileSync(filename, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(raw).references ?? []
}

export function planDshRuntime(dshRoot = process.env.REDX_DSH_PACKAGE_ROOT ?? join(repositoryRoot, 'vendor/deepseek-harness')) {
  const vendorRoot = resolve(dshRoot)
  const packages = new Map()
  const names = new Map()
  for (const manifest of globSync(packageGlobs, { cwd: vendorRoot })) {
    const directory = dirname(manifest).replaceAll('\\', '/')
    const pkg = JSON.parse(readFileSync(join(vendorRoot, manifest), 'utf8'))
    packages.set(directory, pkg)
    names.set(pkg.name, directory)
  }

  function closure(seeds, followTsconfig = false) {
    const selected = new Set(seeds)
    for (const directory of selected) {
      const pkg = packages.get(directory)
      if (!pkg) throw new Error(`DSH profile package not found: ${directory}`)
      for (const field of dependencyFields) {
        for (const [name, version] of Object.entries(pkg[field] ?? {})) {
          const dependency = names.get(name)
          if (dependency) selected.add(dependency)
          else if (/^(workspace|link):/.test(version)) throw new Error(`Missing DSH workspace dependency: ${directory} -> ${name}`)
        }
      }
      if (followTsconfig) {
        const configPath = join(vendorRoot, directory, 'tsconfig.json')
        for (const reference of readTsconfigReferences(configPath)) {
          const target = resolve(dirname(configPath), reference.path).replace(/[\\/]tsconfig(?:\.[^/\\]+)?\.json$/, '')
          const dependency = relative(vendorRoot, target).replaceAll('\\', '/')
          if (packages.has(dependency)) selected.add(dependency)
          else throw new Error(`Missing DSH tsconfig reference: ${directory} -> ${reference.path}`)
        }
      }
    }
    return [...selected].sort()
  }

  const runtimePackages = closure(profile.runtime)
  // Follow tsconfig project references so type-only upstream workspace deps stay in the build closure.
  const buildPackages = closure([...runtimePackages, ...profile.build], true)
  return {
    vendorRoot,
    runtimePackages,
    buildPackages,
    tsconfigPaths: buildPackages.map(directory => `${directory}/tsconfig.json`).filter(config => existsSync(join(vendorRoot, config))),
    bundlePackages: buildPackages.filter(directory => !directory.startsWith('native/')),
  }
}


// Project the upstream source once during vendoring; ordinary installs use this workspace directly.
export function prepareDshRuntime(dshRoot) {
  const plan = planDshRuntime(dshRoot)
  const names = new Set(plan.buildPackages.map(directory => JSON.parse(readFileSync(join(plan.vendorRoot, directory, 'package.json'), 'utf8')).name))
  const save = (filename, value) => writeFileSync(filename, JSON.stringify(value, null, 2) + '\n')
  for (const directory of plan.buildPackages) {
    const filename = join(plan.vendorRoot, directory, 'package.json')
    const pkg = JSON.parse(readFileSync(filename, 'utf8'))
    for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
      if (/^(workspace|link):/.test(version) && !names.has(name)) delete pkg.devDependencies[name]
    }
    save(filename, pkg)
  }
  const filename = join(plan.vendorRoot, 'package.json')
  const pkg = JSON.parse(readFileSync(filename, 'utf8'))
  delete pkg.workspaces
  pkg.scripts = { 'build:native-system': 'tsx native/system/scripts/build.ts --host-addon-only' }
  pkg.devDependencies = Object.fromEntries(['@types/node', 'tsdown', 'tsx', 'typescript'].map(name => [name, pkg.devDependencies[name]]))
  save(filename, pkg)
  save(join(plan.vendorRoot, 'tsconfig.host.json'), { extends: './tsconfig.base.json', files: [], references: plan.tsconfigPaths.map(path => ({ path: './' + path })) })
  const workspace = join(plan.vendorRoot, 'pnpm-workspace.yaml')
  const source = readFileSync(workspace, 'utf8')
  const projected = source.replace(/^packages:[\s\S]*?(?=^[^\s#])/m, 'packages:\n' + plan.buildPackages.map(directory => '  - ' + directory).join('\n') + '\n\n')
  writeFileSync(workspace, projected.replace(/(^patchedDependencies:\n)([\s\S]*?)(?=^\S|(?![\s\S]))/m, (_, heading, patches) =>
    heading + patches.split('\n').filter(line => {
      if (!line.trim() || profile.patchedPackages.some(name => line.includes(name + '@'))) return true
      rmSync(join(plan.vendorRoot, line.slice(line.indexOf(': ') + 2).trim()))
      return false
    }).join('\n')))
  return plan
}

function pnpm(vendorRoot, args) {
  const result = spawnSync(process.execPath, [join(repositoryRoot, 'scripts/dsh-pnpm.mjs'), ...args], {
    cwd: vendorRoot,
    env: { ...process.env, REDX_DSH_PACKAGE_ROOT: vendorRoot },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`pnpm ${args[0]} failed (${result.signal ?? result.status})`)
}

// Installed dependencies embed absolute paths and native binaries, so they are valid only for this location, platform and DSH source.
function fingerprint(vendorRoot) {
  const hash = createHash('sha256').update(`${vendorRoot}\0${process.platform}-${process.arch}\0`)
  for (const filename of ['vendor/deepseek-harness/upstream.json', 'scripts/dsh-local.patch']) hash.update(readFileSync(join(repositoryRoot, filename)))
  return hash.digest('hex')
}
const stampFile = (vendorRoot, name) => join(vendorRoot, 'node_modules', `.redx-${name}`)
const stamped = (vendorRoot, name) => existsSync(stampFile(vendorRoot, name)) && readFileSync(stampFile(vendorRoot, name), 'utf8') === fingerprint(vendorRoot)
export const stampDsh = (vendorRoot, name) => writeFileSync(stampFile(vendorRoot, name), fingerprint(vendorRoot))

export function installDsh(plan, lockfile = '--frozen-lockfile') {
  for (const directory of ['.', ...plan.buildPackages]) rmSync(join(plan.vendorRoot, directory, 'node_modules'), { recursive: true, force: true })
  pnpm(plan.vendorRoot, ['install', lockfile])
  stampDsh(plan.vendorRoot, 'install')
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!['plan', 'check', 'install', 'build'].includes(command) || args.length) throw new Error('Usage: node scripts/dsh-runtime.mjs plan|check|install|build')
  const plan = planDshRuntime()
  if (command === 'check') {
    process.exitCode = stamped(plan.vendorRoot, 'build') && existsSync(join(plan.vendorRoot, 'packages/boot/app-boot/lib/index.js')) ? 0 : 1
    return
  }
  if (command === 'install') return installDsh(plan)
  if (command === 'plan') {
    console.log(JSON.stringify(plan, null, 2))
    return
  }
  if (!stamped(plan.vendorRoot, 'install')) installDsh(plan)
  pnpm(plan.vendorRoot, ['run', 'build:native-system'])
  pnpm(plan.vendorRoot, ['exec', 'node', '--max-old-space-size=4096', 'node_modules/typescript/bin/tsc', '-b', 'tsconfig.host.json'])
  const require = createRequire(join(plan.vendorRoot, 'package.json'))
  const { build } = await import(pathToFileURL(require.resolve('tsdown')).href)
  await build({
    cwd: plan.vendorRoot,
    workspace: { include: plan.bundlePackages },
    env: { DSH_BUILD_FACE: 'host' },
  })
  stampDsh(plan.vendorRoot, 'build')
}

if (import.meta.main) await main()
