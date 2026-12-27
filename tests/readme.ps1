# Smoke-tests the installed release binary on Windows without Liquid or Bun:
#   tests/readme.ps1 ADDRESS
# where ADDRESS serves install.ps1 and liquid-windows-<arch>.zip.
param([string]$from)
$ErrorActionPreference = 'Stop'
$env:LIQUID_FROM = $from
$there = Join-Path ([IO.Path]::GetTempPath()) ('readme-' + [guid]::NewGuid())
New-Item -ItemType Directory $there | Out-Null
Set-Location $there

function Try-It($code) {
  $ErrorActionPreference = 'Continue'
  $script:out = (Invoke-Expression $code 2>&1 | Out-String)
  Write-Host $script:out
}
function Says($text) {
  if (-not $script:out.Contains($text)) { throw "MISSING: $text" }
  Write-Host "ok: $text"
}

$bin = Join-Path $env:USERPROFILE '.local\bin'
Try-It "irm '$from/install.ps1' | iex"; Says 'Installed Liquid'
$env:PATH = "$bin;$env:PATH"

Try-It 'liquid --version'
Try-It 'liquid list'; Says 'No apps yet.'

# Re-running installer upgrades cleanly in place.
Try-It "irm '$from/install.ps1' | iex"; Says 'Installed Liquid'

# If python3 is present, verify Form A direct starter works with zero Bun.
if (Get-Command python3 -ErrorAction SilentlyContinue) {
  Try-It 'liquid init hello'; Says 'Made hello a Liquid app'
  Set-Location (Join-Path $there 'hello')
  Try-It '.\hello.cmd hi'; Says 'hello world'
  Try-It '.\hello.cmd stop'; Says 'Stopped hello.'
  Set-Location $there
}

Write-Host 'all release smoke checks passed on Windows'
