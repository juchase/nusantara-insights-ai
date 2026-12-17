$ErrorActionPreference = "Stop"

# Final MF-02 static regression gate. This intentionally never opts into
# PostgreSQL integration suites and does not read DATABASE_URL.
$optInVariables = @(
  "MF02_WORKER_STAGE_PG",
  "MF02_WORKER_STAGE_RETRY_PG",
  "MF02_PRODUCT_MAPPING_SALES_PG",
  "MF02_RUN_OUTBOX_INTEGRATION",
  "MF02_RUN_KEYWORD_INTEGRATION",
  "MF02_RUN_NOTIFICATION_INTEGRATION"
)
foreach ($name in $optInVariables) {
  Remove-Item "Env:$name" -ErrorAction SilentlyContinue
}

$tests = @(
  "script/tests/mf02-provisioning-script.test.mjs",
  "script/tests/mf02-target-contract.test.mjs",
  "script/tests/mf02-postgres-bootstrap.test.mjs",
  "script/tests/product-mapping-policy.test.mjs",
  "script/tests/product-mapping-sales-route-contract.test.mjs"
)

& node --test @tests
if ($LASTEXITCODE -ne 0) {
  throw "MF-02 final static regression gate failed (exit $LASTEXITCODE)."
}

Write-Host "MF-02 final static regression gate: PASS"
Write-Host "PostgreSQL integration suites were not executed."
