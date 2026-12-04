# MF-02 Trusted Bootstrap — Implementation Design

## Status and scope

**MF-02 runtime remains DISABLED — NOT AUTHORIZED.** This is an implementation design, not an implementation, execution procedure, database authorization, production migration approval, or cutover approval. The disposable Prisma tombstone remains in place. Nothing in this document authorizes enabling it.

This design inherits the requirements and unresolved decisions in:

- `docs/mf02-target-security-policy.md`
- `docs/mf02-migration-preparation.md`
- `docs/mf02-runtime-validation-plan.md`

This Round 1 revision supersedes prior phase ordering, provisioning-service boundaries, state/outcome definitions, failure classifications, and execution/logging requirements in this document. Where a prior paragraph conflicts with this revision, this revision controls.

No concrete host, port, database, role, credential, signer, trust anchor, OS account, artifact source, log location, or retention interval is selected here. Every such value remains an **OPEN DESIGN DECISION** until approved by the designated operator/policy owner.

The bootstrap is not a security boundary by itself. Its security claims depend on independently trusted host controls, target isolation, credential confinement, and reviewable evidence. If the host or PostgreSQL administrator is malicious or fully compromised, database-local and host-local evidence can be falsified; those administrators remain trust roots.

## 1. Architecture overview

### Trust boundaries

1. **External policy and release authority** holds the approved signer/artifact policy and run authorization outside the repository and disposable database.
2. **Managed host boundary** enforces the approved OS identity, executable/helper bundle integrity, file protections, process isolation, and network policy.
3. **Disposable PostgreSQL boundary** contains only the target database(s) for the run, freshly provisioned credentials, and least-privilege migration access. It has no route or credential path to source/production.
4. **Prisma child boundary** receives only the approved migration action and one-run database credential. Its target is constrained by endpoint isolation, effective privileges, and target-side evidence—not by a preceding psql result alone.
5. **Evidence boundary** stores immutable or tamper-evident run records outside the target database and away from the runner's write authority.

### Component responsibilities

The External Trust Bootstrap is a trusted control plane selected by the operator, not a script that trusts itself because it is in this repository. It orchestrates the components below and refuses to start Prisma unless every required gate has a current passing evidence record. It does not create authorization from a URL, prefix, manifest, database marker, or successful psql probe alone.

For each component, “sensitive data” includes credentials, nonce material, private key material, server identity evidence, database metadata, or raw logs as applicable. Raw credentials and nonce values never enter the evidence package.

### 1. External Trust Bootstrap

- **Input:** approved run request, externally maintained trust policy, signed release/provenance metadata, operator identity, and a run-specific target plan.
- **Output:** a deny-by-default decision, run ID, evidence references, and—only after all gates pass—a single-use authorization consumed by the execution boundary.
- **Responsibility:** orchestrate gates, enforce ordering, maintain the external state machine, prevent defaults/fallbacks, bind evidence to exact artifact and target, and stop on missing or stale evidence.
- **Trust boundary:** must be installed/launched through a host or release channel trusted independently of the repository it verifies. A repository-local script cannot authenticate itself.
- **Sensitive data:** nonce digest, credential handle, target identity, evidence links; it must not print the secret or raw database URL.
- **Failure / NO-GO:** trust policy missing, signature/provenance invalid, caller unauthorized, state unavailable, stale evidence, or ambiguous prior run. No child process is created.

### 2. Operator Verification

- **Input:** operator identity, approved policy record, exact proposed target/role/artifact, and expected scope.
- **Output:** signed/recorded approval bound to a run ID, artifact digest, and target request; or rejection.
- **Responsibility:** verify the human or service request is authorized and confirm the scope is disposable-only. Approval is a distinct act from provisioning and execution.
- **Trust boundary:** operator identity and approval system are external roots of trust; repository content cannot nominate its own approver.
- **Sensitive data:** operator identifiers and target metadata, not passwords or private keys.
- **Failure / NO-GO:** identity, separation of duties, or bounded scope cannot be established; approval is stale or targets source/production.

### 3. Artifact Verification

- **Input:** source revision/tree status, migration checksum, signed release metadata, artifact bundle, build provenance, dependency inventory, and external signer policy.
- **Output:** verified artifact manifest binding exact bytes/versions to their provenance, or rejection.
- **Responsibility:** verify signer against an external trust anchor; verify provenance and dependency integrity for helper bundle, Node, PowerShell, Prisma CLI/engine, native components, and runtime-loaded modules.
- **Trust boundary:** signer identity, trust roots, release channel, and expected digests are maintained outside the repository under approved key custody. A hash stored beside the artifact is not an independent trust anchor.
- **Sensitive data:** signing keys remain in protected signing systems; evidence contains public identity, digests, versions, and provenance references only.
- **Failure / NO-GO:** unknown/revoked signer, untrusted build, dirty/unreviewed migration tree, dependency mismatch, missing provenance, mutable network dependency, or checksum discrepancy.

### 4. Host / Executable Verification

- **Input:** approved host inventory, OS identity, external artifact manifest, absolute executable paths, parent path metadata, signatures, hashes, ACL/owner state, reparse/symlink status, and host execution policy.
- **Output:** evidence that the exact executable and complete helper/dependency bundle are allowed and protected for this run, or rejection.
- **Responsibility:** inspect every path component and parent; reject unapproved/reparse paths; verify ACLs and ownership; bind the verified bytes to the artifact manifest; demonstrate host enforcement against replacement between check and execution.
- **Trust boundary:** Windows host administrators and enterprise host policy. An in-process launcher cannot authenticate the already-running interpreter or defeat a full administrator.
- **Sensitive data:** host inventory and local paths; no credential material.
- **Failure / NO-GO:** path or parent writable by an untrusted identity, symlink/reparse point, signer not approved, bundle incomplete, or verification-to-execution race not demonstrably closed. A separate hash check followed by a path-based launch is insufficient.

### 5. Disposable Target Provisioning

- **Input:** operator-approved endpoint policy, fresh run ID, verified pre-MF-02 backup artifact, restore plan, and target isolation requirements.
- **Output:** a newly created disposable instance/database with external provisioning record and restore evidence. It must not overwrite/reuse a prior target.
- **Responsibility:** select/instantiate the isolated target, verify backup integrity, restore only to the new destination, record endpoint/database identity, and ensure there is no route or shared credential to source/production.
- **Trust boundary:** infrastructure control plane and its administrator, separate from repository and target database. No fixed target values are assumed here.
- **Sensitive data:** backup content and endpoint inventory; handle under data-protection policy.
- **Failure / NO-GO:** target identity ambiguous, destination exists, backup/restore cannot be verified, source/production route is possible, or reused state is detected.

### 6. Credential Provisioning

- **Input:** verified post-restore role inventory, effective privilege report, exact approved target, credential policy, and run ID.
- **Output:** fresh, short-lived target credential delivered through a secret broker/protected channel, plus a non-secret issuance reference.
- **Responsibility:** inspect restore effects (roles, password verifiers, grants, ownership, default privileges); remove/disable unexpected inherited access; rotate copied credentials; create a one-run credential only after target identity is established; define expiry/revocation.
- **Trust boundary:** credential broker and target provisioning identity. The runner cannot mint, read back, or extend credentials outside the authorized child process boundary.
- **Sensitive data:** credential secret. Never put it in source, command arguments, manifests, ordinary logs, or evidence package.
- **Failure / NO-GO:** inherited credential state unexplained, copied credential remains valid where it should not, secret delivery cannot be restricted, or revocation cannot be verified.

### 7. PostgreSQL Privilege Verification

- **Input:** full database inventory, database ACLs, `PUBLIC` grants, role membership/inheritance/SET paths, LOGIN/NOLOGIN and role attributes, object ownership/privileges, and restore method.
- **Output:** signed/redacted effective privilege report supporting a claim that the migration login can connect only to the selected disposable database and has only the required DDL/data privileges. The report signature proves document origin/integrity relative to its key, not correctness of the source database facts; an independent verifier must check the underlying inventory and external provisioning evidence.
- **Responsibility:** evaluate effective access across every database on the target instance, including implicit/default rights, owner rights, superuser bypass, memberships, assumable roles, and role attributes. Verify marker and evidence separation.
- **Trust boundary:** PostgreSQL administrator and external reviewer. Database-local catalog results do not prove a malicious administrator did not alter them.
- **Sensitive data:** role names, grants, database names; passwords/verifiers are excluded from the report.
- **Failure / NO-GO:** any non-target CONNECT/assume path, cluster-admin attribute, marker privilege for runner/migration login, unexplained ownership, or unreviewed inherited role.

### 8. Run Authorization

- **Input:** all gate evidence, operator approval, migration checksum, bounded action, exact target identity, backup/rollback plan, and current state record.
- **Output:** one-time authorization token/handle bound to run ID, artifact, target, and expiration; or rejection.
- **Responsibility:** require independent approver and policy checks; ensure no gate is inferred from a name, URL, psql session, or stale marker; atomically advance external run state.
- **Trust boundary:** external policy/approval service. The disposable database cannot authorize its own migration.
- **Sensitive data:** authorization secret/nonce remains in protected state; evidence stores only identifiers/digests.
- **Failure / NO-GO:** duplicate claim, expired/revoked state, missing reviewer, identity mismatch, or incomplete evidence.

### 9. Anti-Replay State Management

- **Input:** unique run ID, random nonce, target identity, authorization state, and monotonic external state version.
- **Output:** durable atomic transition result and append-only/tamper-evident event history.
- **Responsibility:** enforce one claim, one active execution, terminal outcomes, expiry, revocation, and no automatic retry after ambiguous results. State is external to the restored database and protected against snapshot rollback.
- **Trust boundary:** external state service/control plane; runner cannot delete/reset state or restore an older snapshot as current authority.
- **Sensitive data:** nonce raw value is short-lived and secret; store only digest and handle in evidence.
- **Failure / NO-GO:** state service unavailable, compare-and-swap failure, duplicate/concurrent invocation, stale snapshot, or inability to prove atomicity.

### 10. Prisma Execution Boundary

- **Input:** single-use authorization, approved Prisma version/engine, exact schema/migration checksum, allowlisted action/arguments, minimal environment, and one-run credential handle.
- **Output:** child lifecycle record (spawn, exit/signal, duration, run ID) and server-side correlation where available; no raw credential in output.
- **Responsibility:** invoke only the approved Prisma migration action, never an arbitrary argument vector; use verified local CLI/engine and no implicit `.env`/service-file fallback; isolate the child; report signal/exit accurately; classify uncertain outcomes `UNKNOWN`.
- **Trust boundary:** host-enforced process policy plus target credential confinement. The wrapper alone is not a security boundary.
- **Sensitive data:** connection credential and raw child output; both require restricted handling.
- **Failure / NO-GO:** executable identity changed, unknown arguments, environment contamination, credential cannot be injected safely, target evidence absent, or child outcome ambiguous.

