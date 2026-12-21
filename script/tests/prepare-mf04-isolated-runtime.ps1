<#
.SYNOPSIS
  Prepare and preflight the isolated MF04.7.2 runtime directory without starting services.

.DESCRIPTION
  Requires explicit process environment variables:
    MF04_TEST_DATABASE_URL
    INTERNAL_API_SECRET
    NEXTAUTH_SECRET

  The script never reads .env/.env.local, never prints secrets or connection URLs,
  rejects any database target other than the exact MF04 disposable target, and
  never starts Next.js, FastAPI, or PostgreSQL.
#>
[CmdletBinding()]
param(
  [switch]$PreflightOnly,
  [switch]$ValidateOnly,
  [switch]$Cleanup,
  [string]$RuntimeDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$GuardScript = Join-Path $PSScriptRoot 'mf04-7-2-runtime-guard.mjs'
$DbIdentityScript = Join-Path $PSScriptRoot 'mf04-7-2-db-identity-check.py'
$VenvPython = Join-Path $RepoRoot 'ai-service\.venv\Scripts\python.exe'
$TempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')

# Sanitized diagnostics only: never store or emit environment values, URLs, or exception messages.
$script:Mf04Stage = 'INITIALIZATION'
$script:Mf04FailureStage = 'INITIALIZATION'
$script:Mf04RuntimeDirectoryCreated = $false
$script:Mf04JunctionCreated = $false
$script:Mf04CleanupStatus = 'NOT_STARTED'

function Fail-Mf04([string]$Code) {
  throw [System.Exception]::new($Code)
}

function Get-SafeErrorCode([string]$Text, [string]$Fallback) {
  if (-not [string]::IsNullOrWhiteSpace($Text)) {
    try {
      $parsed = $Text | ConvertFrom-Json -ErrorAction Stop
      if ($parsed -and $parsed.error -and $parsed.error.code) {
        $code = [string]$parsed.error.code
        if ($code -match '^[A-Z0-9_]+$') { return $code }
      }
    } catch { }
  }
  return $Fallback
}

function Invoke-NodeGuardValidation {
  $nodeCommand = Get-Command node -ErrorAction Stop
  $nodePath = $nodeCommand.Source
  $explicitEnvironment = @{}
  foreach ($name in @('MF04_TEST_DATABASE_URL', 'INTERNAL_API_SECRET', 'NEXTAUTH_SECRET')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) {
      $explicitEnvironment[$name] = $value
    }
  }
  $result = Invoke-MinimalProcess -FilePath $nodePath -Arguments @($GuardScript, 'validate') -ExtraEnvironment $explicitEnvironment
  $text = ($result.StdOut + "`n" + $result.StdErr).Trim()
  if ($result.ExitCode -ne 0) {
    Fail-Mf04 (Get-SafeErrorCode $text 'ENVIRONMENT_VALIDATION_FAILED')
  }
  try {
    $parsed = $text | ConvertFrom-Json -ErrorAction Stop
  } catch {
    Fail-Mf04 'ENVIRONMENT_VALIDATION_OUTPUT_INVALID'
  }
  if (-not $parsed -or -not $parsed.ok) {
    Fail-Mf04 'ENVIRONMENT_VALIDATION_FAILED'
  }
  return $parsed
}

function Invoke-MinimalProcess {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [hashtable]$ExtraEnvironment = @{}
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $quoted = @()
  foreach ($arg in $Arguments) {
    if ($arg -match '[\s"]') {
      $quoted += ('"' + ($arg -replace '"', '\"') + '"')
    } else {
      $quoted += $arg
    }
  }
  $psi.Arguments = ($quoted -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables.Clear()
  foreach ($name in @('PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) {
      $psi.EnvironmentVariables[$name] = $value
    }
  }
  foreach ($key in $ExtraEnvironment.Keys) {
    $psi.EnvironmentVariables[[string]$key] = [string]$ExtraEnvironment[$key]
  }
  $process = [System.Diagnostics.Process]::Start($psi)
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  return @{
    ExitCode = $process.ExitCode
    StdOut = $stdout
    StdErr = $stderr
  }
}

function Test-TcpPortAvailable {
  param([Parameter(Mandatory = $true)][int]$Port)
  $listener = $null
  try {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Parse('127.0.0.1'), $Port)
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $listener) {
      try { $listener.Stop() } catch { }
    }
  }
}

