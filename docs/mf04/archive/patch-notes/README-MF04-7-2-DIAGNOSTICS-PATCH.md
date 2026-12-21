# MF04.7.2.4 — Sanitized Preparation Diagnostics

## Files
- `script/tests/prepare-mf04-isolated-runtime.ps1` — adds stage tracking and one sanitized diagnostic line on failure.
- `script/tests/mf04-7-2-runtime-prep.test.mjs` — adds a focused static regression test for diagnostic structure and fail-closed cleanup markers.

## Safety
- Does not start Next.js or FastAPI.
- Does not connect to PostgreSQL; the normal preflight still does its existing read-only identity check before preparation.
- Does not run migrations, seeds, or database writes.
- Does not change application code, schema, dependencies, model settings, or Git state.
- Does not print environment values, URLs, passwords, secrets, exception messages, or filesystem paths in the diagnostic line.
- Preserves fail-closed junction cleanup: if junction removal fails, the runtime directory is preserved.

## Apply
Extract the ZIP at the repository root, replacing the two matching files.

## Validate
Run:
```powershell
node --test script/tests/mf04-7-2-runtime-prep.test.mjs
```
Then parse-check the PowerShell file:
```powershell
$tokens = $null
$errors = $null
[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path 'script/tests/prepare-mf04-isolated-runtime.ps1'), [ref]$tokens, [ref]$errors) | Out-Null
if ($errors.Count) { $errors | Format-List; throw 'PowerShell parse failed' }
'POWERSHELL_PARSE_OK'
```

Only after both checks pass, rerun the preparation command (not the service-start command):
```powershell
.\script\tests\prepare-mf04-isolated-runtime.ps1
```
If it fails, share only the two output lines beginning `MF04_RUNTIME_ERROR:` and `MF04_RUNTIME_DIAGNOSTIC:`. The diagnostic is intentionally sanitized.