### 11. Output Sanitization

- **Input:** stdout/stderr, driver/Prisma errors, launcher messages, server-side log excerpts, and evidence fields.
- **Output:** separate access-controlled raw log when explicitly required, plus redacted review/export log; both tagged with run ID and digest.
- **Responsibility:** redact URL userinfo, passwords, tokens, connection strings, query parameters, nonce/key material, and sensitive local paths before display/export. Redaction failure blocks evidence publication and run completion review.
- **Trust boundary:** dedicated log custodian and sanitization component; do not depend on Prisma to redact itself.
- **Sensitive data:** raw output can contain secrets and must be handled as secret-bearing data.
- **Failure / NO-GO:** adversarial redaction test fails, raw log is exposed, log storage is writable by runner, or custodian/access/retention policy is unset.

### 12. Evidence Collection

- **Input:** signed approvals, artifact/host/target/privilege evidence, state events, Prisma lifecycle, server-side correlation, postchecks, logs, and cleanup/revocation result.
- **Output:** per-run evidence package outside the target database, containing references/digests rather than secrets.
- **Responsibility:** bind every artifact to run ID and target; record producer, reviewer, timestamp, method, integrity protection, freshness, and result; preserve failure evidence too.
- **Trust boundary:** separate evidence store with append-only/tamper-evident controls and access independent from runner, provisioners, and the administrator whose evidence is reviewed. If independence cannot be achieved for a critical gate, that gate is NO-GO.
- **Sensitive data:** exclude raw credentials, private keys, raw nonce, and unredacted logs. Redacted target metadata remains access-controlled.
- **Failure / NO-GO:** incomplete package, missing reviewer, mutable evidence, stale gate, secret detected, or evidence store controlled by runner alone.

### 13. Post-Run Verification

- **Input:** Prisma child outcome, target state, `_prisma_migrations`, migration postconditions, SQL-only object inventory, baseline/reconciliation, and integration test results authorized for that run.
- **Output:** verified `SUCCEEDED`, verified `FAILED` with rollback, or `UNKNOWN`; no automatic promotion to production-ready.
- **Responsibility:** verify data/objects and migration history on the same approved target; compare expected row conservation and integrity; distinguish migration success from application compatibility and production readiness.
- **Trust boundary:** read-only reviewer/session plus external evidence record. A PostgreSQL administrator can still falsify database-local evidence.
- **Sensitive data:** business data, schema, row counts, logs.
- **Failure / NO-GO:** postcondition fails, baseline drifts unexpectedly, partial objects remain, migration history mismatches, or transaction outcome cannot be proven.

### 14. Cleanup and Revocation

- **Input:** terminal run state, child status, credential issuance record, marker/run binding, temporary files, and raw/redacted logs.
- **Output:** independently verified revocation and cleanup report; it does not erase required audit evidence.
- **Responsibility:** revoke/expire run credential, disable temporary grants, retire marker authority, remove secrets from transient storage, close child/process handles, and preserve protected logs/evidence per retention policy.
- **Trust boundary:** credential custodian/provisioning service and evidence custodian, not the runner alone.
- **Sensitive data:** credentials, nonce handles, raw logs, temporary files.
- **Failure / NO-GO:** cleanup not independently verified, credential revocation uncertain, lingering process/session, or raw logs exposed. Keep state `UNKNOWN`/`FAILED` as applicable and prohibit same-run retry.

### Component flow and evidence flow

External policy and operator approval establish the request. Artifact and host verification bind the exact code/runtime. Provisioning restores a fresh target; credential and privilege verification prove isolation and least privilege. Run authorization then performs one atomic anti-replay claim. Only then may the Prisma boundary start. Output sanitization runs on every result path; evidence collection records both successes and failures. Post-run verification determines the terminal state, after which cleanup/revocation is independently checked. No component may promote a prior component's unverified assertion into proof.

## 2. Trust chain and artifact integrity

### Required trust chain

1. A policy owner outside the repository defines accepted release source, signer, key custody, host policy, dependency source, and reviewer separation.
2. The source revision and migration are reviewed; the exact migration checksum and source tree state are recorded. The release process produces signed provenance for all shipped files and dependencies.
3. The artifact verifier obtains expected signer identity and provenance from the independently controlled release service, not the repository, a manifest signed by itself, or an adjacent hash file.
4. Host verification confirms the exact PowerShell and Node executables and complete helper bundle against that release record. Prisma CLI, schema engine, native engine components, transitive/runtime-loaded packages, and build/install scripts are included.
5. Every executable path is absolute and canonical. Inspect all path components and parents for symlinks/reparse points, owner, ACL, and mutation rights. Verify that untrusted identities cannot replace executable or parent directory contents.
6. The verified artifact must be the artifact actually executed. Required evidence includes artifact digest/version, file identity, launch path, protected parent/ACL state, process identity, and host enforcement preventing replacement between verification and process creation.

### Artifact versus execution identity

- **Artifact verified:** digest/signature/provenance match the external release policy for the exact bytes and dependency set.
- **Artifact executed:** the OS process actually maps/loads the same executable, scripts, Prisma engine, and helper files during the run.
- **Identity evidence:** independent build provenance plus a host-enforced immutable/protected bundle or equivalent race-resistant mechanism, with process and file identity evidence correlated to the run.

A hash check followed by launching a mutable path is not identity binding. A signature does not prevent replacement after verification, prove the publisher is approved, or prove loaded dependencies came from the verified bundle. File IDs and ACL snapshots are supplementary, not a race solution by themselves.

### Race/check-to-execution decision

The exact Windows mechanism remains an **OPEN DESIGN DECISION**. Candidates must be evaluated for whether the launcher can execute a verified object without reopening a replaceable path, or whether host policy makes the full artifact tree immutable to every identity that can race the launch. The mechanism must be demonstrated under the actual runner identity, including parent-directory replacement attempts. If no host-enforced method closes or acceptably bounds the race for the chosen threat model, the architecture is **NO-GO**. Do not implement based on a standalone hash check.

### Host-control options and loaded-module integrity

| Candidate control | Verification-to-execution binding | Trade-off / limitation |
| --- | --- | --- |
| OS-enforced application control with externally managed signer/hash policy | The OS checks allowed executable/module policy at load time; policy is installed and protected by host management, not by the repository. Pair with a read-only deployment tree and controlled process identity. | Stronger than a launcher hash check, but policy/signing roots become critical trust anchors. Must cover scripts, Node, Prisma CLI/engine, native libraries and child processes. Exact product/policy is OPEN. |
| Immutable or ACL-protected versioned bundle plus exclusive runner identity | Protects executable/helper/dependency files and every parent directory from modification by runner/other local principals from verification through process close. Bind versioned path and digest to run record. | Does not stop a Windows administrator, a trusted process with write rights, or a loader finding a different module outside the bundle. ACL snapshots alone do not close a race. Host enforcement and adversarial replacement test are required. |

Neither option is selected. A future implementation must evaluate a combined control and prove it on the chosen host; a separate hash plus a later path launch remains NO-GO.

The execution environment must use a minimal, explicitly constructed `PATH`, a trusted non-writable working directory, and an allowlist of environment variables. Define Windows DLL search policy so the current directory and writable/untrusted directories cannot supply native modules. Pin Node/Prisma native libraries to the protected bundle, inspect dependency resolution, and collect evidence of the actual loaded module paths using host telemetry or equivalent. Reject any module loaded from an unapproved or mutable location. If loaded-module provenance cannot be observed or constrained, native dependency integrity remains NO-GO.

### Supply-chain and key governance

The security policy owner, release channel, signer identity, signing key custody, rotation/revocation, build provenance service, dependency mirror/source, update process, and independent reviewer are all **OPEN DESIGN DECISIONS**. A recommended design discussion should consider a centrally managed signing service with controlled key custody, signed build attestations, reproducible or independently verifiable builds, dependency integrity/provenance, and release revocation. No specific vendor, key type, fingerprint, or trust root is selected here.

## 3. Disposable PostgreSQL and credential confinement

### Target provisioning design

1. The operator selects a fresh disposable instance from an externally maintained inventory. Host/address, address family, port, TLS identity, database name, and instance identifier are explicit placeholders pending approval; no environment, service-file, DNS-search, or default-port fallback is allowed.
2. Prefer a single-purpose isolated PostgreSQL instance with no route to source/production. Remote endpoints require full TLS chain and hostname verification with trust roots supplied externally. Local endpoints require evidence of the exact PostgreSQL service, binary, data directory, listener, and host administrator boundary. Loopback alone is not identity.
3. Verify the backup artifact before restore. Restore to a newly created destination; never overwrite/reuse the source, a prior disposable database, or a previously migrated target. Record backup digest, restore method, destination identity, and restore result externally.
4. Determine the restore's global effects. Database-only restore, global-role restore, and physical restore may copy different roles, password verifiers, memberships, ownership, and grants. Inventory all databases and roles after restore before provisioning credentials.
5. Remove/disable unexpected inherited roles and rotate/revoke any credential that may have been copied. Provision a new per-run login only after the target is verified. Its secret is unique to this run/instance and is not available on source/production or any other server.
6. Audit effective privileges for every database on the instance. Include direct and `PUBLIC` ACLs, database owner rights, `CONNECT`, all role memberships and inheritance/SET paths, LOGIN/NOLOGIN, superuser, CREATEDB/CREATEROLE, and effective schema/object ownership. Direct-grant inspection alone is insufficient.
7. Confirm migration owner can connect to the exact target and cannot connect to any non-target on the instance. Negative connection attempts may target disposable non-target databases or a separate synthetic disposable instance only; never probe source/production. Source/production exclusion is established through external network isolation and credential inventory evidence, not by attempting to connect there.
8. Store an external, run-ID-bound provisioning/effective-privilege report. The provisioning service produces it; an independent reviewer verifies it before Prisma authorization. Any restore, grant, credential, route, TLS, or target change invalidates the report. Exact time expiry is an operator decision; one-run credentials expire/revoke after success, failure, or `UNKNOWN`.

### Evidence types and what each proves