function Test-TcpPortReachable {
  param([Parameter(Mandatory = $true)][int]$Port)
  $client = $null
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(2000, $false)) {
      return $false
    }
    $client.EndConnect($async)
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $client) {
      try { $client.Close() } catch { }
    }
  }
}

function Invoke-DbIdentityCheck {
  if (-not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) {
    Fail-Mf04 'PYTHON_VENV_MISSING'
  }
  $databaseUrl = [Environment]::GetEnvironmentVariable('MF04_TEST_DATABASE_URL', 'Process')
  if ([string]::IsNullOrWhiteSpace($databaseUrl)) {
    Fail-Mf04 'MF04_TEST_DATABASE_URL_MISSING'
  }
  $result = Invoke-MinimalProcess -FilePath $VenvPython -Arguments @($DbIdentityScript) -ExtraEnvironment @{ MF04_TEST_DATABASE_URL = $databaseUrl }
  if ($result.ExitCode -ne 0) {
    $errText = ($result.StdOut + "`n" + $result.StdErr).Trim()
    $code = Get-SafeErrorCode $errText 'DB_IDENTITY_CHECK_FAILED'
    Fail-Mf04 $code
  }
  try {
    $parsed = $result.StdOut.Trim() | ConvertFrom-Json -ErrorAction Stop
  } catch {
    Fail-Mf04 'DB_IDENTITY_CHECK_OUTPUT_INVALID'
  }
  if (-not $parsed -or -not $parsed.ok) {
    Fail-Mf04 'DB_IDENTITY_CHECK_FAILED'
  }
  return $parsed
}

function Invoke-PreflightChecks {
  $summary = Invoke-NodeGuardValidation
  if (-not (Test-TcpPortAvailable 3100)) { Fail-Mf04 'PORT_3100_UNAVAILABLE' }
  if (-not (Test-TcpPortAvailable 8100)) { Fail-Mf04 'PORT_8100_UNAVAILABLE' }
  if (-not (Test-TcpPortReachable 5433)) { Fail-Mf04 'PORT_5433_UNREACHABLE' }
  $identity = Invoke-DbIdentityCheck
  return @{
    Validation = $summary
    Identity = $identity
  }
}

function Copy-FilteredTree {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
  )
  if (-not (Test-Path -LiteralPath $SourcePath)) {
    Fail-Mf04 'RUNTIME_SOURCE_MISSING'
  }
  $sourceItem = Get-Item -LiteralPath $SourcePath -Force
  if (-not $sourceItem.PSIsContainer) {
    Copy-Item -LiteralPath $SourcePath -Destination $DestinationPath -Force
    return
  }
  New-Item -ItemType Directory -Path $DestinationPath -Force | Out-Null
  $excludedDirs = @('.git', '.next', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', 'coverage')
  foreach ($child in Get-ChildItem -LiteralPath $SourcePath -Force) {
    if ($child.PSIsContainer) {
      if ($excludedDirs -contains $child.Name) { continue }
      Copy-FilteredTree -SourcePath $child.FullName -DestinationPath (Join-Path $DestinationPath $child.Name)
    } else {
      if ($child.Name -match '^\.env($|\.)') { continue }
      if ($child.Name -match '\.(pem|key)$') { continue }
      if ($child.Name -in @('.npmrc', '.pypirc', 'id_rsa')) { continue }
      Copy-Item -LiteralPath $child.FullName -Destination (Join-Path $DestinationPath $child.Name) -Force
    }
  }
}

function Test-ExcludedRuntimePaths {
  param([Parameter(Mandatory = $true)][string]$Path)
  $bad = @()
  $topLevelExcluded = Get-ChildItem -LiteralPath $Path -Force | Where-Object {
    $_.Name -match '^\.env($|\.)' -or $_.Name -in @('.git', '.next')
  }
  if ($topLevelExcluded) { $bad += @($topLevelExcluded | ForEach-Object { $_.Name }) }
  $badDirs = @()
  foreach ($dir in @('app', 'components', 'lib', 'types', 'prisma', 'public')) {
    $candidate = Join-Path $Path $dir
    if (Test-Path -LiteralPath $candidate -PathType Container) {
      $found = Get-ChildItem -LiteralPath $candidate -Recurse -Force -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -match '^\.env($|\.)' -or $_.Name -eq '.git' -or $_.Name -eq '.next'
      }
      if ($found) { $badDirs += $dir }
    }
  }
  return @($bad + $badDirs)
}

