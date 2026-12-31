# Installs Liquid on Windows (a single zero-dependency Rust binary), or updates it in place:
#   irm https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.ps1 | iex
#
# Environment variables:
#   $env:LIQUID_VERSION = 'v0.4.0'   installs that version instead of the newest
#   $env:LIQUID_BIN = 'C:\some\bin'  puts liquid.exe there instead of ~\.local\bin
#   $env:LIQUID_NO_PATH = '1'        leaves your PATH alone
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest)
$ErrorActionPreference = 'Stop'

$repo = 'https://github.com/orkestrate-dot-space/liquid'
$bin = if ($env:LIQUID_BIN) { $env:LIQUID_BIN } else { Join-Path $env:USERPROFILE '.local\bin' }
$app = if ($Rest -and $Rest.Length -gt 0) { $Rest[0] } else { '' }
$has = { param($c) [bool](Get-Command $c -ErrorAction SilentlyContinue) }
$norm = { param($p) [Environment]::ExpandEnvironmentVariables([string]$p).Trim().TrimEnd('\') }
$exe = Join-Path $bin 'liquid.exe'
$liquidCmd = (Get-Command liquid -ErrorAction SilentlyContinue).Source
if (-not $liquidCmd -and (Test-Path $exe)) { $liquidCmd = $exe }
$hadLiquid = [bool]$liquidCmd
$old = $null
if ($hadLiquid) {
  try { $old = (& $liquidCmd --version 2>$null | Out-String).Trim() } catch { $old = 'unknown' }
}
# Liquid before 0.4.0 needs replacing before it can install an app.
$oldTooOld = $false
if ($old -match '^(\d+)\.(\d+)') {
  $oldMajor = [int]$Matches[1]
  $oldMinor = [int]$Matches[2]
  if ($oldMajor -eq 0 -and $oldMinor -lt 4) { $oldTooOld = $true }
}

# There is one build for Windows. Windows 11 on Arm runs it too.
$arch = 'x64'
$base = if ($env:LIQUID_FROM) { $env:LIQUID_FROM } elseif ($env:LIQUID_VERSION) { "$repo/releases/download/$($env:LIQUID_VERSION)" } else { "$repo/releases/latest/download" }
$url = "$base/liquid-windows-$arch.zip"

$part = Join-Path ([System.IO.Path]::GetTempPath()) "liquid-install-$PID"
New-Item -ItemType Directory -Force -Path $part | Out-Null
try {
  if (-not $app -or -not $hadLiquid -or $oldTooOld) {
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    if (-not $app) { Write-Output "Downloading Liquid (windows-$arch)..." }
    $zip = Join-Path $part 'liquid.zip'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
    $sums = Join-Path $part 'SHA256SUMS'
    $haveSums = $true
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
    } catch {
      if ($env:LIQUID_FROM) { $haveSums = $false } else { throw "could not download $base/SHA256SUMS" }
    }
    if ($haveSums) {
      $asset = "liquid-windows-$arch.zip"
      $expected = $null
      foreach ($line in Get-Content $sums) {
        if ($line -match '^\s*([0-9A-Fa-f]{64})\s+\*?(.+?)\s*$' -and $Matches[2] -eq $asset) { $expected = $Matches[1].ToLowerInvariant(); break }
      }
      if (-not $expected) { throw "no checksum for $asset in SHA256SUMS" }
      $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
      if ($actual -ne $expected) { throw "checksum mismatch for $asset (expected $expected, got $actual)" }
    }
    Expand-Archive -Path $zip -DestinationPath $part -Force
    $newExe = Join-Path $part 'liquid.exe'
    if (Test-Path $exe) {
      Get-ChildItem -Path (Join-Path $bin 'liquid.exe.old-*') -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -Force -ErrorAction SilentlyContinue $_.FullName
      }
      Move-Item -Force $exe "$exe.old-$PID"
    }
    try {
      Move-Item -Force $newExe $exe
      Remove-Item -Force -ErrorAction SilentlyContinue "$exe.old-$PID"
    } catch {
      if (Test-Path "$exe.old-$PID") { Move-Item -Force -ErrorAction SilentlyContinue "$exe.old-$PID" $exe }
      throw
    }
    if (-not $app) {
      $new = (& $exe --version 2>$null | Out-String).Trim()
      if ($old) {
        Write-Output "Updated liquid $old -> $new in $exe"
        if ($old -ne $new) {
          Write-Output "Running apps stay on $old until stopped (liquid <app> stop) and restarted."
        }
      } else {
        Write-Output "Installed liquid $new to $exe"
        Write-Output "Run 'liquid --help' to get started"
      }
    }
  }
  # Commands of apps go to ~\.local\bin, also when Liquid itself is somewhere else.
  $dirs = @()
  foreach ($candidate in @($bin, (Join-Path $env:USERPROFILE '.local\bin'))) {
    if (-not ($dirs | Where-Object { (& $norm $_) -ieq (& $norm $candidate) })) { $dirs += $candidate }
  }
  foreach ($d in $dirs) {
    if (-not $env:LIQUID_NO_PATH) {
      # For every terminal from now on. Read as it is written, so that names such as %USERPROFILE% stay in it.
      $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
      $was = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      $paths = @($was -split ';' | ForEach-Object { & $norm $_ })
      if ($paths -notcontains (& $norm $d)) {
        $key.SetValue('Path', (@($d, $was) -ne '' -join ';'), 'ExpandString')
        # Setting any variable this way tells the programs that run, so that new terminals know.
        [Environment]::SetEnvironmentVariable('LIQUID_PATH_SET', $null, 'User')
        Write-Output "$d is on your PATH from now on."
      }
      $key.Close()
      $nowPaths = @($env:PATH -split ';' | ForEach-Object { & $norm $_ })
      if ($nowPaths -notcontains (& $norm $d)) { $env:PATH = "$d;$env:PATH" }
    } else {
      Write-Output "LIQUID_NO_PATH is set, so your PATH was not changed. Add $d to your PATH yourself to run liquid from other terminals."
    }
  }
  if ($app) {
    if (Test-Path $exe) {
      & (Join-Path $bin 'liquid.exe') install @Rest
    } else {
      & liquid install @Rest
    }
    # `exit` would close the window of whoever pasted this.
    if ($LASTEXITCODE) { throw "liquid install did not work ($LASTEXITCODE)" }
  }
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $part
}
