# NusantaraInsight AI — Coding Rules

## Project Architecture

- Next.js App Router + TypeScript
- PostgreSQL + Prisma
- FastAPI Python AI service
- Sentiment Analysis
- Demand Forecasting
- Product Mapping
- Insight Generator

## Core Principles

1. Inspect before editing.
2. Reuse existing pipelines and services.
3. Never create duplicate endpoints or AI pipelines.
4. Preserve existing API contracts.
5. Avoid unnecessary Prisma schema changes.
6. Do not modify unrelated modules.
7. Never fabricate test results.
8. Do not change production data without approval.

## Required Workflow

For every task:

1. Identify the exact affected flow.
2. Read the relevant files and direct dependencies only.
3. Confirm root cause using code or test evidence.
4. Propose the smallest safe patch.
5. Implement only the approved scope.
6. Run targeted tests.
7. Inspect git diff.
8. Report changed files and test results.

## Regression Protection

Preserve:

- REVIEW-only upload
- SALES-only upload
- Product Mapping
- Sentiment Analysis
- Demand Forecasting
- Insight Generator

## Token Efficiency

- Never scan the entire repository without a reason.
- Never reread unrelated files.
- Do not print entire files in reports.
- Use file paths and line references.
- Avoid unnecessary refactoring.
- Do not add dependencies unless required.
- Prefer existing test scripts and utilities.
- Stop after completing the requested task.

## Reporting

Always report:

- Root cause
- Files changed
- What changed
- Tests executed
- Test results
- Remaining risks

# NusantaraInsight AI — Coding Rules

## Project Architecture

- Next.js App Router + TypeScript
- PostgreSQL + Prisma
- FastAPI Python AI service
- Sentiment Analysis
- Demand Forecasting
- Product Mapping
- Insight Generator

## Core Principles

1. Inspect before editing.
2. Reuse existing pipelines and services.
3. Never create duplicate endpoints or AI pipelines.
4. Preserve existing API contracts.
5. Avoid unnecessary Prisma schema changes.
6. Do not modify unrelated modules.
7. Never fabricate test results.
8. Do not change production data without approval.

## Required Workflow

For every task:

1. Identify the exact affected flow.
2. Read the relevant files and direct dependencies only.
3. Confirm root cause using code or test evidence.
4. Propose the smallest safe patch.
5. Implement only the approved scope.
6. Run targeted tests.
7. Inspect git diff.
8. Report changed files and test results.

## Regression Protection

Preserve:

- REVIEW-only upload
- SALES-only upload
- Product Mapping
- Sentiment Analysis
- Demand Forecasting
- Insight Generator

## Token Efficiency

- Never scan the entire repository without a reason.
- Never reread unrelated files.
- Do not print entire files in reports.
- Use file paths and line references.
- Avoid unnecessary refactoring.
- Do not add dependencies unless required.
- Prefer existing test scripts and utilities.
- Stop after completing the requested task.

## Reporting

Always report:

- Root cause
- Files changed
- What changed
- Tests executed
- Test results
- Remaining risks
