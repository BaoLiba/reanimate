#Requires -Version 5.1
<#
.SYNOPSIS
Idempotent Windows setup for BaoLiba Reanimate scripts.
Installs locked dependencies via Bun, verifies ffmpeg-static executes, and verifies Playwright Chromium launches and closes.
Safe to re-run: skips re-installation when dependencies and browsers are already healthy.
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
$bunCmd = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bunCmd) {
  $fallbackBun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
  if (Test-Path -LiteralPath $fallbackBun) {
    $env:Path = "$(Split-Path -Parent $fallbackBun);$env:Path"
    $bunCmd = Get-Command bun -ErrorAction SilentlyContinue
  }
}
if (-not $bunCmd) {
  Write-Error "Missing required dependency: bun. Install Bun for Windows (https://bun.sh) and ensure bun.exe is on PATH."
  exit 1
}
$bun = $bunCmd.Source

$lockfile = Join-Path $here 'bun.lock'
if (-not (Test-Path -LiteralPath $lockfile)) {
  Write-Error "Missing lockfile: $lockfile"
  exit 1
}

function Invoke-NativeCapture([string]$ExePath, [string[]]$Arguments) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $ExePath @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  return [PSCustomObject]@{
    ExitCode = $code
    Lines    = @($output | ForEach-Object { $_.ToString() })
  }
}

function Test-Ffmpeg([string]$ExePath) {
  if (-not (Test-Path -LiteralPath $ExePath)) { return $false }
  $res = Invoke-NativeCapture $ExePath @('-hide_banner', '-version')
  return ($res.ExitCode -eq 0 -and $res.Lines.Count -gt 0)
}

function Test-DepsHealthy([string]$Root) {
  $required = @(
    (Join-Path $Root 'node_modules\playwright\package.json'),
    (Join-Path $Root 'node_modules\pixelmatch\package.json'),
    (Join-Path $Root 'node_modules\pngjs\package.json')
  )
  foreach ($p in $required) {
    if (-not (Test-Path -LiteralPath $p)) { return $false }
  }
  $ffmpegExe = Join-Path $Root 'node_modules\ffmpeg-static\ffmpeg.exe'
  return (Test-Ffmpeg $ffmpegExe)
}

function Test-Chromium([string]$BunExe) {
  # Avoid double quotes in JS snippet because Windows PowerShell 5.1 strips unescaped quotes passed to native EXEs.
  $probe = "const { chromium } = await import('playwright'); const b = await chromium.launch(); console.log('chromium ' + b.version()); await b.close();"
  $res = Invoke-NativeCapture $BunExe @('-e', $probe)
  return [PSCustomObject]@{
    Ok     = ($res.ExitCode -eq 0)
    Output = ($res.Lines -join "`n").Trim()
  }
}

Push-Location -LiteralPath $here
try {
  $ffmpegExe = Join-Path $here 'node_modules\ffmpeg-static\ffmpeg.exe'
  if (-not (Test-DepsHealthy $here)) {
    Write-Output "Installing locked dependencies via bun install --frozen-lockfile..."
    & $bun install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) {
      throw "bun install --frozen-lockfile failed with exit code $LASTEXITCODE"
    }
    if (-not (Test-Path -LiteralPath $ffmpegExe)) {
      throw "ffmpeg-static binary missing at $ffmpegExe after install. Check network/postinstall permissions."
    }
  } else {
    Write-Output "Dependencies already healthy; skipping bun install."
  }

  $ffmpegRes = Invoke-NativeCapture $ffmpegExe @('-hide_banner', '-version')
  if ($ffmpegRes.ExitCode -ne 0 -or $ffmpegRes.Lines.Count -eq 0) {
    throw "ffmpeg-static failed to execute ($ffmpegExe, exit code $($ffmpegRes.ExitCode))"
  }
  $ffmpegVer = $ffmpegRes.Lines[0]

  $chromiumRes = Test-Chromium $bun
  if (-not $chromiumRes.Ok) {
    Write-Output "Chromium missing or unable to launch for this Playwright version; installing..."
    & $bun x playwright install chromium
    if ($LASTEXITCODE -ne 0) {
      throw "playwright install chromium failed with exit code $LASTEXITCODE"
    }
    $chromiumRes = Test-Chromium $bun
    if (-not $chromiumRes.Ok) {
      throw "Playwright Chromium still failed to launch after installation: $($chromiumRes.Output)"
    }
  }

  Write-Output $chromiumRes.Output
  Write-Output $ffmpegVer
  Write-Output "ready: $here"
} finally {
  Pop-Location
}
