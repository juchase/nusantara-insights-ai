# MF04.7.2.4 — Empty-array handling fix

## Root cause
`Test-ExcludedRuntimePaths` returns no pipeline objects when no excluded paths are found. PowerShell can therefore assign `$null` to `$bad`; under `Set-StrictMode -Version Latest`, reading `$bad.Count` raises `PropertyNotFoundStrict`.

## Patch
The assignment now wraps the function call in an array subexpression:

```powershell
$bad = @(Test-ExcludedRuntimePaths -Path $runtimeDir)
```

This preserves an empty array and keeps the existing fail-closed validation behavior. A focused Node static regression assertion was added.

## Apply
Extract this archive at the repository root and overwrite the two matching files. No application code, database, migration, seed, or Git state is changed.

## Verify
```powershell
node --test script/tests/mf04-7-2-runtime-prep.test.mjs
```

If all tests pass, rerun preparation only (this does not start services):

```powershell
.\script\tests\prepare-mf04-isolated-runtime.ps1
```

Expected: `MF04_RUNTIME_PREPARE:OK` and a runtime directory path. Do not start services yet; report the result first.