function New-IsolatedRuntimeDirectory {
  $script:Mf04Stage = 'RUNTIME_PATH_VALIDATION'
  $repoFull = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
  if ($TempBase.StartsWith($repoFull + '\', [System.StringComparison]::OrdinalIgnoreCase) -or $TempBase.Equals($repoFull, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'TEMP_INSIDE_WORKTREE'
  }
  $runtimeDir = Join-Path $TempBase ('mf04-7-2-runtime-' + [guid]::NewGuid().ToString('N'))
  $runtimeDir = [System.IO.Path]::GetFullPath($runtimeDir)
  if (Test-Path -LiteralPath $runtimeDir) { Fail-Mf04 'RUNTIME_DIRECTORY_EXISTS' }
  $script:Mf04Stage = 'RUNTIME_DIRECTORY_CREATE'
  New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
  $script:Mf04RuntimeDirectoryCreated = $true
  $script:Mf04CleanupStatus = 'NOT_REQUIRED'

  try {
    foreach ($dirName in @('app', 'components', 'lib', 'types', 'prisma', 'public')) {
      $source = Join-Path $RepoRoot $dirName
      $script:Mf04Stage = ('COPY_' + $dirName.ToUpperInvariant())
      if (Test-Path -LiteralPath $source -PathType Container) {
        Copy-FilteredTree -SourcePath $source -DestinationPath (Join-Path $runtimeDir $dirName)
      }
    }
    foreach ($fileName in @('package.json', 'tsconfig.json', 'next-env.d.ts', 'next.config.ts', 'postcss.config.mjs', 'proxy.ts')) {
      $script:Mf04Stage = 'COPY_CONFIG_' + (($fileName -replace '[^A-Za-z0-9]', '_').ToUpperInvariant())
      $source = Join-Path $RepoRoot $fileName
      if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { Fail-Mf04 'RUNTIME_SOURCE_MISSING' }
      Copy-Item -LiteralPath $source -Destination (Join-Path $runtimeDir $fileName) -Force
    }

    $script:Mf04Stage = 'NODE_MODULES_SOURCE_CHECK'
    $nodeModulesSource = Join-Path $RepoRoot 'node_modules'
    if (-not (Test-Path -LiteralPath $nodeModulesSource -PathType Container)) {
      Fail-Mf04 'NODE_MODULES_MISSING'
    }
    $script:Mf04Stage = 'NODE_MODULES_JUNCTION_CREATE'
    $nodeModulesLink = Join-Path $runtimeDir 'node_modules'
    New-Item -ItemType Junction -Path $nodeModulesLink -Target $nodeModulesSource | Out-Null
    $script:Mf04JunctionCreated = $true

    $script:Mf04Stage = 'EXCLUDED_PATH_VALIDATION'
    $bad = @(Test-ExcludedRuntimePaths -Path $runtimeDir)
    if ($bad.Count -gt 0) { Fail-Mf04 'RUNTIME_COPY_CONTAINS_EXCLUDED_PATHS' }

    $script:Mf04Stage = 'MANIFEST_CREATE'
    $manifest = [ordered]@{
      marker = 'nusantara-mf04-isolated-runtime'
      schemaVersion = 1
      createdBy = 'prepare-mf04-isolated-runtime.ps1'
      runtimeDirectory = $runtimeDir
      nextPort = 3100
      fastapiPort = 8100
      databaseTarget = [ordered]@{
        host = '127.0.0.1'
        port = 5433
        database = 'nusantarainsight_ai_mf04_pgtest_01'
        role = 'nusantara_mf04_pgtest'
      }
      environmentVariableNames = @('MF04_TEST_DATABASE_URL', 'DATABASE_URL', 'AI_DATABASE_URL', 'INTERNAL_API_SECRET', 'NEXTAUTH_SECRET', 'NEXTAUTH_URL', 'AI_SERVICE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'PYTHONDONTWRITEBYTECODE')
      copiedEntries = @('app', 'components', 'lib', 'types', 'prisma', 'public', 'package.json', 'tsconfig.json', 'next-env.d.ts', 'next.config.ts', 'postcss.config.mjs', 'proxy.ts')
      nodeModules = 'junction-to-worktree-node_modules'
    }
    $manifestPath = Join-Path $runtimeDir '.mf04-isolated-runtime.json'
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    return $runtimeDir
  } catch {
    $originalError = $_
    $script:Mf04FailureStage = $script:Mf04Stage
    $script:Mf04CleanupStatus = 'IN_PROGRESS'
    # Fail closed: recursive deletion is forbidden while node_modules may still
    # be a junction to the shared worktree dependency directory.
    $junction = Join-Path $runtimeDir 'node_modules'
    if (Test-Path -LiteralPath $junction) {
      try {
        $item = Get-Item -LiteralPath $junction -Force
        if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
          throw 'CLEANUP_NODE_MODULES_NOT_JUNCTION'
        }
        [System.IO.Directory]::Delete($junction, $false)
        $script:Mf04JunctionCreated = $false
      } catch {
        $script:Mf04CleanupStatus = 'JUNCTION_REMOVAL_FAILED_RUNTIME_PRESERVED'
        throw 'CLEANUP_JUNCTION_REMOVAL_FAILED_RUNTIME_PRESERVED'
      }
      if (Test-Path -LiteralPath $junction) {
        $script:Mf04CleanupStatus = 'JUNCTION_STILL_PRESENT_RUNTIME_PRESERVED'
        throw 'CLEANUP_JUNCTION_STILL_PRESENT_RUNTIME_PRESERVED'
      }
    }
    if (Test-Path -LiteralPath $runtimeDir) {
      $script:Mf04Stage = 'CLEANUP_RUNTIME_DIRECTORY'
      try {
        Remove-Item -LiteralPath $runtimeDir -Recurse -Force -ErrorAction Stop
        $script:Mf04RuntimeDirectoryCreated = $false
      } catch {
        $script:Mf04CleanupStatus = 'RUNTIME_DIRECTORY_REMOVAL_FAILED'
        throw 'CLEANUP_RUNTIME_DIRECTORY_FAILED'
      }
    }
    $script:Mf04CleanupStatus = 'COMPLETED'
    throw $originalError
  }
}

function Resolve-ScriptRuntimeDirectory {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { Fail-Mf04 'RUNTIME_DIRECTORY_REQUIRED' }
  $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
  if (-not $full.StartsWith($TempBase + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'CLEANUP_OUTSIDE_TEMP'
  }
  $leaf = Split-Path -Leaf $full
  if (-not $leaf.StartsWith('mf04-7-2-runtime-', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'CLEANUP_UNKNOWN_DIRECTORY'
  }
  $markerPath = Join-Path $full '.mf04-isolated-runtime.json'
  if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { Fail-Mf04 'CLEANUP_MARKER_MISSING' }
  try {
    $manifest = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json -ErrorAction Stop
  } catch {
    Fail-Mf04 'CLEANUP_MARKER_INVALID'
  }
  if ($manifest.marker -ne 'nusantara-mf04-isolated-runtime' -or $manifest.createdBy -ne 'prepare-mf04-isolated-runtime.ps1') {
    Fail-Mf04 'CLEANUP_MARKER_INVALID'
  }
  if ([string]::IsNullOrWhiteSpace([string]$manifest.runtimeDirectory) -or
      -not ([System.IO.Path]::GetFullPath([string]$manifest.runtimeDirectory)).TrimEnd('\').Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'CLEANUP_MANIFEST_PATH_MISMATCH'
  }
  return $full
}

function Remove-ScriptRuntimeDirectory {
  param([string]$Path)
  $full = Resolve-ScriptRuntimeDirectory -Path $Path
  if (Test-Path -LiteralPath (Join-Path $full '.mf04-runtime-processes.json')) {
    Fail-Mf04 'RUNTIME_PROCESSES_STILL_REGISTERED'
  }
  $junction = Join-Path $full 'node_modules'
  if (Test-Path -LiteralPath $junction) {
    $item = Get-Item -LiteralPath $junction -Force
    if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      Fail-Mf04 'CLEANUP_NODE_MODULES_NOT_JUNCTION'
    }
    [System.IO.Directory]::Delete($junction, $false)
    if (Test-Path -LiteralPath $junction) {
      Fail-Mf04 'CLEANUP_JUNCTION_STILL_PRESENT'
    }
  }
  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
}

try {
  if ($Cleanup) {
    if ($ValidateOnly -or $PreflightOnly) { Fail-Mf04 'CONFLICTING_MODES' }
    Remove-ScriptRuntimeDirectory -Path $RuntimeDirectory
    Write-Output 'MF04_RUNTIME_CLEANUP:OK'
    exit 0
  }

  if ($ValidateOnly) {
    $validation = Invoke-NodeGuardValidation
    Write-Output ($validation | ConvertTo-Json -Depth 8 -Compress)
    exit 0
  }

  $script:Mf04Stage = 'PREFLIGHT_CHECKS'
  $preflight = Invoke-PreflightChecks
  $target = $preflight.Validation.target
  $identityTarget = $preflight.Identity.identity
  Write-Output ("MF04_RUNTIME_PREFLIGHT:OK")
  Write-Output ("TARGET:{0}:{1}/{2} role={3} server_version_num={4}" -f $target.host, $target.port, $target.database, $target.role, $identityTarget.serverVersionNum)
  Write-Output "PORTS:3100=available,8100=available,5433=reachable"

  if ($PreflightOnly) {
    Write-Output 'MF04_RUNTIME_PREPARE:SKIPPED_BY_PREFLIGHT_ONLY'
    exit 0
  }

  $script:Mf04Stage = 'RUNTIME_PREPARATION'
  $runtimeDir = New-IsolatedRuntimeDirectory
  Write-Output ("RUNTIME_DIRECTORY:{0}" -f $runtimeDir)
  Write-Output 'MF04_RUNTIME_PREPARE:OK'
  exit 0
} catch {
  $errorRecord = $_
  $message = [string]$errorRecord.Exception.Message
  if ($message -notmatch '^[A-Z0-9_]+$') { $message = 'PREPARATION_FAILED' }

  $exceptionType = 'UNKNOWN'
  if ($null -ne $errorRecord.Exception) {
    $candidate = [string]$errorRecord.Exception.GetType().FullName
    if ($candidate -match '^[A-Za-z0-9_.]+$') { $exceptionType = $candidate }
  }
  $errorId = [string]$errorRecord.FullyQualifiedErrorId
  if ($errorId -match '^([A-Za-z0-9_]+)') { $errorId = $Matches[1] } else { $errorId = 'UNCLASSIFIED' }
  $lineNumber = 0
  if ($null -ne $errorRecord.InvocationInfo -and $errorRecord.InvocationInfo.ScriptLineNumber -match '^\d+$') {
    $lineNumber = [int]$errorRecord.InvocationInfo.ScriptLineNumber
  }
  $commandName = 'UNKNOWN'
  if ($null -ne $errorRecord.InvocationInfo -and $errorRecord.InvocationInfo.MyCommand -and $errorRecord.InvocationInfo.MyCommand.Name) {
    $candidate = [string]$errorRecord.InvocationInfo.MyCommand.Name
    if ($candidate -match '^[A-Za-z0-9_.-]+$') { $commandName = $candidate }
  }
  $stage = [string]$script:Mf04FailureStage
  if ($script:Mf04Stage -ne 'RUNTIME_PREPARATION' -and $script:Mf04FailureStage -eq 'INITIALIZATION') { $stage = [string]$script:Mf04Stage }
  if ($stage -notmatch '^[A-Z0-9_]+$') { $stage = 'UNCLASSIFIED' }

  [Console]::Error.WriteLine("MF04_RUNTIME_ERROR:$message")
  [Console]::Error.WriteLine(("MF04_RUNTIME_DIAGNOSTIC:stage={0};exception={1};errorId={2};line={3};command={4};runtimeCreated={5};junctionCreated={6};cleanup={7}" -f $stage, $exceptionType, $errorId, $lineNumber, $commandName, [bool]$script:Mf04RuntimeDirectoryCreated, [bool]$script:Mf04JunctionCreated, [string]$script:Mf04CleanupStatus))
  exit 1
}