| Evidence source | Can support | Cannot establish by itself |
| --- | --- | --- |
| External provisioning record | Which instance/database was created, restore job, network policy, certificate identity, role/credential issuance. | That Prisma later connected to it unless credential/route confinement and execution correlation hold. |
| psql session | Identity observed by that particular psql connection; read-only catalog reports if the session is trusted. | Prisma connection identity, isolation from another endpoint, or integrity against a privileged PostgreSQL administrator. |
| Prisma connection/execution | Action, executable, arguments, run ID, child lifecycle; same-connection SQL result if a reviewed migration-session attestation exists. | Host/server identity solely from URL text, or trustworthiness of the executable if its chain is unverified. |
| PostgreSQL server logs | Correlation of database, role, application name, time, backend/session and connection origin when correctly configured. | Cryptographic proof by itself; logs may be altered by PostgreSQL/host administrators, and client-set fields can be spoofed. |

The target binding is acceptable only when the isolated instance is the sole server able to accept the new credential, database grants make the exact target the only database it can access, and the execution evidence correlates Prisma to that target. If those facts cannot be proved, use a reviewed same-connection attestation or remain NO-GO. A psql preflight is supplemental only.

## 4. Operational privilege model

No GRANT statements or final role names are specified. The following model is proposed for design review; exact identities, grants, and ownership require operator approval.

| Principal | LOGIN | CONNECT | Ownership / DDL | Membership / SET or assume role | Marker | Evidence | Revocation |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Operator / policy approver | No routine PostgreSQL login. External human/service identity only. | No routine access to source, production, or disposable DB. | No migration schema ownership or application DDL. | No membership in marker/migration roles. | Cannot silently modify marker via runner identity. | Can approve but cannot rewrite append-only evidence. | External identity can revoke approval before RUNNING; cannot retroactively falsify run record. |
| Provisioning service | Privileged login only to the isolated disposable infrastructure, if required; exact model OPEN. | May provision target only within disposable environment; no source/production access. | Narrow to its assigned provisioning function. Do not combine instance/database administration, marker ownership, credential custody, and evidence approval by default. | No broad reusable membership; any scoped admin role is separately audited. | Marker creation belongs to a separate marker provisioner where feasible. | Writes only its own signed provisioning record; cannot approve or independently verify it. | Can disable assigned resources; actions must be externally audited. |
| Marker owner | Prefer `NOLOGIN`; exact provisioning path OPEN. | No general database login. Marker object is scoped to target DB. | Owns only marker object/schema; no migration/application DDL. | Runner/migration owner cannot be members or assume it. | Can create/maintain per-run marker only via provisioner; cannot alter external state store. | Cannot edit evidence package. | Provisioner revokes marker authority; stale marker is invalidated/ignored after restore. |
| Runner / launcher process | Dedicated noninteractive OS identity; no reusable PostgreSQL login. | No direct DB connection. Prisma child receives a one-run credential only after authorization. | No DB ownership/DDL. | Cannot assume operator, marker owner, or migration owner OS/DB roles. | No write/DDL; read only if a reviewed check requires it. | Cannot alter evidence store or raw logs. | Host/bootstrap can terminate process and revoke authorization; OS boundary must be proven. |
| Migration owner / Prisma login | Short-lived LOGIN for one authorized run; exact credential delivery OPEN. | CONNECT only to target; effective denial on all non-target databases/instances. | Only the disposable schema/object ownership and DDL/data rights migration requires; no cluster admin. | No superuser, CREATEDB, CREATEROLE, marker membership, or broad SET ROLE. | No create/update/delete/ownership; read only if migration check needs it. | Cannot rewrite external evidence/logs. | Credential custodian revokes on every terminal state; verify sessions closed or terminate under approved cleanup procedure. |
| Evidence/log custodian | No database login required. | No target access unless strictly needed for a separately audited read-only export. | No DB ownership/DDL. | No membership in target roles. | Cannot alter database marker. | Writes append-only/tamper-evident evidence store; controls raw and redacted log access separately. | Retention/legal hold and access revocation by policy owner. |

### Runner and migration-owner alternatives

| Choice | Boundary | Main risk | Assessment |
| --- | --- | --- | --- |
| A. Separate principals | Runner is a dedicated OS/service identity without a DB login. A broker releases a one-run migration-owner credential only to the Prisma child after authorization. Migration owner is a disposable-target-only PostgreSQL login. | Secret may still be visible to same-token processes or administrators; broker/OS process isolation must prevent access; a broad `SET ROLE` substitute would collapse the boundary. | **Recommended conservative choice**, only if host controls and secret delivery are proven. Otherwise NO-GO for the malicious-local-user claim. |
| B. Same principal | Runner and Prisma use the same OS/DB principal, which has migration-owner DDL rights. | Any process with that identity or credential can invoke Prisma directly; no distinct execution privilege boundary exists. | Simpler but weaker. Acceptable only if the stated threat model is accidental misconfiguration and isolated target/credential controls contain impact. Must not claim launcher exclusivity. |

Choice A is the design recommendation, not an approved final role model. If the host cannot isolate the broker/child secret or prevent direct credential reuse, either narrow the security claim to target isolation or stop. Do not compensate with role-name prefixes.

### Provisioning authority alternatives

| Model | Privilege and objects | Credential access | Evidence / self-approval | Compromise impact | Required control |
| --- | --- | --- | --- | --- | --- |
| A. One provisioning service | May create/restore instance/database, roles/grants, credentials, and marker if duties are not separated. | Potentially sees admin and runner credential material. | Can produce most provisioning evidence; high self-approval and evidence laundering risk. | Can create an apparently valid but mis-scoped target and matching evidence. | Not recommended. If unavoidable, require external dual approval, immutable external audit, and a separate verifier; residual concentration remains. |
| B. Split duties | Infrastructure Provisioner creates isolated instance/database; Credential Broker rotates/issues one-run secret; Marker Provisioner creates only target marker; Independent Evidence Verifier reads source records and signs review. | Each service receives only its function's secret; verifier sees references/digests, not credentials. | Producers cannot approve their own evidence; independent verifier checks source records and stores approval separately. | Compromise is contained to one responsibility, subject to infrastructure administrator residual rights. | **Recommended conservative model.** Requires separate identities, audit channels, and proof that memberships/assumption paths do not recombine authority. |

No final grants or credentials are specified. If the platform cannot provide distinct identities, dual control and external immutable audit become required compensating controls. If neither can be demonstrated, target provisioning is NO-GO. The split model and any compensating control require operator approval.

## 5. Run authorization, migration outcome, and cleanup state

Authorization, database outcome, and execution/cleanup are independent dimensions. A failure in cleanup must not rewrite a known database outcome. No single label is allowed to hide a credential that may still be active.

### Authorization lifecycle

| State | Meaning | Terminal? |
| --- | --- | --- |
| PREPARED | Evidence assembled; no claim or Prisma execution. | No |
| CLAIMED | Unique nonce atomically consumed for this run. | No |
| AUTHORIZED | Independent approver approved exact target, artifact/checksum, action and expiry. | No |
| CONSUMED | Authorization irreversibly consumed immediately before process creation. | Yes for authorization; execution has its own status |
| EXPIRED | Authorization window ended before consumption. | Yes |
| REVOKED | Approval withdrawn or target/credential invalidated before consumption. | Yes |

### Authorization transitions

| From | Event → To | Conditions | Actor | Atomic action | Reject / fail-closed behavior |
| --- | --- | --- | --- | --- | --- |
| PREPARED | Claim → CLAIMED | Unique run ID and nonce; current evidence; no prior claim. | External state authority. | Atomic compare-and-swap consumes nonce digest and appends corresponding event in the same transaction/source-of-truth operation. | Duplicate nonce/run, stale evidence, unavailable state authority: no claim and no Prisma. |
| PREPARED | Expiry → EXPIRED | No claim/child exists. | State authority. | Append terminal event and update materialized state atomically. | If concurrent claim wins, expiry cannot overwrite it. |
| PREPARED | Withdraw → REVOKED | No child exists. | Independent approver/state authority. | Append terminal event and update state atomically. | If claim wins first, process the resulting CLAIMED state through its own revoke transition. |
| CLAIMED | Approve → AUTHORIZED | Exact target, artifact, checksum, action, window, backup and stop plan reviewed. | Independent approver. | Atomic event/state transition bound to those digests. | Stale/changed evidence, self-approval, expiry, or duplicate approval: reject. |
| CLAIMED | Expire/revoke → EXPIRED/REVOKED | Prisma not started. | State authority/independent approver. | Atomic terminal event; invalidate credential handle. | Cannot overwrite AUTHORIZED/CONSUMED or any terminal state. |
| AUTHORIZED | Start → CONSUMED | All gates rechecked; lock acquired; one-run credential ready; no other runner. | Trusted execution boundary. | Atomically consume authorization and append event before attempting child creation. | Any mismatch, lock conflict, expiry, revoked credential or state-store failure: no spawn. |
| AUTHORIZED | Expire/revoke → EXPIRED/REVOKED | No child start/authorization consumption. | State authority/independent approver. | Atomic terminal event and credential-handle invalidation. | If CONSUMED already committed, do not transition authorization; use execution/outcome dimensions. |
| CONSUMED / EXPIRED / REVOKED | Retry or reauthorization on same run → rejected | Always. | None. | Record rejected attempt externally; no state rollback. | Any request to return to PREPARED/CLAIMED/AUTHORIZED is rejected. A new run requires a new target and approval. |

### Migration outcome

The outcome is a monotonic record of the migration transaction result. The exact target-side evidence source, Prisma correlation method, and independent read-only access path remain **OPEN** until selected and demonstrated. Child-process evidence, connection evidence, migration-session evidence, transaction outcome, and postcondition results are distinct and cannot substitute for one another:

1. **Child creation:** OS evidence that a Prisma process exists; this proves no database connection or migration activity.
2. **Prisma connection:** target-side evidence correlated to that child/run; a separate `psql` session or URL does not prove it.
3. **Migration session/execution:** evidence that the correlated Prisma session began the migration transaction/statements; connection alone does not prove this.
4. **Transaction outcome:** positive evidence that the migration transaction committed or rolled back; process exit code alone is insufficient.
5. **Postcondition:** read-only checks of resulting schema/data invariants; passing them does not alone prove which transaction committed, and failing them does not undo a known commit.

