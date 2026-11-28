import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = new URL('..', import.meta.url)
const corepack = fileURLToPath(new URL('node_modules/corepack/dist/corepack.js', repositoryRoot))
const managerBin = fileURLToPath(new URL('node_modules/.bin/', repositoryRoot))
const dshRoot = process.env.REDTRACE_DSH_PACKAGE_ROOT
  ? resolve(process.env.REDTRACE_DSH_PACKAGE_ROOT)
  : resolve(fileURLToPath(new URL('vendor/deepseek-harness', repositoryRoot)))
const manager = JSON.parse(readFileSync(join(dshRoot, 'package.json'), 'utf8')).packageManager
if (!/^pnpm@\d+\.\d+\.\d+$/.test(manager)) throw new Error('Invalid DSH package manager')
const shimDir = mkdtempSync(join(tmpdir(), 'redtrace-corepack-'))
writeFileSync(join(shimDir, 'pnpm'), `#!/bin/sh\nexec corepack ${manager} "$@"\n`)
chmodSync(join(shimDir, 'pnpm'), 0o755)
writeFileSync(join(shimDir, 'pnpm.cmd'), `@echo off\r\ncorepack ${manager} %*\r\n`)

let result
try {
  const command = process.argv[2]
  const pnpmOptions = command === 'install' ? [] : ['--config.frozen-lockfile=false']
  result = spawnSync(
    process.execPath,
    [corepack, manager, ...pnpmOptions, '--dir', dshRoot, ...process.argv.slice(2)],
    {
      cwd: dshRoot,
      env: {
        ...process.env,
        CI: 'true',
        ...(command === 'install'
          ? {}
          : { PNPM_CONFIG_FROZEN_LOCKFILE: 'false', npm_config_frozen_lockfile: 'false' }),
        PATH: `${shimDir}${delimiter}${managerBin}${delimiter}${process.env.PATH ?? ''}`,
      },
      stdio: 'inherit',
    },
  )
} finally {
  rmSync(shimDir, { recursive: true, force: true })
}

if (result.error) throw result.error
process.exit(result.status ?? 1)
