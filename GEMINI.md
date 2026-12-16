
# NusantaraInsights AI — Development Rules

## Project
AI Business Intelligence platform for Indonesian UMKM.

Stack:
- Next.js 15, TypeScript, Tailwind CSS v4
- PostgreSQL, Prisma v5
- FastAPI, Python
- scikit-learn and forecasting services
- Local Qwen LLM for narrative polishing only

## Development principles

- Preserve all existing local changes.
- Inspect relevant files before editing.
- Implement only the requested scope.
- Prefer small, maintainable changes.
- Use existing architecture and shared helpers.
- Add deterministic unit tests.
- Run relevant regression tests.
- Report exact files changed and test results.

## Frozen modules

MF-02: frozen.
MF-03: frozen.
MF-04: frozen.

Do not modify frozen modules unless a concrete
integration bug is demonstrated and explicitly approved.

## Critical restrictions

- Never read, print, or expose .env files,
  credentials, tokens, or database URLs.
- Never access PostgreSQL.
- Never execute SQL or migrations.
- Never run E2E tests without explicit approval.
- Never perform database resets or cleanup.
- Never run git reset, restore, clean, or checkout.
- Never stage, commit, or push.
- Never delete existing files or local changes.
- Never run scripts that rebuild or mutate user data.

## MF-05 architecture contract

- SALES is the primary Insight product.
- Review is included only through validated ProductMapping.
- Without valid mapping, use SALES_ONLY.
- Never match Review by product name or accidental productId equality.
- Unavailable sentiment is not zero or neutral.
- LLM may polish deterministic facts but cannot invent metrics,
  business decisions, or factual claims.

## Workflow

Implement → Test → Fix → Pass → Freeze.

Stop after the requested task and report:
1. Files changed.
2. Implementation summary.
3. Tests executed and results.
4. Risks and limitations.
5. Confirmation of restricted operations not performed.
