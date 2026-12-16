# MF-02 PostgreSQL runtime validation

## Status: DISABLED — NOT AUTHORIZED

No runtime validation is authorized. Do not create or restore a database, create a marker, run a precondition, backfill, migration, postcondition, `prisma migrate status`, `prisma migrate deploy`, or any integration SQL. Do not run the disposable PowerShell launcher for migration work.

All former runtime procedures are historical references only. They are not executable instructions or approval. In particular, the prior instructions for marker setup, backup/restore, psql preflight, Prisma status/deploy, integration SQL, timeout testing, postcondition, and rollback rehearsal are withdrawn until a new review explicitly authorizes a bounded runtime phase.

## Current controls and limits

- `script/mf02/prisma-disposable.mjs` is a fail-closed tombstone. Direct invocation exits with code 78; its exported compatibility functions reject. `launch-disposable.ps1` no longer accepts `status` or `deploy`.
- The generic npm migration aliases call `script/mf02/prisma-production-guard.mjs`. That guard requires `DATABASE_URL` in the process environment and rejects only database names with the `mf02_disposable_` prefix and roles with the `mf02_runner_` prefix.
- The prefix checks are best-effort accidental-target protection, not an allowlist or authorization control. Host and port are not restricted. The guard cannot prevent direct CLI invocation or a programmatic Prisma path. The npm aliases also do not bind Node to an independently verified absolute executable.
- `prisma migrate status`, `prisma migrate deploy`, `npx prisma migrate ...`, direct invocation of the local Prisma CLI, and programmatic Prisma migration calls can bypass the generic guard. Do not use those paths for MF-02 disposable testing.
- The generic guard does not print the URL itself, but it passes child stdout/stderr through directly. It does not guarantee redaction of every possible Prisma message.

## Target identity evidence

There is no approved disposable Prisma target-binding mechanism at this time.

- A psql identity query proves the identity observed by that psql connection only.
- A `DATABASE_URL`, role credential, or connection log is not, by itself, proof that a later Prisma connection reached the same server/database.
- No same-session identity result from the Prisma backend has been demonstrated.
- The former marker/manifest and separate psql probe design is not an approved trust boundary. Do not claim that it binds Prisma to the probed target.

## Launcher and helper bundle

The launcher references helper modules through `$PSScriptRoot`. Copying only `launch-disposable.ps1` to another directory will not provide the helper files it expects. Any future protected distribution would need to include every required helper and verify each artifact through an independent release procedure. No such bundle has been assembled or verified. A protected absolute path, hash check, or file identity alone does not establish content integrity or remove the check-to-execution race.

PowerShell Authenticode policy, approved publisher identity, certificate chain and revocation handling, Windows ACL behavior, Node binary integrity, and executable identity have not been rehearsed on the host. An administrator of a PostgreSQL instance can change roles, grants, settings, or data; the prior marker design did not protect against a malicious or compromised administrator. Local replay/snapshot limitations also remain unresolved.

## Conditions for a future review

Before proposing runtime validation, prepare a new design for trusted bootstrap and Prisma target binding. It must state the target policy, operator trust anchors, helper artifact bundle, role isolation, timeout behavior, evidence capture, and failure recovery. Review the design and the updated plan before asking for runtime-test approval.

Even after a future runtime test is separately authorized, passing a disposable simulation will not establish production readiness or approve cutover.