| From | Event → To | Required conditions and positive evidence | Independent verifier | If evidence is incomplete, contradictory, or unavailable |
| --- | --- | --- | --- | --- |
| NOT_STARTED | Proven pre-execution condition → NOT_STARTED | Evidence establishes no child was created, no Prisma connection/session was established, and no migration execution began. | Independent runtime/DB verifier using the selected OS and target-side sources. | Set UNKNOWN if any of those facts cannot be established. The exact proof sources are OPEN. |
| NOT_STARTED | Migration transaction commit → COMMITTED | Positive target-side evidence identifies the authorized Prisma run/session and migration transaction and establishes its durable commit. Correlated `_prisma_migrations` and postcondition evidence are corroborating evidence, not substitutes for transaction commit proof. | Independent DB/runtime verifier with read-only access to source telemetry/catalogs. | Set UNKNOWN; do not infer commit from child exit code, connection, migration row alone, or postcondition alone. |
| NOT_STARTED | Migration transaction rollback → ROLLED_BACK | Positive evidence identifies the authorized migration transaction and establishes rollback, corroborated by read-only verification that no migration effects committed. | Independent DB/runtime verifier with read-only access to transaction/session evidence and target state. | Set UNKNOWN if rollback or absence of committed effects cannot be positively established. |
| NOT_STARTED | Outcome cannot be proven → UNKNOWN | Child/session may have started, connection or migration activity is ambiguous, evidence conflicts, or outcome evidence is lost. | Independent verifier records the uncertainty and evidence gap. | UNKNOWN is terminal; retire/isolate the target, prohibit same-run retry, and require a new target/run/authorization for later work. |
| COMMITTED | Any later conflicting evidence → no outcome transition | COMMITTED remains immutable. Append a separate discrepancy finding, quarantine the target, and investigate without rewriting the adjudicated outcome. | Independent reviewer not empowered to alter the original source evidence or finalized record. | No same-run retry or automatic correction. If the original COMMITTED adjudication cannot be trusted, the run record is disputed and remains NO-GO; do not silently relabel it UNKNOWN. |
| ROLLED_BACK | Any later conflicting evidence → no outcome transition | ROLLED_BACK remains immutable. Append a separate discrepancy finding and quarantine the target. | Independent reviewer not empowered to alter the original source evidence or finalized record. | No same-run retry or automatic correction; disputed evidence requires separate review and a new run/target. |
| UNKNOWN | Any later evidence → no outcome transition | UNKNOWN is terminal for this run; later evidence may be appended but cannot authorize retry or rewrite the outcome. | Independent reviewer. | Keep target retired; all retry requests for this run are rejected. |

`NOT_STARTED` is assigned only with positive proof of non-execution. When that proof is unavailable, use `UNKNOWN`. `COMMITTED`, `ROLLED_BACK`, and `UNKNOWN` are terminal outcomes; in particular, no `COMMITTED → UNKNOWN` or `ROLLED_BACK → UNKNOWN` transition is allowed. A postcondition failure after commit leaves outcome `COMMITTED` and sets execution status `FAILED`. Cleanup/revocation failure never rewrites a known outcome. No source for the required positive evidence is claimed to exist until it has been selected, privilege-audited, and independently verified.

### Execution/cleanup status

| Status | Meaning | Permitted transition |
| --- | --- | --- |
| PENDING | Run is prepared/authorized; Prisma child creation is not confirmed. A child may exist if creation evidence/state update is interrupted, so PENDING after a crash is not permission to spawn again. | RUNNING, FAILED, CLEANUP_PENDING, or REVOKED |
| RUNNING | Prisma child creation is confirmed and recorded; connection and migration execution remain separate evidence milestones. | SUCCEEDED, FAILED, or CLEANUP_PENDING |
| SUCCEEDED | Migration outcome is COMMITTED, required postcondition passes, evidence is complete, and no execution validation failed. Cleanup is not implied unless status later reaches REVOKED. | CLEANUP_PENDING |
| FAILED | Execution/validation did not meet acceptance, including pre-spawn failure, rollback, or committed-but-invalid postcondition. Migration outcome remains separately recorded. | CLEANUP_PENDING |
| CLEANUP_PENDING | Process/session, credential, marker authority, log/evidence, or other cleanup/revocation is not fully verified. Credential is treated as active and risky. | REVOKED only after every required cleanup action is independently verified; otherwise remains pending. |
| REVOKED | Credentials/grants/marker authority are revoked, child/session is closed or target isolated, and cleanup is verified. Terminal for this run. | None |

### Execution/cleanup transitions

| From | Event → To | Prerequisites | Minimum evidence | Cleanup action | Insufficient-evidence behavior |
| --- | --- | --- | --- | --- | --- |
| PENDING | Authorization expires before child → REVOKED | No child creation; authorization expired before consumption. | External state event proving expiry and OS/process inventory proving no child was created; credential issuance state checked. | If no credential/handle was issued, record no-resource closure. If issued, use the next row instead. | If child may exist, retain PENDING for recovery, prohibit spawn, and treat migration outcome as UNKNOWN unless positively proven otherwise. |
| PENDING | Authorization revoked before child; no credential/handle issued → REVOKED | Authorization not consumed; no credential or secret handle issued; no child. | Signed/atomic revoke event, credential broker issuance query, and OS evidence of no child. | Record completed no-resource cleanup; no secret revocation is presumed necessary only when broker proves none was issued. | If issuance or child state is uncertain, move to CLEANUP_PENDING; never claim REVOKED. |
| PENDING | Authorization revoked/expired; credential/handle was issued → CLEANUP_PENDING | No child creation is confirmed; a credential/handle may be exposed. | Revoke/expiry event and broker issuance record tied to run. | Revoke handle/credential and check active sessions; independently verify result. | Remain CLEANUP_PENDING; credential is active-risk. Do not spawn or reuse target. |
| PENDING | Credential revoke failed/unknown → CLEANUP_PENDING | Credential/handle was issued, or issuance cannot be ruled out. | Failure receipt or missing confirmation is recorded. | Isolate target and escalate to credential custodian; do not report completion. | Remain CLEANUP_PENDING and treat credential as active-risk. |
| PENDING | Pre-spawn authorization, artifact, host, or target validation fails → FAILED | No child is created; authorization/target validation rejects before process creation. | Rejection event plus positive OS evidence that no child/session was created; credential/handle issuance state from the broker. | Revoke any issued credential/handle; if none was issued, record that verified fact. | If a child/session may exist, do not use this row; reconcile as RUNNING/UNKNOWN and prohibit relaunch. |
| PENDING | Spawn attempt fails before child creation → FAILED | Authorization was consumed; OS proves child creation failed and no Prisma session/migration activity began. | Process supervisor's failed creation record and independent process/session evidence. Outcome remains NOT_STARTED only if Section 5 proof threshold is met. | Revoke any issued credential/handle and close resources. | If a child, connection, or session may have begun, set outcome UNKNOWN; do not use the proven-no-child path. |
| PENDING | Child creation confirmed → RUNNING | Authorization is CONSUMED; host/target checks pass. | OS process identity, start event, executable identity and run correlation. This proves child creation only. | Continue observing; connection and migration-start evidence are collected separately. | If state update fails after process creation, do not relaunch; reconcile events and treat execution/outcome as ambiguous. |
| RUNNING | Child exits before Prisma connection/migration start is established → FAILED | Child existed; connection/session/execution has not been proven. | Child exit/close plus affirmative evidence of no Prisma connection/session/migration execution to retain NOT_STARTED. | Revoke credential, verify no remaining session/process, then enter cleanup. | Absence of client output or a separate psql result is insufficient; if non-execution is unproven, set UNKNOWN. |
| RUNNING | Migration rollback positively verified → FAILED | Migration session/execution began and transaction rollback/no committed effects are proven. | Section 5 ROLLED_BACK evidence package. | Close session/process and revoke credentials. | If rollback or no-commit evidence is incomplete/conflicting, set UNKNOWN. |
| RUNNING | Commit and acceptance checks pass → SUCCEEDED | Transaction commit is positively established; postcondition/evidence pass. | Section 5 COMMITTED evidence plus postcondition and complete evidence package. | Begin cleanup after recording success. | Missing commit evidence or failed postcondition prevents SUCCEEDED; retain known outcome separately. |
| RUNNING | Commit known but postcondition/evidence validation fails → FAILED | COMMITTED is positively established, but acceptance fails. | Commit evidence and specific failed check/evidence gap. | Quarantine target for read-only diagnosis; revoke credential and close sessions. | Do not rewrite COMMITTED as ROLLED_BACK or retry same run. |
| RUNNING | Signal, timeout, crash, or connection loss while outcome may be in progress → FAILED | Process/session may have begun; outcome not yet positively established. | Process/signal/connection records and any available target evidence. | Stop retries, revoke credential, close/contain sessions, retire target if unresolved. | Set outcome UNKNOWN unless COMMITTED or ROLLED_BACK is positively proven; preserve CLEANUP_PENDING until cleanup verified. |
| RUNNING | Revoke/abort requested while child may still run → CLEANUP_PENDING | Authorization is revoked or incident response requests stop; child/session may remain active. | Revoke event, process supervisor state, and target-session correlation if available. | Signal/stop under approved procedure, revoke credential, terminate sessions only under separately approved authority. | Remain CLEANUP_PENDING until process/session and credential state are independently verified; outcome UNKNOWN if ambiguous. |
| SUCCEEDED / FAILED | Cleanup starts → CLEANUP_PENDING | Execution result recorded; cleanup is not yet independently complete. | Cleanup event linked to run and recorded outcome. | Revoke handles/credentials, close process/session, invalidate marker authority, store evidence. | Stay pending while any cleanup/evidence action is unverified. |
| CLEANUP_PENDING | Cleanup/revocation succeeds → REVOKED | All required cleanup actions complete. | Independent confirmation of credential invalidation, process/session closure or target isolation, marker-handle invalidation, and evidence receipt. | Record receipts; retain migration outcome and evidence. | Do not treat a request/exit code alone as confirmation. |
| CLEANUP_PENDING | Cleanup/revocation fails or remains uncertain → CLEANUP_PENDING | Any credential, session, process, marker handle, or evidence action is unresolved. | Failure/timeout/missing receipt recorded. | Isolate target; retry only cleanup/revocation, never migration; escalate to custodian. | Keep credential active-risk and prohibit target reuse. |
| REVOKED | Any attempt to resume/retry same run → REVOKED | Terminal state. | Rejected request event. | No migration action. | Reject; require new target, run ID, nonce, credentials, and approval. |

The selected pre-spawn policy is explicit: direct `PENDING → REVOKED` is allowed only when no credential/secret handle was ever issued and independent evidence confirms no child/session exists. If a credential/handle was issued, expiry or revocation goes through `CLEANUP_PENDING`; it reaches `REVOKED` only after effective revocation and closure are independently verified. A credential revoke request is never treated as successful revocation.

