<#
.SYNOPSIS
  Stop only processes recorded by a successful MF04 isolated-runtime start.
.DESCRIPTION
  Validates the runtime marker, process ownership manifest, PID, executable path,
  and process start time before terminating the owned process tree.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RuntimeDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail-Mf04([string]$Code) {
  throw [System.Exception]::new($Code)
}

try {
  $tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
  $full = [System.IO.Path]::GetFullPath($RuntimeDirectory).TrimEnd('\')
  if (-not $full.StartsWith($tempBase + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_DIRECTORY_OUTSIDE_TEMP'
  }
  $leaf = Split-Path -Leaf $full
  if (-not $leaf.StartsWith('mf04-7-2-runtime-', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_DIRECTORY_UNKNOWN'
  }

  $runtimeMarkerPath = Join-Path $full '.mf04-isolated-runtime.json'
  $processMarkerPath = Join-Path $full '.mf04-runtime-processes.json'
  if (-not (Test-Path -LiteralPath $runtimeMarkerPath -PathType Leaf)) { Fail-Mf04 'RUNTIME_MARKER_MISSING' }
  if (-not (Test-Path -LiteralPath $processMarkerPath -PathType Leaf)) { Fail-Mf04 'PROCESS_OWNERSHIP_MANIFEST_MISSING' }

  $runtimeMarker = Get-Content -LiteralPath $runtimeMarkerPath -Raw | ConvertFrom-Json -ErrorAction Stop
  $processMarker = Get-Content -LiteralPath $processMarkerPath -Raw | ConvertFrom-Json -ErrorAction Stop
  if ($runtimeMarker.marker -ne 'nusantara-mf04-isolated-runtime' -or
      $runtimeMarker.createdBy -ne 'prepare-mf04-isolated-runtime.ps1' -or
      -not ([System.IO.Path]::GetFullPath([string]$runtimeMarker.runtimeDirectory)).TrimEnd('\').Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_MARKER_INVALID'
  }
  if ($processMarker.marker -ne 'nusantara-mf04-runtime-processes' -or
      -not ([System.IO.Path]::GetFullPath([string]$processMarker.runtimeDirectory)).TrimEnd('\').Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'PROCESS_OWNERSHIP_MANIFEST_INVALID'
  }

  $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
  if (-not (Test-Path -LiteralPath $taskkill -PathType Leaf)) { Fail-Mf04 'TASKKILL_UNAVAILABLE' }

  foreach ($entry in @($processMarker.processes)) {
    $processId = [int]$entry.processId
    $process = $null
    try { $process = Get-Process -Id $processId -ErrorAction Stop } catch { continue }

    $actualPath = $null
    try { $actualPath = [System.IO.Path]::GetFullPath($process.MainModule.FileName) } catch { Fail-Mf04 'PROCESS_PATH_UNVERIFIABLE' }
    $expectedPath = [System.IO.Path]::GetFullPath([string]$entry.executable)
    if (-not $actualPath.Equals($expectedPath, [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail-Mf04 'PROCESS_EXECUTABLE_MISMATCH'
    }
    if ($process.StartTime.ToUniversalTime().Ticks -ne [long]$entry.startTimeUtcTicks) {
      Fail-Mf04 'PROCESS_START_TIME_MISMATCH'
    }

    & $taskkill /PID $processId /T /F 2>$null | Out-Null
    try {
      $process.Refresh()
      if (-not $process.HasExited) {
        $process.WaitForExit(5000)
        $process.Refresh()
      }
      if (-not $process.HasExited) { Fail-Mf04 'PROCESS_STOP_TIMEOUT' }
    } catch {
      if ($_.Exception.Message -match '^[A-Z0-9_]+$') { throw }
      Fail-Mf04 'PROCESS_STOP_FAILED'
    }
  }

  Remove-Item -LiteralPath $processMarkerPath -Force -ErrorAction Stop
  Write-Output 'MF04_RUNTIME_STOP:OK'
  exit 0
} catch {
  $message = [string]$_.Exception.Message
  if ($message -notmatch '^[A-Z0-9_]+$') { $message = 'RUNTIME_STOP_FAILED' }
  [Console]::Error.WriteLine("MF04_RUNTIME_ERROR:$message")
  exit 1
}
