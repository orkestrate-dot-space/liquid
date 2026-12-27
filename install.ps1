# Installs Liquid on Windows (a single zero-dependency Rust binary), or updates it in place:
#   irm https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.ps1 | iex
#
# Environment variables:
#   $env:LIQUID_VERSION = 'v0.2.0'   installs that version instead of the newest
#   $env:LIQUID_BIN = 'C:\some\bin'  puts liquid.exe there instead of ~\.local\bin
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
$ErrorActionPreference = 'Stop'

$repo = 'https://github.com/orkestrate-dot-space/liquid'
$bin = if ($env:LIQUID_BIN) { $env:LIQUID_BIN } else { Join-Path $env:USERPROFILE '.local\bin' }
$app = if ($Rest -and $Rest.Length -gt 0) { $Rest[0] } else { '' }
$has = { param($c) [bool](Get-Command $c -ErrorAction SilentlyContinue) }

$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'x64' }
$url = if ($env:LIQUID_FROM) { "$($env:LIQUID_FROM)/liquid-windows-$arch.zip" } elseif ($env:LIQUID_VERSION) { "$repo/releases/download/$($env:LIQUID_VERSION)/liquid-windows-$arch.zip" } else { "$repo/releases/latest/download/liquid-windows-$arch.zip" }

$part = Join-Path ([System.IO.Path]::GetTempPath()) "liquid-install-$PID"
New-Item -ItemType Directory -Force -Path $part | Out-Null
try {
  if (-not $app -or -not (& $has liquid)) {
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    Write-Output "Downloading Liquid (windows-$arch)..."
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile (Join-Path $part 'liquid.zip')
    Expand-Archive -Path (Join-Path $part 'liquid.zip') -DestinationPath $part -Force
    Move-Item -Force (Join-Path $part 'liquid.exe') (Join-Path $bin 'liquid.exe')
    Write-Output "Installed Liquid in $(Join-Path $bin 'liquid.exe')"
  }
  $env:PATH = "$bin;$env:PATH"
  if ($app) {
    & (Join-Path $bin 'liquid.exe') install @Rest
    exit $LASTEXITCODE
  }
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $part
}