Outcome/status cases are therefore represented independently: COMMITTED + FAILED is valid when postcondition fails; COMMITTED + CLEANUP_PENDING is valid when credential revocation fails; ROLLED_BACK + CLEANUP_PENDING is valid when rollback is known but cleanup is incomplete; UNKNOWN + CLEANUP_PENDING is valid when both migration result and cleanup remain uncertain. The status table's permitted edges are exactly those enumerated in the transition table; no unlisted edge is allowed.

### State store and event atomicity

The conceptual source of truth is one external, monotonic event log in which a transition event is the authoritative state change. The event append must be atomic and conditional on the expected prior state/version; current state is derived from committed events or updated transactionally with the event in one storage transaction. A separate “write state then append log” sequence is prohibited unless a transactional outbox makes both recoverable without exposing an active state absent its event.

- Crash before transaction commit: neither event nor state transition is visible; retrying the compare-and-swap is safe only if the nonce remains unclaimed.
- Crash after commit but before response: read the authoritative log/version; do not repeat claim or transition blindly.
- Store unavailable or event/state mismatch: fail closed, mark unresolved execution UNKNOWN if Prisma may have started, otherwise leave authorization unusable and revoke it.
- Recovery/reconciliation may append a finding and move a nonterminal run to a safer terminal/pending condition. It must never reactivate terminal authorization, outcome, or run state.
- Snapshot/restore of the disposable database cannot restore the external claim. Snapshot/restore of the state service must be prevented or detected through an external monotonic generation/anti-rollback control. Technology and operator remain OPEN DESIGN DECISIONS.

The database marker is supplemental target/run binding, not authorization. A marker copied by restore is stale and ignored. A new marker, if retained, is provisioned after restore and compared with the external run ID/target/nonce digest. Marker mismatch blocks launch; no operation may overwrite it merely to pass validation.

## 6. Prisma execution boundary

### Invocation contract

- Approved Prisma CLI/engine versions and artifact digests are **OPEN DESIGN DECISIONS**. Version must be pinned and tied to the reviewed migration checksum and lockfile.
- Argument allowlist contains only the specific migration action authorized for the run and an explicit schema path. No free-form extra arguments, shell expansion, `npx` resolution, or alternative entry point is permitted by the trusted boundary. The disposable tombstone stays disabled until a separate implementation and security review.
- Environment is allowlisted from an empty baseline. No ambiguous `.env`, `DATABASE_URL` fallback, `PG*` service/credential overrides, `NODE_OPTIONS`, `NODE_PATH`, npm config, or inherited production setting may influence target or executable selection. `PATH` is minimal and constructed from trusted paths; working directory and DLL/library search paths are trusted and non-writable; dynamic modules must resolve only to approved bundle/system locations. Exact safe variables and loader policy remain an implementation design task.
- Credential is retrieved just in time through an approved broker and exposed only to the Prisma child for one run. Do not place secrets in command-line arguments, logs, manifest, or parent environment longer than needed. Whether a protected handle/pipe or child-only environment is feasible and auditable is OPEN DESIGN DECISION.
- Process creation uses the verified executable/engine and host race-control design. `shell` interpretation is prohibited. A wrapper is not a security boundary unless OS policy and credential confinement enforce the claimed boundary.
- Record spawn success, PID/process identity, exit code, signal, elapsed time, and close event. A spawn error before child creation is distinct from an error after start. Signals are forwarded once; after start, signal/connection loss with uncertain database outcome is UNKNOWN.

### Timeout layers and proof

Timeouts are separate controls and must not be inferred from one another:

| Layer | Purpose | Application point | Required evidence |
| --- | --- | --- | --- |
| Wrapper/process deadline | Bounds launcher/child lifetime and controls signal/termination handling. | Host process supervisor around the actual Prisma child. | Supervisor policy/version, monotonic start/deadline, signal/close record. |
| Prisma/connect timeout | Bounds connection establishment/retry behavior for the Prisma engine. | Explicitly supported Prisma/driver configuration for the selected version. | Versioned config and correlated Prisma/target logs; no reliance on an environment default. |
| Database session timeout | Bounds idle/open transaction sessions, including abandoned sessions. | Applied to the actual migration database role/session by approved DB policy or the same Prisma session. | Effective session setting observed from the actual Prisma backend or independently enforced role/database policy plus server log correlation. |
| Statement timeout | Bounds each statement on the migration connection. | Actual Prisma migration connection/session, not a separate psql session. | Same-session setting/attestation or server-side evidence tied to the Prisma backend and migration statement. |
| Lock timeout | Bounds lock acquisition by migration statements. | Actual migration transaction/session. | Same-session setting/attestation or server-side evidence tied to the Prisma backend. |

Numeric values are OPEN DESIGN DECISIONS and must be selected from measured migration duration/lock behavior on an approved disposable clone and operator review. A psql timeout setting does not prove a timeout is active on Prisma. If the migration connection cannot receive and prove required limits without changing the portable migration artifact, target/session enforcement must be designed separately; otherwise NO-GO. A timeout or connection loss after execution may have begun sets migration outcome UNKNOWN unless commit/rollback is positively established.

### Threat claims and target evidence

- **A. Prevent accidental wrong target:** exact explicit target, single-purpose instance, run-specific credential, exact database access, fail-closed missing/mismatch checks, and operator review reduce mistakes.
- **B. Prevent local user direct Prisma invocation:** requires a dedicated OS identity, host-enforced process/application policy, protected executable tree, and credential confinement that prevents arbitrary processes from obtaining/reusing the migration secret. If these controls cannot be demonstrated, do not claim only the launcher can execute migration.
- **Target evidence:** provisioning record + effective-grant audit + one-instance credential exclusivity + exact database CONNECT are the primary binding. Prisma invocation evidence must correlate run ID, executable, target DB, and session through trusted server-side logs or reviewed same-connection attestation when available. `application_name` is a correlation label, not authentication. Server logs can be altered by a PostgreSQL/host administrator. A separate psql session, URL text, or identical credentials is not proof of Prisma's target.

## 7. Logging and evidence

### Output handling policy

- **Raw output:** may contain secrets and is treated as secret-bearing. It is stored only when required for incident/debug evidence, in a separately designated restricted store, distinct from redacted output. The runner cannot write, read back, or delete finalized raw evidence. Access is audited and limited to named log custodians/incident responders. Exact store, owner, and retention duration are OPEN DESIGN DECISIONS.
- **Redacted output:** separate derived artifact for review/sharing, stored under its own access policy. It must not contain URL userinfo, password, token, connection string, nonce/key material, or sensitive local paths. Preserve enough non-secret context (run ID, tool/version, action, timestamps, error class/SQLSTATE where safe, exit/signal) for diagnosis.
- Sanitization covers encoded and nested URLs, percent-encoded credentials, URI query values, multiline/log-injection text, JSON escaping, stack traces, PostgreSQL/driver errors, PowerShell errors, and child output. Allowlist safe fields instead of relying only on a growing denylist.
- Adversarial tests must include credentials/tokens in varied casing, quoting, encoding, truncation, multiline and error positions. Any detector miss is a failure. Independent privacy/security reviewer approves test corpus and samples. Passing tests do not guarantee future tool versions will never emit secrets; retest on every dependency/logger change.
- If sanitization fails, stop publication, quarantine raw files, revoke credentials, mark run FAILED or UNKNOWN according to execution state, and do not treat a redacted report as available.
- Log custodian, storage systems/locations, retention, raw/redacted access roles, legal hold, and audit-log ownership are OPEN DESIGN DECISIONS. Evidence-store outage or inability to prove immutable receipt prevents SUCCEEDED; retain the migration outcome separately and set execution status FAILED or CLEANUP_PENDING as appropriate. Do not claim raw output is safe to disclose.

### Evidence package per run

Evidence is outside the target DB, run-scoped, integrity-protected, and contains references/digests—not secrets. Evidence store custodian is separate from runner/provisioners and is independently reviewed; if the store is controlled by the runner, provisioner, or administrator whose evidence it holds, the gate is NO-GO:

- run ID; authorization, migration outcome, execution/cleanup transitions, nonce digest/reference, timestamps, expiry and reviewer approvals;
- target provisioning record, server/database identity, endpoint policy, TLS identity, backup digest and restore report;
- artifact source revision/tree status, migration checksum, helper/Node/PowerShell/Prisma/engine/dependency digests and build provenance;
- credential issuance/rotation/revocation references, post-restore role inventory, all-database effective CONNECT and membership reports, and disposable-only negative test results;
- OS identity, absolute executable paths, parent ACL/reparse/ownership report, and race-control evidence;
- Prisma arguments with secrets removed, allowlisted environment names (not secret values), process lifecycle, exit/signal, and server-side correlation;
- raw/redacted log digests, redacted output, access/retention references, adversarial test version/result;
- migration/postcondition/integration result, `_prisma_migrations` evidence, SQL-only object and data reconciliation evidence;
- cleanup, session termination, credential revocation and reviewer sign-off.

No raw password, password verifier, private key, raw nonce, complete credential URL, or unredacted log is included in the evidence package. Evidence authenticity (who produced/signed it), integrity (whether bytes changed), correctness (whether source facts are true), and independence (whether verifier/store are separate from producer) are distinct properties. A signature proves origin/integrity relative to its key only; it does not prove database input correctness. Critical evidence requires an independent verifier and store custodian; “where feasible” is not an exception for a critical gate. If independence cannot be achieved, explicitly limit the claim and mark the gate NO-GO. Retention and exact storage technology are OPEN DESIGN DECISIONS.

### Critical-gate evidence responsibility matrix

The rows below define required privilege boundaries; they do not assert that the identities, systems, or controls already exist. Five separate properties must be evidenced and must not be conflated: organizational separation (different accountable duties), identity separation (distinct authenticated principals), effective privilege separation (the verifier cannot change the fact source or evidence), telemetry independence (the producer cannot rewrite the audit source used by the verifier), and evidence-store independence (the producer/verifier cannot change finalized evidence). Different names or accounts alone do not prove any of these boundaries.

For every gate, the verifier must be read-only against the source facts, must not own/administer that source, and must not have any direct or indirect route to modify it. The verifier must also lack write, delete, ACL/retention administration, and audit-trail control over the evidence store. A signed report proves attribution/integrity relative to its key, not truth. If the verifier is an administrator of the source, can assume such a role, or can manipulate the telemetry, the verifier is not independent and the gate is NO-GO.

