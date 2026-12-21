<#
.SYNOPSIS
  Launch an already prepared MF04.7.2 isolated runtime with only explicit environment variables.

.NOTES
  This script is prepared for a future MF04.7.2 HTTP E2E phase. It is NOT run by
  preparation/preflight tasks. It requires the runtime directory marker created by
  prepare-mf04-isolated-runtime.ps1 and explicit operator environment variables.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$RuntimeDirectory,
  [ValidateSet('All', 'FastApi', 'Next')][string]$Service = 'All',
  [switch]$ValidateOnly,
  [switch]$AllowDisposableOutboxWrites
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$GuardScript = Join-Path $PSScriptRoot 'mf04-7-2-runtime-guard.mjs'
$DbIdentityScript = Join-Path $PSScriptRoot 'mf04-7-2-db-identity-check.py'
$TempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
$VenvPython = Join-Path $RepoRoot 'ai-service\.venv\Scripts\python.exe'

function Fail-Mf04([string]$Code) {
  throw [System.Exception]::new($Code)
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
    if ($arg -match '[\s"]') { $quoted += ('"' + ($arg -replace '"', '\"') + '"') } else { $quoted += $arg }
  }
  $psi.Arguments = ($quoted -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables.Clear()
  foreach ($name in @('PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) { $psi.EnvironmentVariables[$name] = $value }
  }
  foreach ($key in $ExtraEnvironment.Keys) {
    $psi.EnvironmentVariables[[string]$key] = [string]$ExtraEnvironment[$key]
  }
  $process = [System.Diagnostics.Process]::Start($psi)
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  return @{ ExitCode = $process.ExitCode; StdOut = $stdout; StdErr = $stderr }
}

function Invoke-NodeGuardValidation {
  $nodePath = (Get-Command node -ErrorAction Stop).Source
  $explicitEnvironment = @{}
  foreach ($name in @('MF04_TEST_DATABASE_URL', 'INTERNAL_API_SECRET', 'NEXTAUTH_SECRET')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) { $explicitEnvironment[$name] = $value }
  }
  $result = Invoke-MinimalProcess -FilePath $nodePath -Arguments @($GuardScript, 'validate') -ExtraEnvironment $explicitEnvironment
  $text = ($result.StdOut + "`n" + $result.StdErr).Trim()
  if ($result.ExitCode -ne 0) {
    $code = 'ENVIRONMENT_VALIDATION_FAILED'
    try {
      $err = $text | ConvertFrom-Json -ErrorAction Stop
      if ($err.error.code -match '^[A-Z0-9_]+$') { $code = [string]$err.error.code }
    } catch { }
    Fail-Mf04 $code
  }
  try { $parsed = $text | ConvertFrom-Json -ErrorAction Stop } catch { Fail-Mf04 'ENVIRONMENT_VALIDATION_OUTPUT_INVALID' }
  if (-not $parsed -or -not $parsed.ok) { Fail-Mf04 'ENVIRONMENT_VALIDATION_FAILED' }
  return $parsed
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
  $text = ($result.StdOut + "`n" + $result.StdErr).Trim()
  if ($result.ExitCode -ne 0) {
    $code = 'DB_IDENTITY_CHECK_FAILED'
    try {
      $err = $text | ConvertFrom-Json -ErrorAction Stop
      if ($err.error.code -match '^[A-Z0-9_]+$') { $code = [string]$err.error.code }
    } catch { }
    Fail-Mf04 $code
  }
  try { $parsed = $text | ConvertFrom-Json -ErrorAction Stop } catch { Fail-Mf04 'DB_IDENTITY_CHECK_OUTPUT_INVALID' }
  if (-not $parsed -or -not $parsed.ok) { Fail-Mf04 'DB_IDENTITY_CHECK_FAILED' }
  return $parsed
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

function Resolve-PreparedRuntime {
  param([string]$Path)
  $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
  if (-not $full.StartsWith($TempBase + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_DIRECTORY_OUTSIDE_TEMP'
  }
  $leaf = Split-Path -Leaf $full
  if (-not $leaf.StartsWith('mf04-7-2-runtime-', [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_DIRECTORY_UNKNOWN'
  }
  $marker = Join-Path $full '.mf04-isolated-runtime.json'
  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { Fail-Mf04 'RUNTIME_MARKER_MISSING' }
  try { $manifest = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json -ErrorAction Stop } catch { Fail-Mf04 'RUNTIME_MARKER_INVALID' }
  if ($manifest.marker -ne 'nusantara-mf04-isolated-runtime' -or $manifest.createdBy -ne 'prepare-mf04-isolated-runtime.ps1') {
    Fail-Mf04 'RUNTIME_MARKER_INVALID'
  }
  if ([string]::IsNullOrWhiteSpace([string]$manifest.runtimeDirectory) -or
      -not ([System.IO.Path]::GetFullPath([string]$manifest.runtimeDirectory)).TrimEnd('\').Equals($full, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail-Mf04 'RUNTIME_MANIFEST_PATH_MISMATCH'
  }
  if ($manifest.databaseTarget.host -ne '127.0.0.1' -or
      [int]$manifest.databaseTarget.port -ne 5433 -or
      $manifest.databaseTarget.database -ne 'nusantarainsight_ai_mf04_pgtest_01' -or
      $manifest.databaseTarget.role -ne 'nusantara_mf04_pgtest') {
    Fail-Mf04 'RUNTIME_MANIFEST_TARGET_MISMATCH'
  }
  return $full
}

function Get-BaseIsolatedEnvironment {
  $result = @{}
  foreach ($name in @('PATH', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS')) {
    $value = [Environment]::GetEnvironmentVariable($name, 'Process')
    if (-not [string]::IsNullOrEmpty($value)) { $result[$name] = $value }
  }
  return $result
}

function Get-IsolatedServiceEnvironments {
  $rawDatabaseUrl = [Environment]::GetEnvironmentVariable('MF04_TEST_DATABASE_URL', 'Process')
  $internalSecret = [Environment]::GetEnvironmentVariable('INTERNAL_API_SECRET', 'Process')
  $nextAuthSecret = [Environment]::GetEnvironmentVariable('NEXTAUTH_SECRET', 'Process')
  $databaseUrl = $rawDatabaseUrl.Trim() -replace '^postgresql\+psycopg2:', 'postgresql:'
  $base = Get-BaseIsolatedEnvironment

  $fastapi = @{}
  foreach ($key in $base.Keys) { $fastapi[$key] = $base[$key] }
  $fastapi['AI_DATABASE_URL'] = $databaseUrl
  $fastapi['DATABASE_URL'] = $databaseUrl
  $fastapi['INTERNAL_API_SECRET'] = $internalSecret
  $fastapi['PYTHONDONTWRITEBYTECODE'] = '1'

  $next = @{}
  foreach ($key in $base.Keys) { $next[$key] = $base[$key] }
  $next['DATABASE_URL'] = $databaseUrl
  $next['AI_SERVICE_URL'] = 'http://127.0.0.1:8100'
  $next['INTERNAL_API_SECRET'] = $internalSecret
  $next['NEXTAUTH_SECRET'] = $nextAuthSecret
  $next['NEXTAUTH_URL'] = 'http://127.0.0.1:3100'
  $next['GOOGLE_CLIENT_ID'] = 'mf04-e2e-unused-google-client-id'
  $next['GOOGLE_CLIENT_SECRET'] = 'mf04-e2e-unused-google-client-secret'

  return @{ fastapi = $fastapi; next = $next }
}

function Start-IsolatedProcess {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [hashtable]$Environment = @{},
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [Parameter(Mandatory = $true)][string]$LogDirectory,
    [Parameter(Mandatory = $true)][string]$ServiceName
  )
  if (-not (Test-Path -LiteralPath $LogDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
  }
  $stdoutPath = Join-Path $LogDirectory ($ServiceName.ToLowerInvariant() + '.stdout.log')
  $stderrPath = Join-Path $LogDirectory ($ServiceName.ToLowerInvariant() + '.stderr.log')
  $redactionValues = @()
  foreach ($sensitiveName in @('DATABASE_URL', 'AI_DATABASE_URL', 'INTERNAL_API_SECRET', 'NEXTAUTH_SECRET', 'GOOGLE_CLIENT_SECRET')) {
    $sensitiveValue = [string]$Environment[$sensitiveName]
    if (-not [string]::IsNullOrEmpty($sensitiveValue)) { $redactionValues += $sensitiveValue }
  }
  # Start-Process owns file redirection for the full child lifetime. This avoids
  # keeping anonymous pipes open in this short-lived launcher process.
  $quoted = @()
  foreach ($arg in $Arguments) {
    if ($arg -match '[\s"]') { $quoted += ('"' + ($arg -replace '"', '\"') + '"') } else { $quoted += $arg }
  }
  $argumentLine = ($quoted -join ' ')
  $originalEnvironment = [Environment]::GetEnvironmentVariables('Process')
  $process = $null
  try {
    foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
      [Environment]::SetEnvironmentVariable([string]$name, $null, 'Process')
    }
    foreach ($name in $Environment.Keys) {
      [Environment]::SetEnvironmentVariable([string]$name, [string]$Environment[$name], 'Process')
    }
    $process = Start-Process -FilePath $FilePath -ArgumentList $argumentLine -WorkingDirectory $WorkingDirectory -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -ErrorAction Stop
  } finally {
    foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
      [Environment]::SetEnvironmentVariable([string]$name, $null, 'Process')
    }
    foreach ($name in $originalEnvironment.Keys) {
      [Environment]::SetEnvironmentVariable([string]$name, [string]$originalEnvironment[$name], 'Process')
    }
  }
  return [pscustomobject]@{
    Process = $process
    StdOutPath = $stdoutPath
    StdErrPath = $stderrPath
    RedactionValues = $redactionValues
  }
}

function Redact-IsolatedServiceLogs {
  param([object]$Entry)
  if ($null -eq $Entry) { return }
  foreach ($path in @($Entry.StdOutPath, $Entry.StdErrPath)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    $content = [System.IO.File]::ReadAllText($path)
    foreach ($secretValue in $Entry.RedactionValues) {
      if (-not [string]::IsNullOrEmpty([string]$secretValue)) { $content = $content.Replace([string]$secretValue, '[REDACTED]') }
    }
    [System.IO.File]::WriteAllText($path, $content, [System.Text.Encoding]::UTF8)
  }
}

function Wait-IsolatedServiceReady {
  param(
    [Parameter(Mandatory = $true)][object]$Entry,
    [Parameter(Mandatory = $true)][string]$ServiceName,
    [Parameter(Mandatory = $true)][string]$Url,
    [int]$TimeoutSeconds = 90
  )
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    $Entry.Process.Refresh()
    if ($Entry.Process.HasExited) {
      Redact-IsolatedServiceLogs -Entry $Entry
      Fail-Mf04 ($ServiceName.ToUpperInvariant() + '_PROCESS_EXITED_BEFORE_READY')
    }
    try {
      $response = Invoke-WebRequest -Uri $Url -Method Get -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
      if ([int]$response.StatusCode -ge 200 -and [int]$response.StatusCode -lt 300) {
        return
      }
    } catch {
      # A not-yet-ready local service commonly refuses the connection or returns
      # a transient response while its application is initializing.
    }
    Start-Sleep -Milliseconds 500
  }
  Fail-Mf04 ($ServiceName.ToUpperInvariant() + '_READINESS_TIMEOUT')
}

function Stop-InvocationOwnedProcessTree {
  param([System.Diagnostics.Process]$Process)
  if ($null -eq $Process) { return }
  try {
    $Process.Refresh()
    if ($Process.HasExited) { return }
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    if (Test-Path -LiteralPath $taskkill -PathType Leaf) {
      & $taskkill /PID $Process.Id /T /F 2>$null | Out-Null
      $Process.WaitForExit(5000)
    } else {
      # Fallback only targets the exact Process object created by this invocation.
      $Process.Kill()
      $Process.WaitForExit(5000)
    }
  } catch { }
}

function Get-ProcessOwnershipRecord {
  param(
    [System.Diagnostics.Process]$Process,
    [string]$Executable,
    [string]$ServiceName
  )
  $Process.Refresh()
  return [ordered]@{
    service = $ServiceName
    processId = $Process.Id
    executable = [System.IO.Path]::GetFullPath($Executable)
    startTimeUtcTicks = $Process.StartTime.ToUniversalTime().Ticks
  }
}

function Write-ProcessOwnershipManifest {
  param([string]$Directory, [object[]]$Processes)
  $path = Join-Path $Directory '.mf04-runtime-processes.json'
  if (Test-Path -LiteralPath $path) { Fail-Mf04 'PROCESS_OWNERSHIP_MANIFEST_EXISTS' }
  $tempPath = $path + '.tmp'
  $payload = [ordered]@{
    marker = 'nusantara-mf04-runtime-processes'
    schemaVersion = 1
    runtimeDirectory = [System.IO.Path]::GetFullPath($Directory)
    processes = @($Processes)
  }
  $payload | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tempPath -Encoding UTF8
  Move-Item -LiteralPath $tempPath -Destination $path -ErrorAction Stop
}

$startedProcesses = New-Object System.Collections.Generic.List[object]
$script:mf04StartupStage = 'INITIALIZATION'
try {
  $script:mf04StartupStage = 'ENVIRONMENT_VALIDATION'
  $validation = Invoke-NodeGuardValidation
  $script:mf04StartupStage = 'SERVICE_ENVIRONMENT_PREPARATION'
  $environments = Get-IsolatedServiceEnvironments

  if ($ValidateOnly) {
    $plan = [ordered]@{
      ok = $true
      target = $validation.target
      nextPort = 3100
      fastapiPort = 8100
      fastapiEnvironmentNames = @($environments.fastapi.Keys | Sort-Object)
      nextEnvironmentNames = @($environments.next.Keys | Sort-Object)
      outboxDispatcherWritesRequireExplicitApproval = $true
    }
    Write-Output ($plan | ConvertTo-Json -Depth 6 -Compress)
    exit 0
  }

  $needsNext = $Service -eq 'All' -or $Service -eq 'Next'
  $needsFastApi = $Service -eq 'All' -or $Service -eq 'FastApi'

  if ($needsFastApi -and -not $AllowDisposableOutboxWrites) {
    Fail-Mf04 'OUTBOX_WRITE_APPROVAL_REQUIRED'
  }

  # Resolve and validate every prerequisite before starting the first child.
  $script:mf04StartupStage = 'RUNTIME_VALIDATION'
  $prepared = Resolve-PreparedRuntime -Path $RuntimeDirectory
  $nodePath = $null
  $nextCli = $null
  if ($needsNext) {
    $nodeCommand = Get-Command node -ErrorAction Stop
    $nodePath = $nodeCommand.Source
    $nextCli = Join-Path $prepared 'node_modules\next\dist\bin\next'
    if (-not (Test-Path -LiteralPath $nextCli -PathType Leaf)) { Fail-Mf04 'NEXT_CLI_MISSING' }
    $nodeModulesLink = Join-Path $prepared 'node_modules'
    $nodeModulesItem = Get-Item -LiteralPath $nodeModulesLink -Force -ErrorAction Stop
    if (-not ($nodeModulesItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      Fail-Mf04 'NODE_MODULES_JUNCTION_INVALID'
    }
  }

  if ($needsFastApi) {
    if (-not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) { Fail-Mf04 'PYTHON_VENV_MISSING' }
    $fastApiWorkingDirectory = Join-Path $RepoRoot 'ai-service'
    if (-not (Test-Path -LiteralPath $fastApiWorkingDirectory -PathType Container)) { Fail-Mf04 'FASTAPI_WORKDIR_MISSING' }
  }

  if ($needsNext -and -not (Test-TcpPortAvailable 3100)) { Fail-Mf04 'PORT_3100_UNAVAILABLE' }
  if ($needsFastApi -and -not (Test-TcpPortAvailable 8100)) { Fail-Mf04 'PORT_8100_UNAVAILABLE' }

  # Verify the exact disposable database identity before any process starts.
  $script:mf04StartupStage = 'DATABASE_IDENTITY_CHECK'
  $identity = Invoke-DbIdentityCheck
  Write-Output ("MF04_RUNTIME_DB_IDENTITY:OK:server_version_num={0}" -f $identity.identity.serverVersionNum)

  $logDirectory = Join-Path $prepared 'logs'
  if (-not (Test-Path -LiteralPath $logDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
  }

  if ($needsNext) {
    $script:mf04StartupStage = 'NEXT_PROCESS_LAUNCH'
    $nextEntry = Start-IsolatedProcess -FilePath $nodePath -Arguments @($nextCli, 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', '3100') -Environment $environments.next -WorkingDirectory $prepared -LogDirectory $logDirectory -ServiceName 'Next'
    $startedProcesses.Add(@{
      Process = $nextEntry.Process
      Executable = $nodePath
      Service = 'Next'
      Logs = $nextEntry
    })
  }

  if ($needsFastApi) {
    $script:mf04StartupStage = 'FASTAPI_PROCESS_LAUNCH'
    $fastApiEntry = Start-IsolatedProcess -FilePath $VenvPython -Arguments @('-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8100') -Environment $environments.fastapi -WorkingDirectory $fastApiWorkingDirectory -LogDirectory $logDirectory -ServiceName 'FastApi'
    $startedProcesses.Add(@{
      Process = $fastApiEntry.Process
      Executable = $VenvPython
      Service = 'FastApi'
      Logs = $fastApiEntry
    })
  }

  # Do not report success merely because CreateProcess succeeded. Each requested
  # service must answer its documented local health endpoint first.
  foreach ($entry in $startedProcesses) {
    if ($entry.Service -eq 'Next') {
      $script:mf04StartupStage = 'NEXT_READINESS'
      Wait-IsolatedServiceReady -Entry $entry.Logs -ServiceName 'Next' -Url 'http://127.0.0.1:3100/api/health' -TimeoutSeconds 120
    } elseif ($entry.Service -eq 'FastApi') {
      $script:mf04StartupStage = 'FASTAPI_READINESS'
      Wait-IsolatedServiceReady -Entry $entry.Logs -ServiceName 'FastApi' -Url 'http://127.0.0.1:8100/openapi.json' -TimeoutSeconds 60
    }
  }

  # Do not rewrite redirected log files while child processes still hold their
  # stdout/stderr handles open. On Windows this can fail with a sharing violation.
  # Logs are redacted only after invocation-owned processes have been stopped.
  $script:mf04StartupStage = 'OWNERSHIP_RECORD_CREATION'
  $ownershipRecords = @()
  foreach ($entry in $startedProcesses) {
    $ownershipRecords += Get-ProcessOwnershipRecord -Process $entry.Process -Executable $entry.Executable -ServiceName $entry.Service
  }
  # Ownership is published only after all requested services pass readiness.
  $script:mf04StartupStage = 'OWNERSHIP_MANIFEST_WRITE'
  Write-ProcessOwnershipManifest -Directory $prepared -Processes $ownershipRecords

  $script:mf04StartupStage = 'SUCCESS_REPORTING'
  foreach ($entry in $startedProcesses) {
    Write-Output ("{0}_PROCESS_READY:PID={1}" -f $entry.Service.ToUpperInvariant(), $entry.Process.Id)
    Write-Output ("{0}_STDOUT_LOG:{1}" -f $entry.Service.ToUpperInvariant(), $entry.Logs.StdOutPath)
    Write-Output ("{0}_STDERR_LOG:{1}" -f $entry.Service.ToUpperInvariant(), $entry.Logs.StdErrPath)
  }
  Write-Output 'MF04_RUNTIME_START:OK'
  exit 0
} catch {
  $caught = $_
  $failureStage = [string]$script:mf04StartupStage
  $exceptionType = 'UnknownException'
  $errorId = 'UNKNOWN'
  $lineNumber = 0
  $commandName = 'UNKNOWN'
  try { $exceptionType = $caught.Exception.GetType().Name } catch { }
  try {
    if ([string]$caught.FullyQualifiedErrorId -match '^[A-Za-z0-9_.-]+$') {
      $errorId = [string]$caught.FullyQualifiedErrorId
    }
  } catch { }
  try { if ($caught.InvocationInfo.ScriptLineNumber) { $lineNumber = [int]$caught.InvocationInfo.ScriptLineNumber } } catch { }
  try {
    $candidateCommand = [string]$caught.InvocationInfo.MyCommand.Name
    if ($candidateCommand -match '^[A-Za-z0-9_.-]+$') { $commandName = $candidateCommand }
  } catch { }

  for ($index = $startedProcesses.Count - 1; $index -ge 0; $index--) {
    Stop-InvocationOwnedProcessTree -Process $startedProcesses[$index].Process
    try { Redact-IsolatedServiceLogs -Entry $startedProcesses[$index].Logs } catch { }
  }
  $message = [string]$caught.Exception.Message
  if ($message -notmatch '^[A-Z0-9_]+$') { $message = 'RUNTIME_START_FAILED' }
  [Console]::Error.WriteLine("MF04_RUNTIME_DIAGNOSTIC:stage=$failureStage;exception=$exceptionType;errorId=$errorId;line=$lineNumber;command=$commandName")
  [Console]::Error.WriteLine("MF04_RUNTIME_ERROR:$message")
  exit 1
}
