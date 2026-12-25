#!/usr/bin/env pwsh
# Start the Node runtime on Windows; start-redx.cmd installs its locked dependencies.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$config = if ($env:REDX_CONFIG_PATH) { $env:REDX_CONFIG_PATH } else { Join-Path $root 'redx.yaml' }
if (-not (Test-Path $config)) {
    Copy-Item (Join-Path $root 'redx.local.example.yaml') $config
}
& npm ci --prefix $root
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& (Join-Path $root 'node_modules/.bin/playwright.cmd') install chromium
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& (Join-Path $PSScriptRoot 'start-redx.cmd') --config $config @args
exit $LASTEXITCODE