| Critical gate | Facts/source and producer/manager | Verifier and effective rights on source facts | Verifier rights on evidence store | Independent telemetry/audit | Proof required for the boundary | Custodian and approver | NO-GO condition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Artifact, signer, provenance, dependencies | Release source, signer/provenance records, build/dependency inventory; managed by release/build and signing authorities. | Independent release-security verifier; read-only to original release records and artifact bytes; not a signer, build/release admin, trust-policy editor, or dependency publisher. | Read-only after receipt; cannot append/replace finalized reports, alter ACL/retention, or manage audit logs. | Independently administered release/audit records and provenance; repository copies are not the trust source. | Effective identity/role inventory showing no direct, inherited, delegated, break-glass, or alternate write/admin path to release, signer, provenance, or evidence records; independent audit of access. | Evidence custodian outside build/release administration; approver is policy owner plus separate security reviewer. | Verifier can publish/sign the artifacts under review, edit trust roots, or alter source/evidence records. |
| Host identity, executable and loaded modules | Host/process/path/ACL/application-control/module facts; produced or managed by host-control and runner-bundle administrators. | Independent host-security verifier; read-only to host audit facts and bundle state; not a host/runner administrator and cannot change application-control policy or bundle/parent ACLs. | Read-only after receipt; no evidence-store or audit-policy administration. | Protected host audit/telemetry channel controlled separately from the process/bundle being checked. | Effective OS group/token/ACL and delegated-admin review, including parent paths, reparse/symlink handling, policy-management rights, service accounts and break-glass access; access/change audit. | External custodian outside host/runner write control; approver is host-security owner plus policy owner. | Verifier or telemetry producer can replace executables/modules, change host policy, or suppress/alter the audit source. |
| Target provisioning, backup, restore and isolation | Instance/database, network, backup and restore facts; managed by infrastructure and backup/restore operators. | Independent infrastructure/DB verifier; read-only to inventory, network, backup and restore records; not a target provisioner, backup admin, network admin, host admin, or PostgreSQL admin for the facts being verified. | Read-only after evidence receipt; no store administration. | Independently administered infrastructure/network/backup audit records, corroborated by external inventory. | Effective cloud/host/network/database role and delegated-admin analysis, including inherited memberships, control-plane roles, service principals, emergency access and audit-log administration. | External custodian outside provisioning/backup control; approver is infrastructure owner plus policy owner. | Verifier can create/replace the target or backup, alter isolation, or rewrite the source records. |
| Effective privileges and per-run credential confinement | Roles, memberships, CONNECT/ownership/ACL facts and credential issue/revoke records; managed by DB administrators and credential broker. | Independent DB-security verifier; read-only to instance-wide catalogs and broker receipts; not a PostgreSQL superuser, role/grant manager, broker administrator, or holder of an alternate credential with such rights. | Read-only after receipt; cannot manage evidence ACLs, retention, or audit logs. | Separately controlled broker audit and DB/instance audit; telemetry controlled by the same DBA is not independent of that DBA. | Effective privilege evaluation covering PUBLIC, direct/inherited memberships, INHERIT/SET ROLE paths, object/database ownership, superuser/CREATEDB/CREATEROLE, delegated APIs, service identities, alternate credentials and break-glass; demonstrate no path to change source facts/evidence. | External custodian outside broker/DB administration; approver is credential custodian plus policy owner, with verifier independent of both. | Any effective admin/write path exists, the inventory omits an alternate route, or verifier/telemetry is controlled by the DBA being checked. |
| Run authorization and anti-replay | Approval, run ID/nonce claim, lifecycle events and state-store facts; managed by operator/approver and state authority. | Independent security verifier; read-only to state/event records; not the approver, state-store administrator, nonce issuer, or authority able to roll back/restore the state source. | Read-only after receipt; cannot append, rewrite, delete, restore, or administer audit state. | External monotonic event/audit source independent from runner, state-service operators, and disposable database snapshots. | Effective state-service roles, membership, restore/rollback powers, event-store mutation rights and audit access, plus evidence of atomic claim and anti-rollback enforcement. | Custodian separate from state authority/runner; approver is authorized operator/policy owner distinct from verifier and state operator. | Verifier or state operator can silently reset/replay events, or only a mutable local record proves approval. |
| Prisma execution and target correlation | Child/process/argument/environment facts plus Prisma backend/session/migration facts; produced by runner/host and PostgreSQL telemetry authorities. | Independent DB/runtime verifier; read-only to host and DB telemetry; not the runner, host administrator, PostgreSQL administrator, log administrator, or person who can alter either source. | Read-only after receipt; cannot alter finalized raw/redacted evidence or audit trail. | Correlated host process telemetry and target-side session audit must have separately controlled producers; a client-set label or same-admin log is not independent. | Effective OS and PostgreSQL privileges, telemetry administration rights, log deletion/configuration rights, DB roles/memberships, and alternate paths reviewed; prove verifier cannot change either process or session source. | External custodian outside runner/host/DB-admin control; approver is authorized operator plus independent security reviewer. | Prisma target claim relies only on URL/psql, or verifier/telemetry producer can manipulate the process/session facts. |
| Postcondition, cleanup and revocation | Schema/data/ledger/trigger facts, migration history, session closure, credential revocation and target disposition; produced by target, Prisma history, broker and host/session systems. | Independent DB/security verifier; read-only to every queried source; not a schema/data owner, migration owner, DBA, credential/session administrator, or cleanup operator for the facts under review. | Read-only after receipt; cannot change reports, receipts, retention/ACLs, or audit trail. | Independent catalog/data reads plus separately controlled migration, broker and process/session audit records; database-side evidence alone is not independent of a DBA. | Effective access analysis across DB, broker, host/session and evidence systems, including indirect roles, DDL/data write, session termination, revocation, restore and audit-log control. | External custodian outside runner/broker/DB administration; approver is policy owner plus independent reviewer. | Verifier can alter the state being reconciled or the evidence of cleanup/revocation, or source evidence is controlled only by the administrator under review. |

The exact identity/role inventory, effective-access evaluation method, source audit channel, evidence-store policy, and named custodians/verifiers/approvers are **OPEN**. Required evidence must enumerate direct and indirect privilege paths: role/group membership and inheritance, role assumption/delegation, ownership, administrative APIs, service principals, alternate credentials, break-glass rights, and ability to configure/delete telemetry or restore snapshots. An independent reviewer must inspect the effective-rights result and its collection method. If effective rights cannot be proven, if a verifier can administer a source, or if telemetry/evidence can be altered by its producer, mark the gate **NO-GO**. PostgreSQL/Windows administrators remain explicit trust roots; do not claim independence from an administrator who controls both the facts and their audit source.

## Superseded failure model

The former failure table and status vocabulary have been removed because they conflict with the current three-dimension model. Use only the authorization, migration-outcome, and execution/cleanup transitions in Section 5 and the authoritative failure matrix in Section 8. The design moved to separate dimensions so cleanup failure cannot overwrite a known migration result; no legacy status mapping is operational.

## 8. Failure handling and cleanup — authoritative

General rule: fail closed before Prisma; after start, never infer rollback from an error message. Every failure records **Migration outcome**, **Execution/cleanup status**, and authorization lifecycle independently using the exact definitions in Section 5.

| Failure / case | Fail-closed behavior | Migration outcome | Execution/cleanup status | Cleanup and evidence | Retry / recovery |
| --- | --- | --- | --- | --- | --- |
| Artifact verification failure | No child or credential handoff. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED after issued handles are revoked. | Preserve verifier report/digest; do not bypass artifact mismatch. | New artifact, run ID, target, approval. |
| Executable replacement/path/ACL/reparse mismatch | Abort; never fall back to PATH or a different binary. | NOT_STARTED if no child; otherwise UNKNOWN unless outcome is proven. | PENDING → FAILED → CLEANUP_PENDING; REVOKED only after verified cleanup. | Preserve host evidence; isolate host; revoke credential. | New host/artifact review and run; UNKNOWN requires new target. |
| Target mismatch or stale identity evidence | No credential handoff or child. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED. | Preserve provisioning evidence; revoke credential/marker handle. | Fresh target and authorization. |
| Effective CONNECT too broad or inherited privilege unexplained | No credential handoff or child. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED. | Preserve all-database report; provisioning correction requires re-audit. | New privilege evidence and run. |
| Negative credential test succeeds against non-target disposable DB | Confinement fails; do not start migration. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED after credential rotation. | Preserve disposable-only test; isolate/recreate target. Never probe source/production. | New target, role audit, credential and run. |
| Marker mismatch or stale copied marker | No authorization; do not overwrite to pass. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED. | Preserve mismatch; invalidate marker by separately reviewed provisioning. | New target and run. |
| Duplicate nonce / concurrent invocation | Reject duplicate atomically. If two children may have started, stop retries and resolve outcome. | NOT_STARTED if no child; otherwise UNKNOWN unless proven. | PENDING → FAILED or RUNNING → FAILED → CLEANUP_PENDING; REVOKED after cleanup. | Preserve state/process events; revoke every possibly exposed credential. | Never same run. UNKNOWN requires new target/run. |
| Prisma spawn failure before migration starts | Require evidence no child/session began. | NOT_STARTED | PENDING → FAILED → CLEANUP_PENDING → REVOKED. | Preserve OS error and no-child evidence; revoke credential. | New authorization/run; consumed authorization is not retried. |
| Prisma starts but connection/start is unproven | Do not infer NOT_STARTED from absent client output. | NOT_STARTED only if positively proven; otherwise UNKNOWN. | RUNNING → FAILED → CLEANUP_PENDING → REVOKED after cleanup. | Correlate target evidence; revoke credential. | UNKNOWN requires a new target/run. |
| Migration rollback confirmed | Do not infer from nonzero exit alone. | ROLLED_BACK | RUNNING → FAILED → CLEANUP_PENDING → REVOKED. | Preserve rollback and history evidence; close session/revoke credential. | New target/run after review. |
| Migration commit confirmed | Preserve factual outcome. | COMMITTED | RUNNING → SUCCEEDED → CLEANUP_PENDING → REVOKED if postcondition/evidence pass. | Preserve postcondition, migration history, reconciliation and revocation evidence. | No retry; future work needs separate authorization. |
| Commit confirmed, postcondition fails | Do not claim rollback or repair manually. Quarantine for read-only diagnosis. | COMMITTED | RUNNING → FAILED → CLEANUP_PENDING → REVOKED after cleanup. | Record failed validation separately from commit; revoke credential. | No same-target retry; reviewed new target/run only. |
| Commit confirmed, credential revocation fails | Treat credential as active-risk; isolate and block reuse. | COMMITTED | SUCCEEDED or FAILED per validation → CLEANUP_PENDING; REVOKED only after verified revocation. | Preserve revocation failure; independent custodian verifies credential/session closure. Never rewrite COMMITTED. | No run while pending; new target if revocation cannot be established. |
| Rollback confirmed, cleanup fails | Keep rollback result; do not claim cleanup. | ROLLED_BACK | FAILED → CLEANUP_PENDING; REVOKED only after cleanup verification. | Credential remains active-risk; isolate target and preserve evidence. | No reuse until REVOKED; then new authorization/run. |
| Connection loss, crash, signal, timeout, commit ambiguous | Stop retry paths; observe child close and inspect target read-only. | UNKNOWN unless COMMITTED/ROLLED_BACK is positively established. UNKNOWN is terminal. | RUNNING → FAILED → CLEANUP_PENDING → REVOKED when cleanup is verified. | Preserve process/server evidence; revoke credential; retire target. | New target, backup restore, run ID, nonce, credential, approval. |
| Evidence collection/storage fails after migration | Do not publish incomplete package or overall success. | Preserve known COMMITTED/ROLLED_BACK; UNKNOWN only if outcome is uncertain. | RUNNING → FAILED → CLEANUP_PENDING; REVOKED after cleanup and evidence incident control. | Quarantine logs; preserve protected digests; alert custodian. | No migration retry; new run only after evidence recovery review. |
| Redaction failure / secret leak | Stop publication; quarantine raw output; revoke exposed credential. | Preserve known outcome; UNKNOWN only if DB outcome is uncertain. | FAILED → CLEANUP_PENDING → REVOKED after rotation and cleanup. | Preserve restricted incident record; notify policy owner. | New run only after incident closure. |
| Process dies during revocation | Do not assume revocation completed. | Preserve known NOT_STARTED/COMMITTED/ROLLED_BACK; UNKNOWN only if uncertain. | CLEANUP_PENDING until independent verification; then REVOKED. | Credential is active-risk; custodian resumes revocation and checks sessions. | No retry/reuse while pending; retire target if unresolved. |

