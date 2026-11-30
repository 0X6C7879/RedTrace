import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { runInNewContext } from 'node:vm'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

test('platform launchers use the native DSH host without Python', () => {
  const root = path.resolve(import.meta.dirname, '../../..')
  for (const name of ['start-redtrace.cmd', 'start-redtrace.sh']) {
    const source = readFileSync(path.join(root, name), 'utf8')
    assert.match(source, /Node\.js 24\.22\.3/)
    assert.match(source, /(?:run-redtrace-node\.mjs|\$RUN_SCRIPT)["']? --root/)
    assert.doesNotMatch(source, /\b(?:python|uv run|uv sync)\b/i)
  }
  const shell = readFileSync(path.join(root, 'start-redtrace.sh'), 'utf8')
  assert.match(shell, /REDTRACE_DSH_ROOT/)
  assert.match(shell, /ENGINE_RUNTIME=.*packages\/redtrace-engine/)
  assert.match(shell, /REDTRACE_SOURCE_ROOT/)
  assert.match(shell, /REDTRACE_DATA_ROOT/)
  const launcher = readFileSync(path.join(root, 'scripts/run-redtrace-node.mjs'), 'utf8')
  assert.match(launcher, /database: path\.join\(managed, 'engine\.db'\)/)
  assert.match(launcher, /RedTrace ready at/)
  assert.doesNotMatch(launcher, /if \(!values\.compat\)/)
  assert.match(readFileSync(path.join(root, 'packages/redtrace-engine/src/cli.ts'), 'utf8'), /run-redtrace-node\.mjs/)
  const cordis = readFileSync(path.join(root, 'packages/redtrace-engine/compat/cordis.mjs'), 'utf8')
  assert.match(cordis, /database: options\.database/)
  assert.match(cordis, /sessionRoot: path\.join\(managed, 'sessions'\)/)
})

test('native launcher fails on an occupied port without reporting ready', { timeout: 30_000 }, async t => {
  const root = path.resolve(import.meta.dirname, '../../..'), work = mkdtempSync(path.join(os.tmpdir(), 'redtrace-port-'))
  const server = createServer()
  let child: ReturnType<typeof spawn> | undefined, closed: Promise<void> | undefined
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(work, { recursive: true, force: true })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address(); assert.ok(address && typeof address === 'object')
  child = spawn(process.execPath, [path.join(root, 'scripts/run-redtrace-node.mjs'), '--root', work, '--host', '127.0.0.1', '--port', String(address.port), '--mock'], {
    cwd: work, env: { ...process.env, REDTRACE_SOURCE_ROOT: root, REDTRACE_DSH_ROOT: root, REDTRACE_DATA_ROOT: path.join(work, '.redtrace') },
    signal: t.signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = '', code: number | null = null, signal: NodeJS.Signals | null = null, error: Error | undefined
  child.stdout!.on('data', chunk => { stdout += chunk; if (stdout.includes('RedTrace ready at')) child!.kill('SIGKILL') })
  child.stderr!.on('data', chunk => { stderr += chunk })
  child.once('error', reason => { error = reason })
  closed = new Promise(resolve => child!.once('close', (exitCode, exitSignal) => { code = exitCode; signal = exitSignal; resolve() }))
  await closed
  assert.ifError(error)
  assert.match(stdout + stderr, /EADDRINUSE/)
  assert.doesNotMatch(stdout + stderr, /RedTrace ready at/)
  assert.equal(signal, null, stderr)
  assert.notEqual(code, null)
  assert.notEqual(code, 0, stderr)
})

test('launcher keeps native build, host and session code in the selected runtime with separate source assets', t => {
  const root = path.resolve(import.meta.dirname, '../../..')
  const work = mkdtempSync(path.join(os.tmpdir(), 'redtrace-profile-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const launcher = path.join(work, 'launcher'), source = path.join(work, 'source'), code = path.join(work, 'code'), managed = path.join(work, 'data')
  for (const directory of [path.join(launcher, 'scripts'), path.join(launcher, 'packages/redtrace-engine'), path.join(source, 'profiles/redtrace'), path.join(code, 'scripts'), path.join(code, 'vendor/deepseek-harness/packages/boot/app-boot/lib')]) mkdirSync(directory, { recursive: true })
  symlinkSync(path.join(root, 'packages/redtrace-engine/src'), path.join(launcher, 'packages/redtrace-engine/src'), 'junction')
  copyFileSync(path.join(root, 'scripts/run-redtrace-node.mjs'), path.join(launcher, 'scripts/run-redtrace-node.mjs'))
  // Native compilation and Cordis boot are separate boundaries; exercise the actual launcher's profile generation.
  writeFileSync(path.join(launcher, 'scripts/build-native.mjs'), "throw new Error('launcher builder selected')")
  writeFileSync(path.join(code, 'scripts/build-native.mjs'), "console.log('NATIVE ' + import.meta.url)")
  writeFileSync(path.join(code, 'package.json'), '{"type":"module"}')
  writeFileSync(path.join(code, 'vendor/deepseek-harness/packages/boot/app-boot/lib/index.js'), `import { readFile } from 'node:fs/promises';
export function installFailLoud() {}
export async function boot(name, profile) { console.log('PROFILE ' + JSON.stringify(await readFile(profile, 'utf8'))); return { fiber: { async dispose() {} } }; }`)
  const profile = readFileSync(path.join(root, 'profiles/redtrace/node.cordis.yml'), 'utf8')
  writeFileSync(path.join(source, 'profiles/redtrace/node.cordis.yml'), profile)
  const stdout = execFileSync(process.execPath, [path.join(launcher, 'scripts/run-redtrace-node.mjs'), '--root', work], {
    env: { ...process.env, REDTRACE_SOURCE_ROOT: source, REDTRACE_DSH_ROOT: code, REDTRACE_DATA_ROOT: managed }, encoding: 'utf8',
  })
  assert.equal(stdout.split('\n').find(line => line.startsWith('NATIVE ')), 'NATIVE ' + pathToFileURL(realpathSync(path.join(code, 'scripts/build-native.mjs'))).href)
  const emitted = JSON.parse(stdout.split('\n').find(line => line.startsWith('PROFILE '))!.slice(8))
  const entries = parse(emitted, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] })
  for (const entry of entries) assert.ok(entry.name.startsWith(code.replaceAll('\\', '/') + '/'), entry.name)
  assert.equal(readFileSync(path.join(source, 'profiles/redtrace/node.cordis.yml'), 'utf8'), profile)
})

test('Node version checks accept newer majors without a Node 24 ceiling', () => {
  const root = path.resolve(import.meta.dirname, '../../..')
  for (const filename of ['package.json', 'packages/redtrace-engine/package.json']) {
    const manifest = JSON.parse(readFileSync(path.join(root, filename), 'utf8'))
    const lock = JSON.parse(readFileSync(path.join(root, filename.replace('package.json', 'package-lock.json')), 'utf8'))
    assert.equal(manifest.engines.node, lock.packages[''].engines.node)
    assert.match(manifest.engines.node, /^\^24\.22\.3 \|\| >=26\.13\.1$/)
  }
  for (const filename of ['scripts/run-redtrace-node.mjs', 'packages/redtrace-engine/src/index.ts']) {
    const source = readFileSync(path.join(root, filename), 'utf8')
    const guard = source.match(/const \[major, minor, patch\] = process\.versions\.node[^\n]+\n\s*if \([^\n]+/)
    assert.ok(guard, `${filename} must check the runtime minimum`)
    for (const node of ['24.22.3', '24.23.0', '26.13.1', '26.14.0', '28.0.0']) {
      assert.doesNotThrow(() => runInNewContext(guard[0], { process: { versions: { node } } }), `${filename}: ${node}`)
    }
    for (const node of ['20.19.0', '22.23.5', '24.22.2', '25.0.0', '26.13.0']) {
      assert.throws(() => runInNewContext(guard[0], { process: { versions: { node } } }), /24\.22\.3/)
    }
  }
})

test('Unix launcher accepts newer Node majors', { skip: process.platform === 'win32' }, () => {
  const source = readFileSync(path.resolve(import.meta.dirname, '../../../start-redtrace.sh'), 'utf8')
  const check = source.match(/node_is_supported\(\) \{[\s\S]*?\n\}/)
  assert.ok(check)
  const cases: Array<[string, string]> = [['20.19.0', 'no'], ['22.23.5', 'no'], ['24.22.2', 'no'], ['24.22.3', 'yes'], ['24.23.0', 'yes'], ['25.0.0', 'no'], ['26.13.0', 'no'], ['26.13.1', 'yes'], ['26.14.0', 'yes'], ['27.0.0', 'yes']]
  for (const [version, expected] of cases) {
    const result: string = execFileSync('bash', ['-c', `${check[0]}\nnode_version="$1"\nnode() { printf 'v%s\\n' "$node_version"; }\nif node_is_supported node; then printf yes; else printf no; fi`, 'node-version-test', version], { encoding: 'utf8' })
    assert.equal(result, expected, version)
  }
})

test('DSH package manager runs without a global Corepack command', () => {
  const root = path.resolve(import.meta.dirname, '../../..')
  const expected = JSON.parse(readFileSync(path.join(root, 'vendor/deepseek-harness/package.json'), 'utf8')).packageManager.split('@')[1]
  const version = execFileSync(process.execPath, [path.join(root, 'scripts/dsh-pnpm.mjs'), '--version'], {
    env: { ...process.env, PATH: path.dirname(process.execPath) }, encoding: 'utf8',
  })
  assert.equal(version.trim(), expected)
})

test('CI builds the native DSH runtime before Engine checks and tests', () => {
  const root = path.resolve(import.meta.dirname, '../../..')
  const steps = parse(readFileSync(path.join(root, '.github/workflows/dsh-mainline.yml'), 'utf8')).jobs.test.steps
  const runs = steps.map((step: { run?: string }) => step.run)
  const requirements = runs.indexOf('python -m pip install -r tools/knowledge/requirements.txt')
  assert.ok(requirements >= 0 && requirements < runs.indexOf('npm test --prefix packages/redtrace-engine'))
  assert.equal(steps.find((step: { run?: string }) => step.run === 'npm test --prefix packages/redtrace-engine').env.REDTRACE_KNOWLEDGE_PYTHON, '${{ steps.python.outputs.python-path }}')
  const install = runs.indexOf('npm run dsh:install'), build = runs.indexOf('npm run dsh:build')
  assert.ok(install >= 0 && build > install, 'DSH must install before building')
  for (const command of ['npm run check --prefix packages/redtrace-engine', 'npm test --prefix packages/redtrace-engine', 'npm run dsh:test']) {
    assert.ok(runs.indexOf(command) > build, `${command} must run after DSH build`)
  }
})