`UNKNOWN` is terminal and cannot become COMMITTED, ROLLED_BACK, or active through later guesswork. Later facts may be appended without changing UNKNOWN. Cleanup failure remains CLEANUP_PENDING even if migration outcome is known. Cleanup does not delete evidence. Run recovery always requires a new target and explicit authorization.

## 9. Implementation phases — not authorized to execute

Every phase below is a proposed sequence. Passing a phase does not authorize the next phase. Phase 9 requires a new explicit runtime decision.

### Phase 0 — Operator decisions and trust governance

- **Prerequisite:** design review of this document and target security policy.
- **Deliverables:** named policy owner, release source/signer/key custody, provenance/dependency policy, host model, role/credential model, state/evidence/log policy, threat scope, reviewer separation.
- **Acceptance:** every OPEN DECISION in Sections 2–8 has an owner, approved value/policy, evidence source, expiry, and reviewer; no trusted value sourced only from this repository.
- **Allowed tests:** document consistency and decision-record checks only.
- **Forbidden tests:** code execution, database/OS provisioning, connection, Prisma, SQL, restore, credential test.
- **Rollback:** none; withdraw/replace unapproved policy record.
- **Approver:** Project Owner for project-level design choices, with the AI-assisted Technical Design Reviewer clearly identified as non-independent. Project Owner approval records the accepted reduction in design-review assurance under Option B; it does not approve operational/security facts. The security policy owner remains `TBD` and must approve decisions within that role's authority. Independent operational evidence verification remains required where specified and is not waived.

### Phase 1 — Static architecture and contract tests

- **Prerequisite:** Phase 0 policy decisions approved.
- **Deliverables:** reviewed interfaces, state/event schemas, privilege matrix, threat/abuse cases, static tests for deny-by-default, no secret logging, tombstone preservation, and argument/environment allowlists.
- **Acceptance:** tests prove fail-closed behavior and forbidden transitions at unit level; no runtime path is enabled; independent code review passes.
- **Allowed tests:** static analysis, documentation checks, unit tests with fake filesystem/process/credential providers.
- **Forbidden tests:** real executables, credentials, PostgreSQL, Prisma, PowerShell launcher for migration.
- **Rollback:** revert only the design implementation branch through normal reviewed change control; never modify database.
- **Approver:** code owner plus independent security reviewer.

### Phase 2 — External trust bootstrap prototype

- **Prerequisite:** approved external signer, provenance, host, and broker/state authority design; prototype cannot receive production secrets.
- **Deliverables:** isolated prototype of policy verification and evidence flow, with no Prisma/DB execution entry point.
- **Acceptance:** invalid signer, tampered artifact, stale policy, unknown dependency, altered parent path, and missing reviewer all reject; root of trust is demonstrably external.
- **Allowed tests:** offline artifact fixtures, mocked trust service, disposable local files under test temp.
- **Forbidden tests:** real database connections, live secret issuance, migration execution, enabling tombstone.
- **Rollback:** revoke prototype signing identity/artifacts and remove prototype from release channel; no DB cleanup applicable.
- **Approver:** policy owner, release security, independent reviewer.

### Phase 3 — Disposable host and PostgreSQL provisioning design

- **Prerequisite:** Phase 1 static design/contracts plus Phase 0 endpoint and administrator trust decisions.
- **Deliverables:** infrastructure-as-code/provisioning plan, isolation/network record format, backup/restore workflow, exact destination non-reuse rule, host/service identity evidence.
- **Acceptance:** independently reviewable provisioning/network design specifies new-target-only restore and denies source/production routes by design. No restore or connection is performed in this phase.
- **Allowed tests:** static policy tests and mocked provisioning plans.
- **Forbidden tests:** creating/deleting DBs, backup/restore, opening PostgreSQL, production/source access.
- **Rollback:** discard unapproved infrastructure plan; no live target is created in this phase.
- **Approver:** infrastructure owner and independent DB/security reviewer.

### Phase 4 — Credential and privilege confinement

- **Prerequisite:** Phase 2 external trust prototype, Phase 3 target model, and the approved role matrix.
- **Deliverables:** post-restore inventory/report design, effective CONNECT/membership analysis, credential broker and rotation/revocation design, marker-owner boundary, and negative-test specification.
- **Acceptance:** design proves how the verifier will account for every database, PUBLIC/inherited grants, ownership, LOGIN/NOLOGIN and role assumption; static/mock contracts fail closed on unexpected access. No runtime result is required here.
- **Allowed tests:** documentation, static analysis, and mocks of ACL/role inventories and credential outcomes; no real credential or database.
- **Forbidden tests:** every database connection and negative database access test until Phase 9 has separate explicit runtime approval; source/production probes are always forbidden.
- **Rollback:** discard/revise design artifacts; no credential or database cleanup is applicable in this phase.
- **Approver:** credential custodian, DB security reviewer, policy owner.

### Phase 5 — Anti-replay and authorization

- **Prerequisite:** approved external state service, atomic claim contract, incident/recovery policy.
- **Deliverables:** state machine implementation design, transition table, event integrity, expiry/revocation and recovery semantics.
- **Acceptance:** unit/concurrency tests reject duplicate nonce, simultaneous claims, expired authorization, state rollback, retry after UNKNOWN, and illegal transitions; external store anti-rollback is evidenced.
- **Allowed tests:** state-service test environment and fake target/process.
- **Forbidden tests:** Prisma/DB execution or using copied marker as authorization.
- **Rollback:** revoke test trust keys/nonces and invalidate test state; no production state reuse.
- **Approver:** policy owner and independent security reviewer.

### Phase 6 — Prisma execution boundary

- **Prerequisite:** Phases 2, 4, and 5; artifact chain, host controls, role model and state service accepted. A separate authorization is still required before any real database operation.
- **Deliverables:** argument/environment allowlist, child lifecycle/signal handling, credential injection, target correlation, and explicit direct-CLI threat claim.
- **Acceptance:** mocked child tests validate exact command/environment, no fallback datasource, no secret arguments/logging, and UNKNOWN behavior. OS enforcement demonstrates the selected direct invocation claim.
- **Allowed tests:** mocked process and synthetic credentials with no valid PostgreSQL endpoint. Host-only implementation tests may additionally exercise enumerated OS enforcement and executable/helper/module loading controls on an approved non-production test host using synthetic artifacts only, and only after separate written host-test approval identifies the host, operator, assigned host administrator, checks/tools, time window, evidence handling, and stop conditions. A separately assigned verifier must be independent of host-control and evidence producers.
- **Forbidden tests:** `prisma migrate`, `psql`, real database credentials, database endpoint or connection, PostgreSQL network access, SQL, migration, bootstrap, source/production host testing, production host-control changes, tombstone removal, or any activity outside the host-test approval. Host-test approval does not authorize Phase 9 or database runtime.
- **Rollback:** return to fail-closed tombstone and revoke prototype credentials/artifacts.
- **Approver:** Project Owner for project test scope plus the assigned host administrator/authority for host access; both identities and authority must be recorded. An independent verifier must assess resulting host-control evidence. No Phase 9 approval is implied.

### Phase 7 — Evidence, logging, and cleanup

- **Prerequisite:** approved evidence store, custodian, access/retention policy, redaction specification.
- **Deliverables:** raw/redacted separation, evidence package schema, immutable/tamper-evident collection, redaction corpus, cleanup/revocation verifier.
- **Acceptance:** adversarial tests cover encoded/multiline/error cases; log access, retention, secret detection, and revocation are independently reviewed. No claim of perfect redaction.
- **Allowed tests:** synthetic logs, secrets, and mocked lifecycle events.
- **Forbidden tests:** live credential/DB logs or real migration.
- **Rollback:** quarantine evidence store, revoke test keys, preserve incident records under approved retention.
- **Approver:** evidence custodian, privacy/security reviewer, policy owner.

### Phase 8 — Design review and governance risk acceptance

- **Prerequisite:** phases 0–7 design/static/mock artifacts complete; tombstone still active. No runtime test result is a prerequisite.
- **Deliverables:** AI-assisted technical design review report covering threat model, supply chain, host, privileges, target binding, replay, secrets, logs, rollback and residual risk; the Project Owner's explicit Option B acceptance of the absence of an independent external design reviewer; and a list of all OPEN decisions. The report must identify ChatGPT as AI-assisted and must not claim independent review.
- **Acceptance:** the Project Owner records acceptance of the reduced design-review assurance for M1; no unresolved design blocker/high finding lacks a resolution or explicit NO-GO; every remaining OPEN decision has an owner and NO-GO effect; no claim that runtime controls or operational facts have been independently verified. Option B does not waive independent verification of host, database, credential, privilege, target, or runtime evidence and does not grant Phase 9 authorization.
- **Allowed tests:** read-only code/config/document review and offline static tests.
- **Forbidden tests:** runtime database operations absent separate authorization.
- **Rollback:** if Project Owner does not accept the stated assurance limitation, retain M1 as NOT READY, keep the tombstone, and seek a qualified independent reviewer; otherwise record the decision and retain all operational NO-GO conditions.
- **Approver:** Project Owner for the project-level risk acceptance. ChatGPT is the AI-assisted Technical Design Reviewer, not an independent security reviewer or operational approver. Operational evidence gates retain their separately assigned independent verifier requirements.

### Phase 9 — Explicit runtime authorization

- **Prerequisite:** Phase 8 design review accepted; a separate written authorization is obtained before any provisioning, restore, connection, credential negative test, Prisma status/deploy, migration, integration SQL, or postcondition operation. Authorization must name target identity, operation sequence, backup/rollback and stop conditions.
- **Deliverables:** authorization record plus per-run evidence package. Negative credential tests may target disposable non-target databases only and only if named in authorization; source/production access attempts remain forbidden.
- **Acceptance:** authorization is verified externally before first runtime operation; each operation is within exact approved scope; no phase completion authorizes another operation automatically.
- **Allowed tests:** only the runtime actions explicitly named by the separate approval. This design grants none.
- **Forbidden tests:** anything outside that authorization; production migration/cutover remains separate.
- **Rollback:** follow authorized stop/recovery plan; UNKNOWN retires target and requires new run.
- **Approver:** authorized user/operator plus independent security reviewer.

### Phase dependency graph and acceptance matrix

The graph is acyclic and separates design from runtime. Phase 2 and Phase 3 may proceed in parallel after Phase 1; Phase 4 waits for both. All paths converge on static review at Phase 8. Only a separate, explicit authorization begins Phase 9.

`Phase 0 → Phase 1 → (Phase 2 ∥ Phase 3) → Phase 4 → Phase 5 → Phase 6 → Phase 7 → Phase 8 → [separate explicit approval] → Phase 9`

| Phase | Prerequisite | Deliverable | Allowed test | Forbidden test | Acceptance | Approver | NO-GO |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 — Decisions/trust | None; runtime remains disabled. | Approved policy owner, trust, endpoint, role, credential, state, evidence decisions; project-level risk acceptance records the unavailable independent external design reviewer under Option B. | Documents/decision records only. | Code execution; OS/DB provisioning; any connection. | Project Owner records project decisions and assurance limitation; role-specific owners approve matters within their authority; no independent-review claim is made. Operational facts still require independent verification at their applicable gates. | Project Owner for project-level decisions; role-specific decision owners for their scope. AI-assisted technical review is advisory. | Any relevant decision is missing, ownership/authority is unclear, or trust is repository-local. |
| 1 — Static design/contracts | Phase 0. | Interfaces, privilege matrix, state/event schema, static contract design. | Static analysis, mocks, fake processes/files. | Real executables, credentials, DB, Prisma, SQL, migration. | Deny-by-default contracts and no secret paths independently reviewed. | Code owner + independent security reviewer. | Any test needs an unapproved runtime dependency or tombstone change. |
| 2 — Trust prototype | Phase 1 and external trust policy. | Offline artifact/provenance verification prototype, no DB/Prisma entry. | Offline fixtures and mocked trust service. | Real secret issuance, connection, migration, enabling tombstone. | Tampering, unknown signer/dependency and stale policy reject. | Policy owner + release security + reviewer. | Prototype trusts its own repository/hash or has an execution path. |
| 3 — Target provisioning design | Phase 1 and endpoint/admin decisions. | Isolation, backup/restore, inventory, identity and non-reuse design. | Static/mocked provisioning plans. | Create/restore/drop database; open connection; source/production access. | Exact evidence and new-target-only behavior are reviewable on paper. | Infrastructure owner + DB/security reviewer. | Target/source isolation or restore effects are unclear. |
| 4 — Credential/privilege design | Phases 2 and 3; role matrix. | Effective-grant verifier design, role/credential/marker lifecycle, negative test specification. | Static tests and mocked catalogs/credential outcomes only. | Any database connection or credential test before Phase 9 authorization. | PUBLIC, all DBs, memberships, ownership and restore effects are covered. | Credential custodian + DB security reviewer + policy owner. | A privilege path is omitted or a test requires unauthorized runtime. |
| 5 — State/replay design | Phase 4; external state decision. | State transition contract, atomic event semantics, expiry/recovery policy. | State service test environment with fake target/process. | Prisma/DB; copied marker as authorization. | Duplicate/concurrent/replay/terminal tests pass; atomicity evidence specified. | Policy owner + independent security reviewer. | State/event consistency, anti-rollback, or UNKNOWN terminality is unresolved. |
| 6 — Prisma boundary design | Phases 2, 4, 5; host policy; separate host-test approval before any host-only implementation test. | CLI/environment/credential/process contract, loader and target evidence design. | Mock child; separately approved host-only OS/application-control tests on an approved non-production test host with synthetic artifacts and no DB/credential/network/Prisma/SQL. | Prisma migration, psql, real credential, any database endpoint or connection, SQL, migration, source/production host, tombstone removal. | Exact command/env and OS claim are testable; direct CLI claim bounded; host test has named scope/authority and independently verifiable evidence. Host-test approval never authorizes Phase 9. | Project Owner for test scope + assigned host administrator/authority; independent evidence verifier. | Host, authority, scope, evidence independence, execution binding, loader integrity, or timeout evidence is unresolved. |
| 7 — Evidence/log/cleanup design | Phases 4–6; approved custodian/store. | Raw/redacted policy, evidence schema, sanitization and cleanup design. | Synthetic logs/secrets and mocked lifecycle. | Live credentials, DB logs, actual migration. | Adversarial tests and independent evidence ownership requirements defined. | Evidence custodian + privacy/security reviewer. | Store/custodian or secret handling is not independent and controlled. |
| 8 — Design review and governance risk acceptance | Phases 0–7 complete; tombstone active. | AI-assisted technical review report; Project Owner's recorded Option B acceptance of reduced design-review assurance; resolved/open issue list. | Read-only document/code design review, static/mock tests. | Runtime DB operations or requiring runtime outcomes to pass. | Project Owner accepts the bounded assurance limitation; no independent-review claim; no unresolved design blocker/high without resolution or explicit NO-GO; operational evidence still requires independent verification. | Project Owner for project-level risk acceptance; AI-assisted reviewer is advisory, not independent. | Owner decision absent, blocker/high unresolved, or a required operational fact would rely only on AI review. |
| 9 — Explicit runtime authorization | Phase 8 accepted plus separate prior written authorization. | Bounded per-run authorization and evidence package. | Only operations listed in that approval, including permitted disposable-only negative tests. | Anything outside scope; all source/production access; automatic production cutover. | Operator independently verifies authorization before each approved stage; stop conditions enforced. | Authorized operator + independent reviewer. | Missing/ambiguous approval, target, backup, credential, evidence, or rollback boundary. |

There is no transition from Phase 8 to runtime by implication. If Phase 9 approval is absent or expires, no database provisioning, credential test, or Prisma execution is permitted. Each additional runtime operation must be included in the authorization or separately approved.

## 10. Operator decisions required before implementation

No defaults are inferred. The following must be selected and recorded:

1. Policy owner and external approval authority.
2. Trust anchor, release/artifact source, signer identity, key custody, rotation, emergency revocation, and certificate policy.
3. Build provenance system, dependency source/mirror, package integrity policy, and update/review owner.
4. Managed OS/host boundary, runner identity, process/application control, absolute paths, parent ACL/ownership policy, and race-resistant execution mechanism.
5. Local versus remote PostgreSQL; exact host/address policy, allowed port, TLS CA/pinning/hostname policy, and server identity evidence.
6. Exact per-run database naming/non-reuse policy and disposable instance isolation.
7. Restore type and handling of global roles/password verifiers/grants; backup source/provenance and restore reviewer.
8. Operator, provisioning service, marker owner, runner, migration owner, and evidence/log custodian identities; final privilege matrix and effective CONNECT policy.
9. Credential broker, delivery path, expiry, revocation, inherited credential cleanup, and negative test scope.
10. State store, nonce source, atomicity, anti-rollback, expiry, concurrent rejection, and crash recovery.
11. Prisma CLI/engine version, exact action/argument/environment allowlist, child credential injection, and direct invocation threat claim.
12. Same-connection attestation choice or approved reliance on isolated-instance-only credential acceptance plus exact database CONNECT confinement.
13. Raw/redacted log locations, custodian, access control, retention, redaction test corpus, evidence integrity and reviewer.
14. Backup/rollback, timeout, maintenance window, cleanup and target-retirement policy.
15. Explicit trust acceptance for Windows and PostgreSQL administrators, compromised host/runtime/signing service, and any residual risk beyond the selected threat model.

## 11. Residual risks and NO-GO conditions

No software wrapper can defeat a fully privileged Windows administrator, PostgreSQL superuser, compromised trusted signing key, compromised build service, or malicious host/runtime. Database-side checks and logs are not immutable against a PostgreSQL administrator. Host-local hashes/ACLs are not proof against a Windows administrator. TLS proves server identity relative to the selected trust roots, not that the roots are uncompromised. Per-run credentials reduce reuse but can still be stolen by a sufficiently privileged process/user.

Remain **NO-GO** if any of the following applies:

- Any OPEN DECISION affecting target identity, trust root, role boundary, credential handling, host enforcement, evidence owner/reviewer, or recovery is unresolved.
- The credential can access a non-target database/instance, inherited roles remain unexplained, or source/production isolation is not externally evidenced.
- A psql identity query, URL, marker, prefix, database OID, or repository-local hash is treated as proof of Prisma target or trusted artifact.
- Direct Prisma invocation is claimed to be prevented without demonstrated OS and credential controls.
- Verified artifacts can be replaced before/during execution, or dependency/runtime provenance is incomplete.
- Nonce claim is not atomic, snapshot/restore can roll back authorization, or UNKNOWN can be retried.
- Raw output is uncontrolled, redaction fails, or credentials/nonces may enter evidence.
- Backup/restore, migration rollback, target retirement, or credential revocation cannot be independently verified.
- Required administrator trust assumptions are not accepted by the designated policy owner.

Even if all design and implementation phases pass, Phase 9 still requires explicit runtime authorization. Passing a disposable migration test would not establish production readiness or authorize cutover.
