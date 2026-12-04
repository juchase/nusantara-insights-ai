# MF-02 Design Decision Register

## 1. Purpose and Scope

This register consolidates design and security-policy decisions O-01 through O-11 for MF-02. It is a decision record and review artifact. It is not an implementation, runtime procedure, database authorization, production migration approval, or cutover approval.

**MF-02 runtime remains `DISABLED — NOT AUTHORIZED`.** No disposable runtime, bootstrap, credential test, database operation, migration, or production action is authorized by this document.

Recommendations in this register are proposals unless an applicable decision record says otherwise. A Project Owner's explicit retained decision, including an explicit project instruction recorded in the project decision history, may approve project-level choices and risk acceptance; it does not prove operational facts or grant runtime authority. Operational approvals require the assigned authority and evidence specified for that gate. Unknown identities and values remain `TBD`.

This register does not repeat the previously resolved authorization/execution/outcome state-machine review. The authoritative three-dimensional model remains in Section 5 and the failure matrix in Section 8 of the Trusted Bootstrap Implementation Design.

## 2. Relationship with MF-02 Security Documents

This register is subordinate to and must remain consistent with:

- [`mf02-target-security-policy.md`](mf02-target-security-policy.md): target policy, threats, proposed trust boundary, evidence requirements, and runtime gate.
- [`mf02-trusted-bootstrap-implementation-design.md`](mf02-trusted-bootstrap-implementation-design.md): component architecture, privilege model, state/outcome model, evidence controls, phases, and NO-GO conditions.
- [`mf02-runtime-validation-plan.md`](mf02-runtime-validation-plan.md): runtime is disabled; former runtime procedures are withdrawn and are not authorization.
- [`mf02-migration-preparation.md`](mf02-migration-preparation.md): migration and Prisma Migrate notes; production workflow is separate and does not authorize MF-02 runtime or cutover.

If documents conflict, do not weaken a security control to resolve the conflict. Record the conflict here as `BLOCKED`, preserve `DISABLED — NOT AUTHORIZED`, and obtain a reviewed correction to the authoritative source before relying on either statement.

### Source-document alignment and remaining boundaries

- **Host-only approval boundary — resolved in the source documents:** Target Security Policy §7 and Trusted Bootstrap Implementation Design Phase 6 and its acceptance matrix now define host-only implementation tests as a separate, written approval category. It excludes credentials, database endpoints/connections, PostgreSQL network access, Prisma, SQL, migration, bootstrap, and source/production hosts. It does not grant Phase 9 or database runtime authorization. No host-only test is authorized by this documentation change.
- **Independent external design reviewer unavailable — governance limitation accepted:** The source documents' M1 design-review approval path now records the Project Owner's bounded Option B risk acceptance and identifies ChatGPT only as an AI-assisted Technical Design Reviewer. This does not claim independent review and does not waive independent verification of host, database, credential, privilege, target, or runtime evidence. Operational verifier identities remain TBD.
- **Target isolation:** Target Security Policy §8 makes any server hosting source/production a NO-GO. O-03 below adopts that boundary and removes a general shared-instance option.

## 3. M1/M2 Milestone Definition

### M1 — Design Freeze

M1 covers approved design decisions and policies, trust boundaries and assumptions, evidence requirements, verification criteria, design review under the accepted governance policy, and objective M1 exit criteria. Under the recorded Option B decision, M1 design review may be AI-assisted without an independent external design reviewer, with that reduced assurance disclosed. M1 does not authorize runtime or database access.

M1 is not READY merely because this register is complete. Required decisions must be approved by their actual owners and approvers; unresolved blocker/high design issues must have a testable resolution; evidence roles and independence must be defined; and design review plus the applicable governance risk acceptance must be recorded. Option B does not waive independent verification of operational evidence.

### M2 — Planning and Implementation Readiness

**M2 Planning** may start only after M1 is READY and under a bounded planning scope. It covers preparation of implementation tasks, interfaces, test plans, dependency assignments, and scope proposals. Planning approval is distinct from implementation approval and does not authorize code changes unless explicitly included in a separate implementation scope.

**M2 Implementation** may begin only after M1 is READY and a separate implementation scope is approved. It may cover bootstrap code and static/unit/mock tests within that scope. Neither M2 Planning nor M2 Implementation authorizes host-only testing, database connections, restore, live credential tests, Prisma execution, SQL, migration, integration SQL, or postconditions.

M2 is not disposable runtime authorization, production readiness, or cutover approval.

### Separate gates

| Gate | What it permits | Required approval |
| --- | --- | --- |
| M1 READY | Design is sufficiently settled for the defined next milestone. | Design review under the recorded governance choice, the Project Owner's Option B risk acceptance, and actual owner/approver decisions. No independent-review claim is made; operational verification remains separate. |
| M2 Planning | After M1 READY, prepare bounded implementation plans and scope proposals only. | Separate explicit planning scope; no implementation/runtime permission is inferred. |
| M2 implementation readiness | Bounded bootstrap implementation and permitted static/unit/mock work after M1 READY. | Separate implementation scope approval; runtime remains disabled. |
| Disposable runtime authorization | Only the exact disposable operations named in a written approval, obtained before the first runtime operation. | Separate, target- and operation-specific written authorization plus independent review. |
| Production authorization | A separately scoped production deployment/cutover, if ever proposed. | Separate written production approval and cutover review. |

Approval of one gate does not authorize another. Phase 9 of the Trusted Bootstrap Implementation Design still requires explicit prior runtime authorization. Production approval is independent of disposable approval.

## 4. Status Vocabulary

Each decision records both a **Control Status** and a **Decision State**.

### Control Status

- **OPEN:** required choice, identity, value, or evidence is not available or approved.
- **DESIGNED:** a proposed approach or acceptance criterion is documented, but the control has not been proven in the intended environment.
- **VERIFIED:** implementation or test evidence exists, is inspectable, applies to the exact target/run/version, and has been independently reviewed.
- **BLOCKED:** a dependency or missing external decision prevents further resolution or verification.
- **NO-GO:** the associated operation is prohibited under current conditions. NO-GO is an operational consequence, not a completed decision.

### Decision State

- **PROPOSED:** a recommendation is recorded for review; it is not approved.
- **APPROVED:** the identified authorized approver has approved a specific option and scope in a retained decision record.
- **REJECTED:** the authorized approver rejected the proposed option; record the reason and next disposition.
- **DEFERRED:** the authorized decision owner explicitly deferred the decision, with a reason, owner, review date/trigger, and NO-GO effect.

Codex recommendations in this register are `PROPOSED`. No item is `APPROVED`, `REJECTED`, or `DEFERRED` absent a decision record from the authority applicable to that scope; the Project Owner's explicit project-level decision may be recorded here, but it is not operational approval. `DESIGNED` does not imply `APPROVED`; documentation is not implementation evidence. Mock tests are not PostgreSQL integration evidence. A psql result does not establish Prisma target binding. Static analysis does not establish runtime isolation. A decision cannot become `VERIFIED` merely because acceptance criteria have been written.

### Status snapshot

As of this register's creation, no MF-02 runtime control is claimed `VERIFIED` by this document. State-machine documentation remains resolved per the prior review, but the state-store implementation and anti-replay behavior remain unverified. Runtime stays `DISABLED — NOT AUTHORIZED`.

## 5. Decision Register O-01–O-11

The proposed owner, approver, producer, verifier, and custodian below are **roles**, not assigned people or organizations. Their actual identities are `TBD`. Any required independence must be confirmed by effective privileges and control paths, not by different names alone.

### O-01 — Policy Ownership and Trust Governance

- **Control Status:** `OPEN` (governance design is partially documented).
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§2, 5–6; Trusted Bootstrap Implementation Design §§2, 9–10.
- **Problem and risk:** The policy owner, release/artifact source, signer identity, key custody, provenance service, dependency source, update process, and independent reviewer are unselected. Repository-controlled hashes or signer claims cannot establish trust in the repository's own artifacts.
- **Options:** (A) organization-managed release and signing service with controlled keys and attestations; (B) a third-party release/signing service under an explicitly approved trust policy; (C) repository-local manifest/hash only — rejected as an adequate trust root.
- **Recommendation:** Select an externally governed release channel and signer; retain provenance for source, build recipe, toolchain, dependencies, and shipped bundle; require key rotation/revocation and independent artifact review. This remains a proposal and does not select a vendor or key technology.
- **Rationale:** Separates the artifact under review from the authority that vouches for it and allows revocation when a signer/build system is compromised.
- **Missing information:** Policy owner, authority, release source, signer identity, key custodian/storage, dual-control policy, rotation/emergency revocation, provenance service, dependency mirror/source, update reviewer, and reviewer identity: `TBD`.
- **Proposed owner / approver:** Owner — security policy owner (`TBD`); approver — policy owner plus independent security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — approved build/release service (`TBD`); verifier — independent release/security reviewer (`TBD`); custodian — evidence-store custodian (`TBD`).
- **Required evidence:** Externally sourced trust policy; signer/key records; signed build provenance; source/tree and migration checksum; complete dependency inventory and integrity; key rotation/revocation records; independent review record.
- **Acceptance:** Expected trust identity and policy come from outside the repository; exact shipped bytes and dependency set match approved provenance; reviewer did not author, build, sign, or provision the artifact and cannot alter source facts/evidence.
- **Expiry / invalidation:** Any signer/key, build, source, dependency, provenance, or policy change; key revocation; or evidence-store integrity incident invalidates affected evidence.
- **NO-GO consequence:** No artifact or bootstrap execution; no runtime authorization request may rely on repository-local trust alone.
- **Separate runtime approval required:** Yes, before any runtime artifact is used. This decision itself does not grant that approval.

### O-02 — Host and Executable Chain

- **Control Status:** `DESIGNED` at architecture/requirement level; host-specific mechanism and coverage `OPEN`; actual host enforcement proof `BLOCKED` pending host facts, assigned authority, and separately approved testing.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§3, 5–6; Trusted Bootstrap Implementation Design §§2, 6, 9–10; Runtime Validation Plan “Launcher and helper bundle”.
- **Problem and risk:** Absolute paths, signature/hash checks, and ACL snapshots alone do not bind verified bytes to the executable and modules actually loaded. A mutable path or parent directory creates a verification-to-execution race. DLL/library loading, `PATH`, working directory, helper integrity, and parent process are part of the chain.
- **Options:** (A) externally managed Windows application-control policy, such as WDAC/App Control for Business if the selected host supports the required enforcement scope, combined with a protected versioned bundle; (B) another centrally managed OS application-control mechanism only if it can demonstrate equivalent enforcement for every in-scope executable/script/module; (C) protected bundle/ACL without OS load-time enforcement; (D) hash check followed by path-based launch. C and D alone do not establish the required boundary. AppLocker or endpoint tooling may be evaluated as alternatives, but must not be assumed equivalent without host-specific coverage tests.
- **Proposed architecture:** A host administrator, outside the repository and runner control, installs and protects the application-control policy. The policy binds approved PowerShell, Node, Prisma CLI/engine, helper scripts, runtime-loaded packages, native libraries, and permitted child processes to an externally approved artifact/provenance record. Deploy them as a versioned bundle in a non-writable tree with protected parent directories. Use a dedicated non-administrator runner that cannot edit policy, bundle, parent paths, or evidence and has no reusable database credential. Construct a minimal `PATH`, trusted working directory, and explicit environment; disallow arbitrary shell/argument expansion. Restrict DLL/module search to approved protected or OS locations and collect module-load evidence where the host can support it. These are proposed requirements, not a claim that WDAC or another product automatically covers every interpreter or module path.
- **Recommendation:** Prefer externally managed WDAC/App Control for Business or an equivalent centrally managed OS policy plus a protected, versioned bundle. Select the specific Windows feature, policy mode, signer/hash/path rules, script/interpreter coverage, and module controls only after the actual host/version and management capability are known. If the host cannot enforce or evidence coverage for any required component, mark the host NO-GO; do not silently fall back to ACL/hash-only protection. Direct CLI/programmatic invocation must either be prevented by demonstrated OS and credential controls or explicitly remain outside the security claim.
- **Rationale:** Repository code cannot authenticate its own enforcement policy. OS policy applied outside the repository can constrain process/module admission; a protected bundle reduces replacement opportunities. Neither removes the need to prove loaded-module coverage and the check-to-execution boundary, and neither resists a fully privileged Windows administrator.
- **Missing information:** Host/VM and Windows edition/version; available management plane and policy features; policy owner and deployment identity; runner identity and privilege boundary; exact allowed executable/script/module inventory; PowerShell/Node/Prisma versions; bundle path and parent ACL/reparse state; DLL/module telemetry; policy update/revocation process; and applicable test authorization: `TBD`.
- **Proposed owner / approver:** Owner — host security/administrator (`TBD`); approver — independent host-security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — host-policy administrator and release system (`TBD`); verifier — reviewer without policy/bundle administration rights (`TBD`); custodian — external evidence custodian (`TBD`).
- **Required evidence:** External policy provenance and enforced policy export; OS/build capability inventory; signer and exact artifact manifest; protected bundle and every parent's ACL/owner/reparse evidence; minimal environment and module search policy; observed loaded-module origins; runner privilege inventory; and host-specific adversarial tests that attempt executable, helper, parent-directory, PATH, DLL, and module substitution between verification and launch.
- **Acceptance:** The selected OS policy actually applies to all in-scope executable, script, helper, engine, child, and loaded-module paths; the runner cannot alter policy or bundle; only approved paths/modules load; replacement attempts are blocked or detected before execution; and the executed process/artifact is correlated to the reviewed bundle. A hash, signature, file ID, ACL snapshot, or later path check alone does not pass. No TOCTOU closure is claimed until the actual host test and independent review pass.
- **Expiry / invalidation:** Host image/boot, Windows policy, executable, helper, bundle, parent path, ACL/reparse status, loader configuration, dependency, signer, runner identity, or management policy changes.
- **Proposed owner / approver:** Owner — host security/administrator (`TBD`); approver — independent host-security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — host/release administrator (`TBD`); verifier — reviewer without host administration of the facts reviewed (`TBD`); custodian — external evidence custodian (`TBD`).
- **Required evidence:** External artifact provenance; canonical absolute paths; file and parent ACL/ownership/reparse inventory; approved executable and dependency versions; loaded-module provenance; OS enforcement policy; replacement/race test report correlated to the host/run.
- **Acceptance:** The artifact actually executed is bound to reviewed bytes; untrusted identities cannot replace executable, helper, parent, or loaded modules between verification and use; direct-invocation claim matches demonstrated controls.
- **Expiry / invalidation:** Host image/boot, executable, helper, parent path, ACL, loader policy, dependency, OS policy, or runner identity changes.
- **NO-GO consequence:** No bootstrap implementation may claim a security boundary; no runtime execution on a host with an unresolved replacement race.
- **Separate host-test approval required:** Yes before executing a host-only test against real host controls or executables. Project Owner approves the project test scope; assigned host administrator/authority approves host access; an independent verifier must assess resulting host-control evidence. This approval is distinct from Phase 9 database runtime authorization and must not include or imply credentials, database connections, Prisma, or SQL. Static design work does not require host-test or database runtime approval.

### O-03 — Target and Isolation

- **Control Status:** `DESIGNED` as policy principles; target values `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§2, 4, 6–8; Trusted Bootstrap Implementation Design §3; Runtime Validation Plan “Target identity evidence”.
- **Problem and risk:** No endpoint, host/address, port, TLS trust, database name, or instance is approved. Prefixes, OID, URL, credential text, and a separate psql session do not prove the Prisma target. Target reuse or shared source/production routes could cause data damage.
- **Options:** (A) a fresh, dedicated disposable PostgreSQL instance with no source/production database, route, credential, or shared administrative boundary; (B) multiple disposable databases on that same dedicated disposable instance, only if each run has an exact new database, unique credential, database-specific CONNECT denial to every other database, and independently verified non-reuse. An instance that hosts or can reach a source/production database is not an option. Local and remote deployments are both possible only if they meet the same isolation requirements; loopback alone is insufficient.
- **Recommendation:** Use a fresh, dedicated disposable instance isolated from source/production and a newly created, non-reused target database per run. Do not restore over a prior target. Multiple disposable databases may share the dedicated disposable instance only under option B's constraints; this increases disposable-to-disposable blast radius and requires all-database effective-grant and network checks. It never permits source/production co-residency. Remote requires full TLS hostname/chain verification; local requires external service/process/data-directory evidence. Exact values remain unapproved.
- **Rationale:** Reduces accidental targeting and limits what a copied or misdirected credential can reach. It does not defend against a fully privileged PostgreSQL/Windows administrator.
- **Missing information:** Local/remote choice, canonical host/address family, allowed port, TLS roots/hostname policy, instance identity, database naming/non-reuse scheme, network route policy, and administrators: `TBD`.
- **Proposed owner / approver:** Owner — infrastructure owner (`TBD`); approver — infrastructure owner and independent DB/security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — disposable infrastructure provisioner (`TBD`); verifier — independent infrastructure/DB reviewer (`TBD`); custodian — external evidence custodian (`TBD`).
- **Required evidence:** External inventory/provisioning record; exact instance/database and endpoint; TLS or local service identity; network isolation; new-destination/non-reuse record; target-side evidence correlated to the Prisma run.
- **Acceptance:** The selected instance contains no source/production database and has no route to source/production; exact target is new and unique to the run; any co-resident databases are disposable-only and inaccessible to the migration identity; no default endpoint/config fallback exists; Prisma target is established by O-07, not psql alone.
- **Expiry / invalidation:** Restore, target replacement, endpoint/route/certificate/service/database change, or role/credential change.
- **NO-GO consequence:** No provisioning, restore, connection, or Prisma command against an ambiguous or shared target.
- **Separate runtime approval required:** Yes, before any provisioning, restore, connection, or negative credential test.

### O-04 — Backup, Restore, and Role Effects

- **Control Status:** `DESIGNED` as required workflow; artifact-specific evidence `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§4, 6–8; Trusted Bootstrap Implementation Design §3; Migration Preparation “Preflight selection,” “Official Prisma Migrate procedure,” “Verification status — runtime disabled,” and “Risks and remaining work”; Runtime Validation Plan “Status” and withdrawn-procedure notice.
- **Problem and risk:** Backup source/provenance, restore mode, restore operator, destination, role/global effects, and verification are not selected. Restore may copy role memberships, password verifiers, ownership, grants, or credentials that defeat intended isolation.
- **Options:** (A) database-only logical restore followed by full inventory; (B) restore into a newly provisioned isolated cluster with separately controlled globals; (C) physical restore only with documented global-role effects and additional isolation/review. Never overwrite an existing target.
- **Recommendation:** Verify backup provenance/integrity, restore only to a newly created disposable destination, validate restored schema/data/constraints, inventory all databases/roles/grants, and rotate or revoke inherited credentials before issuing a fresh per-run login.
- **Rationale:** Makes destination and restore side effects reviewable and avoids accidental overwrite of source, production, or an earlier test.
- **Missing information:** Backup provenance/source, format, retention, restore operator/tool, destination policy, global-role handling, post-restore checks, copied credential disposition, and independent reviewer: `TBD`.
- **Proposed owner / approver:** Owner — backup/restore operator and infrastructure owner (`TBD`); approver — independent DB/data reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — backup/restore system/operator (`TBD`); verifier — reviewer outside restore/provisioning administration (`TBD`); custodian — external evidence custodian (`TBD`).
- **Required evidence:** Backup manifest/digest and origin; restore job/log; proof destination was new; post-restore table/constraint/data checks; complete role/database/grant inventory; credential rotation/revocation report.
- **Acceptance:** Restore is demonstrably from approved backup into a new disposable target; no unexplained global roles, grants, or credentials remain; evidence is correlated to the run and reviewed independently.
- **Expiry / invalidation:** Any subsequent restore, target mutation/replacement, role/grant/credential change, or backup artifact change.
- **NO-GO consequence:** No runtime authorization if backup integrity, destination, or restore effects cannot be established.
- **Separate runtime approval required:** Yes, before backup/restore or database verification operations.

### O-05 — Role and Credential Confinement

- **Control Status:** `DESIGNED` as a privilege model; final identities/grants and effective-access proof `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§4, 6–8; Trusted Bootstrap Implementation Design §§3–4; Runtime Validation Plan “Current controls and limits”.
- **Problem and risk:** Different role names do not guarantee privilege separation. `PUBLIC`, inherited memberships, role assumption/`SET ROLE`, owner rights, delegated administration, superuser attributes, and credentials copied during restore may allow access beyond the target.
- **Options:** (A) separate provisioning, marker, runner, migration, verifier, and custodian principals; (B) same runner/migration principal with a narrower accidental-misconfiguration threat claim; (C) shared broad administrator — unacceptable for the proposed boundary.
- **Recommendation:** Prefer split duties: non-DB runner; brokered one-run migration-owner credential; marker provisioner isolated from runner/migration owner; independent read-only verifier; evidence custodian separate from all producers. If platform cannot provide these principals, require explicitly reviewed compensating controls and narrow claims; otherwise NO-GO.
- **Rationale:** Separates authority to provision, execute, verify, and preserve evidence; effective privileges still need auditing across all databases and alternate control paths.
- **Missing information:** Principal identities; LOGIN/NOLOGIN; direct and inherited grants; `PUBLIC`; CONNECT on every database; memberships, assumption/delegation; ownership/DDL; superuser/CREATEDB/CREATEROLE; credential broker/delivery and expiry: `TBD`.
- **Proposed owner / approver:** Owner — DB security owner/credential custodian (`TBD`); approver — policy owner and independent DB security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — DB provisioner and credential custodian (`TBD`); verifier — reviewer with read-only access and no direct/indirect administration of source facts (`TBD`); custodian — evidence-store custodian (`TBD`).
- **Required evidence:** All-database effective `CONNECT` report; `PUBLIC` grants; direct and inherited role membership, `SET ROLE`/assumption, delegation, ownership, and administrative/control-plane paths; LOGIN/NOLOGIN and SUPERUSER/CREATEDB/CREATEROLE attributes; object ownership/DDL rights; service principals, alternate credentials, break-glass access, and ability to modify source telemetry/audit; restore effects; credential issuance/rotation/revocation record; and approved disposable-only negative-test report. The verifier must be read-only to these source facts and unable to administer them directly or indirectly.
- **Acceptance:** Migration identity can reach only the exact disposable target and required objects; cannot create roles/databases, become cluster admin, or modify marker/evidence; verifier cannot change source facts or evidence.
- **Expiry / invalidation:** Any restore, role/ACL/ownership/membership/credential change, database inventory change, or verifier privilege change.
- **NO-GO consequence:** No credential handoff or Prisma execution if any access path is broad or unexplained.
- **Separate runtime approval required:** Yes for actual privilege inventory, credential issuance, and negative connection tests.

### O-06 — Marker and Anti-Replay

- **Control Status:** `DESIGNED` semantically; implementation and anti-rollback mechanism `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §5; Trusted Bootstrap Implementation Design §5; Runtime Validation Plan “Target identity evidence”.
- **Problem and risk:** A database marker can be copied by restore and is not authorization. The external state authority, storage, nonce source, atomic claim, expiry/revocation, snapshot/restore anti-rollback, and marker owner are not selected.
- **Options:** (A) external monotonic state/event service with atomic compare-and-swap and run-bound nonce; (B) another independently administered single-writer authority with equivalent atomicity and anti-rollback; (C) repository-local file, database marker, or copied snapshot as sole authority — insufficient.
- **Recommendation:** Use an external monotonic authority; claim a unique nonce atomically before launch; keep state/events in one transactional source of truth; treat any copied marker as stale; provision a new marker after restore only if it is still needed and cannot be written by runner/migration owner.
- **Rationale:** Prevents duplicate/concurrent invocation and local/snapshot rollback from reactivating authorization. Marker remains supplemental, not a credential or approval.
- **Missing information:** State-service technology/operator, nonce source, uniqueness/entropy policy, atomicity and anti-rollback mechanism, retention, expiry, revocation, crash recovery, marker necessity/schema/owner/grants: `TBD`.
- **Proposed owner / approver:** Owner — policy owner/state-authority owner (`TBD`); approver — independent security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — state authority/provisioner (`TBD`); verifier — independent reviewer of state source and controls (`TBD`); custodian — external immutable evidence custodian (`TBD`).
- **Required evidence:** State/event schema; atomicity/anti-rollback design; duplicate, concurrency, expiry, revoke, crash, snapshot/restore and terminal-state tests; run-target binding; role proof for marker owner.
- **Acceptance:** One run can be claimed once, state cannot roll back undetected, terminal authorization cannot reactivate, and uncertainty fails closed; marker alone never authorizes.
- **Expiry / invalidation:** One-run nonce/credential; expiry or revocation is terminal; target/restore/state-generation mismatch invalidates the run evidence.
- **NO-GO consequence:** No authorization consumption or launch if external authority is unavailable, stale, replayed, or inconsistent.
- **Separate runtime approval required:** Not for design or isolated mocks; yes before provisioning a real marker, credential, or runtime claim.

### O-07 — Prisma Target Binding

- **Control Status:** `DESIGNED` at target-confinement architecture level; exact attestation/confinement method and acceptance evidence `OPEN`; actual Prisma target binding `BLOCKED` until the method and independently verifiable correlation are established.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§2, 5–8; Trusted Bootstrap Implementation Design §§3, 6; Runtime Validation Plan “Target identity evidence”; Migration Preparation “Official Prisma Migrate procedure” and “Risks and remaining work”.
- **Problem and risk:** A separate psql connection, URL, role name, credential, or uncorrelated server log cannot prove where Prisma's migration connection landed. The current plan states no approved target-binding mechanism has been demonstrated.
- **Options:** (A) **Same-connection attestation:** evidence emitted by the actual Prisma Migrate engine connection/session. A separate Prisma Client query, `psql` connection, or preflight process is not same-connection evidence; Prisma Migrate and a Prisma Client instance may use different processes/connections. A hook/extension or custom migration engine is acceptable only if its support, exact connection identity, and effect on the reviewed migration artifact are independently demonstrated. (B) **Dedicated-instance isolation:** make the dedicated disposable instance the only server that can accept the one-run migration credential, with no source/production route and an exact database CONNECT boundary. This constrains possible targets but does not itself attest which backend accepted a particular session. (C) **Per-run credential confinement:** issue a fresh credential after restore, install it only on the target, deny its use elsewhere, limit the migration identity to the exact database, and revoke it after the run. Credential text alone is not target proof. (D) **Combined approach:** use same-session evidence where technically supported, plus dedicated-instance and per-run credential confinement. A URL, `psql` output, or connection string alone is never sufficient.
- **Recommendation:** Prefer option D. Treat dedicated-instance isolation and one-run credential confinement as the minimum target-constraining design. Add actual Prisma Migrate session evidence if a supported mechanism can be proven without assuming a separate Prisma Client query is the migration connection. Where same-session attestation is unavailable, the accepted claim must be explicitly limited: the only server able to authenticate that unique credential is the dedicated disposable instance, and the only database that login can connect to is the exact new target. If those confinement facts cannot be independently established, fail closed. Server logs are corroborating evidence, not a trust root against a PostgreSQL/host administrator.
- **Rationale:** Same-session evidence can identify the actual migration backend, but depends on trusted runtime and a supported Prisma Migrate mechanism. Dedicated isolation and credential confinement reduce the set of possible targets even without an attestation query, but depend on complete routing, credential, and effective-grant evidence. Combining them reduces reliance on any one source. `application_name`, URL values, or a separate client session can be supplied or observed independently and are not sufficient correlation by themselves.
- **Missing information:** Whether the selected Prisma Migrate version exposes a supported same-session attestation point; whether use would alter the migration artifact; dedicated instance and route evidence; credential broker and proof of non-reuse; exact database ACL/effective CONNECT; session telemetry and its trust/correlation limitations; and actual operator/verifier identities: `TBD`.
- **Proposed owner / approver:** Owner — application/database owner (`TBD`); approver — policy owner and independent DB/security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — bootstrap and target telemetry (`TBD`); verifier — independent read-only DB/runtime reviewer (`TBD`); custodian — external evidence custodian (`TBD`).
- **Required evidence:** A run record binding unique run ID and approved artifact/checksum to the authorized child process identity, exact one-run database principal, dedicated instance identity, exact database, and time-bounded target-side backend/session record. Record the source and trust boundary of each link: OS process telemetry; credential issuance record; server-side session/database/role logs or supported same-session result; external provisioning/network inventory; independent grant and credential review. Do not treat client-set `application_name` as sole proof. If same-session attestation is used, prove it comes from the Prisma Migrate session, not Prisma Client. `psql` evidence is supplemental only.
- **Acceptance:** Either (1) a supported, reviewed same-session method binds the actual Prisma Migrate backend to the exact database and instance, with host/artifact trust and independent evidence review; or (2) an explicitly approved confinement claim proves that only the dedicated disposable instance can accept the unique per-run credential, the migration role can CONNECT only to the exact new target database, the instance cannot reach/host source or production, and target-side evidence correlates the session to the run. If neither path is complete, or if correlation is ambiguous, reject before credential handoff/Prisma launch; after a possible start, record outcome as uncertain under the authoritative model and do not retry the run.
- **Expiry / invalidation:** Any target, route, credential, role, Prisma engine, executable, migration, or telemetry change.
- **NO-GO consequence:** No Prisma status/deploy/migration or integration SQL if the Prisma target cannot be bound.
- **Separate runtime approval required:** Yes before any Prisma connection or command.

### O-08 — Logging and Evidence Custody

- **Control Status:** `DESIGNED` as requirements; actual store, owners and retention `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§5–8 and evidence matrix; Trusted Bootstrap Implementation Design §7; Runtime Validation Plan “Current controls and limits”.
- **Problem and risk:** Raw output can contain credentials or connection details. Runner or producer must not be able to rewrite/delete finalized evidence or approve its own evidence. No store, custodian, retention, access model, or maximum evidence age is selected.
- **Options:** (A) externally administered append-only/tamper-evident evidence store with separate raw and redacted outputs; (B) managed evidence service with equivalent retention lock and independent audit; (C) runner-owned files or database logs alone — insufficient.
- **Recommendation:** Use an external store with separate producer, verifier, custodian, and approver roles; restrict raw output to named incident custodians; publish only reviewed redacted evidence; test adversarial redaction without claiming perfection.
- **Rationale:** Reduces credential exposure and evidence laundering. Integrity, origin, factual correctness, and independence must be verified separately.
- **Missing information:** Store/service, jurisdiction/location, owner, custodian, access groups, retention/legal hold, redaction corpus, expiry/max age, audit-log owner: `TBD`.
- **Proposed owner / approver:** Owner — evidence/log policy owner (`TBD`); approver — policy owner and privacy/security reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — bootstrap/logging service (`TBD`); verifier — independent security/privacy reviewer (`TBD`); custodian — external evidence-store operator (`TBD`).
- **Required evidence:** Store access/immutability configuration, role separation, redaction version and adversarial report, sample redacted output, raw-output access log, retention and invalidation policy.
- **Acceptance:** Producer cannot modify finalized evidence; verifier cannot administer source facts or evidence store; no secret appears in disclosed output; raw data has limited audited access.
- **Expiry / invalidation:** Logger/redaction change, role/access/store change, target/run change, or evidence integrity incident. Exact retention and evidence age must be approved.
- **NO-GO consequence:** No `SUCCEEDED` status or evidence publication when logs are uncontrolled, redaction fails, or evidence is incomplete.
- **Separate runtime approval required:** Yes before collecting real runtime output or logs.

### O-09 — Timeout and Maintenance Window

- **Control Status:** `OPEN`; timeout layers are DESIGNED, numeric policy and runtime proof BLOCKED.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §6; Trusted Bootstrap Implementation Design §6; Migration Preparation “Migration portability and transaction safety”.
- **Problem and risk:** No timeout values or maintenance window are proposed. A psql setting does not prove the timeout is active on the Prisma migration connection; values must account for migration duration and lock behavior.
- **Options:** Select layered process deadline, Prisma/connect timeout, session/idle-in-transaction timeout, statement timeout, and lock timeout from measured representative disposable data; enforce applicable session limits through the actual Prisma connection or a verified server-side policy.
- **Recommendation:** Define a measurement and approval method first; do not guess numeric values. Measure on an authorized disposable clone and correlate settings and timeout events to the actual Prisma session. Use a maintenance window with an explicit stop/UNKNOWN recovery boundary.
- **Rationale:** Separating timeout layers prevents one timeout from being mistaken for another and bounds lock contention and abandoned sessions.
- **Missing information:** Representative clone and duration evidence, workload/lock profile, Prisma/driver versions, numeric limits, maintenance window, timeout owner/approver: `TBD`.
- **Proposed owner / approver:** Owner — DB/application operations (`TBD`); approver — deployment operator and independent DB reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — disposable test operator and DB telemetry (`TBD`); verifier — independent DB/runtime reviewer (`TBD`); custodian — evidence-store custodian (`TBD`).
- **Required evidence:** Measurements, approved timeout policy, exact Prisma/driver configuration, actual session setting or correlated server-side enforcement, lock timeout and cancellation/rollback results.
- **Acceptance:** Each layer is separately applied and evidenced on its intended process/session; timeout/connection loss after possible migration start yields `UNKNOWN` unless commit/rollback is positively proven.
- **Expiry / invalidation:** Data volume, migration, index, engine, host, workload, or timeout policy change.
- **NO-GO consequence:** No runtime migration with unmeasured/ineffective limits or no maintenance/stop plan.
- **Separate runtime approval required:** Yes for measurements or timeout exercises against a disposable database.

### O-10 — Cleanup, Recovery, and Residual Risk Acceptance

- **Control Status:** `DESIGNED` semantically; accountable identities, tools and evidence `OPEN`.
- **Decision State:** `PROPOSED`.
- **Existing references:** Target Security Policy §§3, 6, 8 and residual-risk statement; Trusted Bootstrap Implementation Design §§5, 8, 11; Runtime Validation Plan status.
- **Problem and risk:** The design distinguishes migration outcome from cleanup and treats `UNKNOWN` as terminal, but credential revocation, session closure, target isolation/retirement, recovery authority, and acceptance of trusted-administrator risks lack named owners and operational evidence.
- **Options:** (A) revoke one-run credential, verify sessions closed, preserve evidence, and retire target on ambiguous outcome; (B) isolate target while a named custodian completes independently verified cleanup; (C) retry same target/run after uncertain outcome — prohibited.
- **Recommendation:** Keep outcome immutable and separate from execution/cleanup state. Cleanup remains pending until independently verified. `UNKNOWN` prohibits same-run retry; isolate/retire target and require a new target, run ID, nonce, credential, and approval. A policy owner must explicitly accept the stated Windows/PostgreSQL administrator trust assumptions.
- **Rationale:** Prevents cleanup failure from rewriting a known commit/rollback and prevents ambiguous runs from being replayed.
- **Missing information:** Credential/handle revoker, session verifier, target-retirement authority, incident owner, recovery contacts, evidence custodian, named risk acceptor: `TBD`.
- **Proposed owner / approver:** Owner — credential custodian and target/incident owner (`TBD`); approver — security policy owner (`TBD`) and independent reviewer (`TBD`).
- **Evidence producer / verifier / custodian:** Producer — cleanup operator/system (`TBD`); verifier — independent credential/session reviewer (`TBD`); custodian — external incident/evidence custodian (`TBD`).
- **Required evidence:** Revocation request/result, credential broker state, session closure/isolation report, target retirement, immutable migration outcome, cleanup state, and residual-risk acceptance record.
- **Acceptance:** Cleanup is independently confirmed; `UNKNOWN` cannot be retried; known outcome remains unchanged if cleanup fails; privileged administrator assumptions are explicitly accepted by the designated authority.
- **Expiry / invalidation:** New credential/session, target reuse, role change, incident, or evidence contradiction; terminal `UNKNOWN` is never reactivated.
- **NO-GO consequence:** No target reuse or further action while cleanup is pending; no operation if the residual trust boundary is unaccepted.
- **Separate runtime approval required:** Yes for credential revocation, session inspection, target isolation/retirement, or recovery operation.

### O-11 — M1/M2 Boundary

- **Control Status:** `OPEN` (milestone names are present in project context but are not formally mapped to document phases).
- **Decision State:** `PROPOSED`.
- **Existing references:** Trusted Bootstrap Implementation Design §9 and phase dependency matrix; Target Security Policy §7; Migration Preparation “Official Prisma Migrate procedure” and “Disposable-only Prisma commands”; Runtime Validation Plan “Status”.
- **Problem and risk:** Documents define Phase 0–9 but do not formally define M1/M2. “M2 started” could be mistaken for permission to implement, connect, or migrate.
- **Options:** (A) M1 = design freeze and M2 = implementation readiness/bootstrap implementation; (B) M2 limited to planning until M1 is accepted, then implementation work under separate scope; runtime and production remain distinct gates. A single milestone that combines implementation and runtime is not recommended.
- **Recommendation:** Adopt the separation in §3 above: M1 design freeze; M2 planning distinct from M2 implementation; host-only tests under separate approval; Phase 9 disposable runtime under prior target-specific authorization; and production cutover under its own approval. No earlier gate implies a later one.
- **Rationale:** Prevents milestone completion from being interpreted as a database permission and aligns with the Phase 0–9 dependency model.
- **Missing information:** Formal Project Owner approval of the proposed M1/M2/Phase 0–9 mapping and the retained milestone decision record: `OPEN`.
- **Proposed owner / approver:** Owner — Project Decision Owner (Project Owner/user role, assigned for project-level decisions); approver — Project Owner for the project milestone definition. Security policy owner remains `TBD`; Option B covers only M1 design-review assurance and does not appoint operational owners or verifiers.
- **Evidence producer / verifier / custodian:** Producer — Project Decision Owner (assigned); technical consistency reviewer — ChatGPT (AI-assisted, not independent); independent operational verifier — `TBD`/unavailable; custodian — project decision-record custodian (`TBD`).
- **Required evidence:** Approved milestone definitions and mapping, decision log, M1 exit review, M2 scope approval, and separate runtime/production approval records where applicable.
- **Acceptance:** M1 readiness, M2 implementation readiness, disposable runtime authorization, and production authorization are recorded as distinct states with separate approvers and scopes.
- **Expiry / invalidation:** Scope or phase dependency change, policy revision, or approval expiry.
- **NO-GO consequence:** Do not start implementation under an ambiguous milestone; no runtime or production operation may be inferred from M1/M2 status.
- **Separate runtime approval required:** Yes for runtime; no for defining milestone boundaries.

### F-02 — Host and executable binding: technical control matrix

The design boundary is external to the repository: an externally governed release/provenance source supplies the approved, versioned artifact; an externally managed host policy admits only the approved process and module chain; a dedicated non-administrator runner executes within a protected environment. The repository, launcher, URL, hash printed by the repository, or runner itself is not its own trust root. Windows feature availability, exact policy mode, signer/path/hash rules, and module coverage remain host-specific decisions; no WDAC/App Control capability is assumed to exist.

| Control | Threat | Proposed enforcement | Required evidence | Independent verifier | Failure behavior | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Trust boundary and approved artifact | Compromised repository substitutes the launcher or package. | Obtain a signed/provenanced release bundle and policy from an external approved source; repository content cannot define the expected signer/hash or policy. | Provenance record, signer identity/key custody, release manifest, dependency source and integrity, policy version and expiry. | Reviewer without repository release, signer-key, or policy administration rights. | Reject unknown/stale provenance; no launch. | `DESIGNED`; trust root and actors `OPEN/BLOCKED`. |
| Main executable and interpreter | Node, PowerShell, Prisma CLI/engine is replaced or an unapproved binary is invoked. | Enforced OS application-control policy in enforcement mode, plus protected versioned bundle and absolute executable paths; no path-based/hash-check-only fallback. | Host OS/build and policy mode, allowed binary identity, actual process image telemetry, policy decision evidence, protected path/parent ACL and reparse inventory. | Host verifier without host-policy or bundle administration. | If policy is audit-only, incomplete, or not observable, host is NO-GO. | Architecture `DESIGNED`; actual enforcement `BLOCKED`. |
| Helpers and child executables | Helper, migration engine, or spawned child differs from the reviewed artifact. | Apply the same admission policy and provenance rules to every helper/child; exact executable/argument allowlist; no shell expansion or arbitrary child search. | Child process tree, executable identities, arguments, parent-child relation, package/engine manifest, denials for unapproved child. | Verifier unable to alter process telemetry or release bundle. | Unknown child, lineage gap, or unapproved arguments stop launch; outcome after possible execution is handled as UNKNOWN. | Requirements `DESIGNED`; complete coverage `OPEN`. |
| DLLs and dynamic modules | DLL search order, native package, PowerShell module, or runtime import hijacks execution. | Restrict module search to OS and protected bundle locations; admit modules through enforced policy where supported; disallow arbitrary module paths and runtime downloads. | Loaded-module origin/identity telemetry correlated to process; search path and environment; attempted substitution tests for native and script modules. | Independent host/evidence verifier without control of loader policy or telemetry. | If any in-scope module can load from an uncontrolled location or is not observable, NO-GO. | Requirement `DESIGNED`; host capability/coverage `OPEN/BLOCKED`. |
| PATH and working directory | PATH or current directory resolves attacker-controlled helper/config/module. | Construct minimal explicit PATH and trusted working directory; use absolute paths for every executable and config; protect all parent directories and reject reparse redirection. | Captured sanitized process environment, canonical paths, ACL/owner/reparse evidence for every parent, resolution tests with hostile PATH/CWD fixtures. | Verifier read-only to host configuration and telemetry. | Any unresolved path, writable parent, reparse target, or fallback search stops before launch. | Control `DESIGNED`; actual host proof `BLOCKED`. |
| Parent process and process lineage | Untrusted parent injects arguments/environment, replaces child, or impersonates an approved runner. | Dedicated runner identity, constrained parent/child launch contract and externally controlled process policy; correlate process creation and image identity to the approved run. Do not treat a different process name as proof. | OS process creation telemetry, principal/token/privileges, parent-child identities, launch arguments/environment digest and run ID. | Verifier cannot administer runner or alter process audit source. | Missing lineage, token mismatch, or evidence gap means no authorization handoff; if child may have started, do not retry. | Design requirement `DESIGNED`; effective binding `OPEN`. |
| Verification-to-execution / TOCTOU | File, parent, policy, or module changes after check but before load. | Rely on host-enforced admission at image/module load and protected non-writable tree; bind actual loaded identities to approved manifest. A separate hash/path check is defense-in-depth only. | Adversarial replace/rename/reparse race tests around check, process creation, and module load on the actual host; denial and loaded-image evidence correlated to run. | Independent host-control/evidence verifier. | Any successful substitution or unobservable race leaves host NO-GO; no claim that TOCTOU is closed. | `DESIGNED` criteria; proof `BLOCKED` pending separately approved host test. |
| Runner privilege | Runner modifies policy, bundle, parent paths, evidence, or uses reusable credentials. | Dedicated non-admin identity; no write/control rights over application-control policy, bundle, parent directories, trust state, or finalized evidence; no reusable DB credentials. | Effective token/privileges, ACL and group membership, policy rights, secret-store scope, alternate service-account paths. | Verifier independent of runner and administrators who can grant these rights. | Any unreviewed privilege path or write ability means NO-GO. | Boundary `DESIGNED`; identity/grants `OPEN`. |
| Host administrator and evidence | Host administrator disables policy, changes binaries, or edits telemetry/evidence. | Treat Windows administrator as a trust root; separate administration from runner and evidence verification; export policy/process evidence to an externally controlled append-only store. Do not claim protection against a fully privileged administrator. | Effective admin and delegated rights, policy-change audit, evidence-store ACL/retention/tamper controls, verifier privilege audit. | External verifier/custodian outside host-admin control. | If policy/evidence can be silently altered by producer or custodian, control is BLOCKED and no host/runtime claim is accepted. | Threat boundary documented; role/evidence controls `OPEN`. |
| Fail-closed control | Missing policy, unsupported host, unknown executable, stale evidence, or test failure is treated as a warning. | Deny-by-default; explicit allowlist; enforce mode; no implicit fallback; independent stop decision; preserve failure/UNKNOWN evidence. | Negative tests for absent/disabled policy, unknown binary/module, modified parent, stale provenance, missing telemetry, and verifier failure. | Test reviewer independent of implementation and host administration. | Deny before launch; after possible child/database start, record uncertain outcome and prohibit retry. | Behavior `DESIGNED`; test evidence `NOT VERIFIED`. |

**F-02 status:** the threat boundary and testable requirements are `DESIGNED`. Selecting a host mechanism is `OPEN`; actual policy, coverage, privilege separation, loaded-module evidence, and race resistance are `BLOCKED` on host facts and separately authorized tests. Nothing here claims host enforcement is `VERIFIED`.

### O-07 — Prisma target binding: options and limits

| Approach | What it proves | What it does not prove | Required controls | Residual risk | Recommendation |
| --- | --- | --- | --- | --- | --- |
| Same-Prisma-connection attestation | If a supported, reviewed mechanism observes the actual Prisma Migrate engine session, it can bind that session to the server/database identity returned on that connection. | A Prisma Client query, psql probe, separate child, URL, environment value, or app name does not attest the migration engine connection. Support/version behavior is not yet established. | Demonstrate the attestation hook is on the migration session; preserve the reviewed migration artifact; bind run ID, child/process identity, backend/session, database and instance; redact output. | Engine behavior may change; attestation may itself modify or wrap the migration path; server administrator can falsify database-side facts. | Preferred as added evidence only if technically supported and independently reviewed; never presume it. |
| Dedicated isolated disposable instance | Constrains the reachable/credential-accepting server set when the instance is the only PostgreSQL server reachable and able to authenticate the run credential. | Does not alone prove which backend/session Prisma used, exact database reached, or absence of hidden routing/alternate listeners. | Fresh instance with no source/production database or route; network and service inventory; exact new database; independent instance identity evidence; no fallback endpoint/proxy. | Misconfigured routing, hidden listener, or administrator control can defeat isolation. | Mandatory minimum isolation boundary; no shared source/production instance. |
| Per-run credential confinement | A unique post-restore credential accepted only by the target instance and role restricted to one database narrows possible successful targets. | Credential text, role name, URL, or psql success does not prove actual Prisma target. Restore may copy roles/verifiers; CONNECT may be inherited through PUBLIC/membership; other servers could accept copied credentials. | Generate after restore; inventory effective grants and all DBs; revoke/rotate copied credentials; prove only target accepts credential and only exact DB permits CONNECT; expire/revoke after run. | DBA/superuser or credential authority can change grants or replicate credentials; evidence must be independent. | Required with instance isolation; otherwise fail closed. |
| Combination: instance isolation + per-run credential + same-session attestation where supported | Strongest binding: isolation and privilege confinement restrict target possibilities; same-session evidence identifies the actual migration backend when valid. | Still does not resist fully privileged host/PostgreSQL administrators; independent correlation can fail; environment mutation or pooling may create separate sessions. | Enforce minimal PATH/CWD and immutable process env; block unapproved proxy/redirect/routing; validate TLS and server identity for remote targets; unique credential and DB; correlate run ID, process, sessions, target and time; inspect every connection/session used by migration engine. | Actual support and telemetry remain unverified; multiple connections/pools must all be accounted for. | Recommended design. If same-session attestation is unavailable, use only the explicitly bounded confinement claim below and retain NO-GO unless evidence proves the bound. |
| Independent evidence from the actual migration connection | Correlated OS process evidence plus target-side backend/session evidence can corroborate that the authorized run used the confined identity and target. Strongest when produced by the same Prisma session. | An uncorrelated server log, psql query, client-set label, URL, or telemetry controlled by one administrator is not independent proof. | Unique run ID and per-run principal; trusted process-creation telemetry; target-side session/database/role/timing evidence; independent inventory of routing/grants; verifier cannot alter sources or evidence. | Database or Windows administrator may control telemetry; some engines may not expose same-session identity. | Required evidence path. If same-session proof is unavailable, accept only an explicitly approved claim that no other server/database could accept the unique credential; otherwise fail closed. |

**O-07 threat rules:** Treat DNS changes, proxies, tunnels, pool reuse, endpoint aliases, environment mutation, and alternate routes as target changes unless prevented and evidenced. Use a fresh migration process and per-run environment; no unapproved proxy or fallback URL; verify TLS server name/chain remotely; corroborate the actual backend for every migration-engine connection. Do not assume psql and Prisma share a session. If the target or run-to-session correlation is ambiguous before launch, do not hand off credentials or launch. If execution may have begun, preserve `UNKNOWN` and do not retry. O-07 remains `DESIGNED` as a recommended architecture, while method selection and actual binding are `OPEN/BLOCKED`, not `VERIFIED`.

### Operational role classification

Milestone key: **A** M1 Design Freeze; **B** M2 planning; **C** M2 implementation; **D** host-only test; **E** Phase 9 disposable runtime; **F** production cutover. `Plan` means define role boundaries/evidence only; `Appoint` means name and verify an accepted authority before that gate; `—` means no operational appointment required for that milestone. Project Owner may record project-level assignments and scope decisions, but cannot appoint or confer external host/database privileges. External service owners appoint roles within their own authority.

| Role | Responsibility | Needed by milestone | Required authority | Appointment owner | Current status | NO-GO consequence |
| --- | --- | --- | --- | --- | --- | --- |
| Trust Root Owner | Own external trust policy, approved provenance source, signer trust, rotation and revocation. | A: `Plan`; B: `Plan`; C: `Appoint` before real trust bootstrap; D: only if real trust material is tested (otherwise synthetic); E/F: `Appoint`. | Control the external trust policy/source and lifecycle; cannot rely on repository-provided expected values. | Project Owner records project requirement; external trust-policy/service authority appoints actual owner. | `TBD`; external dependency. | No trusted artifact or runtime bootstrap claim; do not use real trust material. |
| Artifact Signer | Sign/release approved launcher, helper, migration engine and bundle provenance. | A/B: `Plan`; C: `Appoint` before signing/release; D: conditional test signer only; E/F: `Appoint` for authorized artifact. | Access to designated signing path with documented scope, separation and audit; no unchecked repository-controlled key. | Trust Root Owner/release authority (`TBD`). | `TBD`; external dependency. | Reject unsigned/unknown artifact; no launch/deployment. |
| Key Custodian | Protect signer/trust keys; authorize access, backup, rotation and emergency revocation. | A/B: `Plan`; C: `Appoint` before key-backed prototype; D: synthetic key only unless approved otherwise; E/F: `Appoint`. | Key-store custody and audited issuance/revocation; separated from signer use where policy requires. | Trust service/security authority (`TBD`). | `TBD`; external dependency. | No real key use or trusted release; no runtime authorization. |
| Host Administrator | Provision and enforce host policy, runner account, protected bundle, ACL/reparse controls, telemetry and host recovery. | A/B: `Plan`; C: needed only for actual host integration; D: `Appoint`; E: `Appoint`; F: `Appoint` if bootstrap host used. | Host control necessary for assigned scope; must not act as runner or independent verifier of own controls. | Host/enterprise authority, identified by Project Owner only after acceptance (`TBD`). | `TBD`; external dependency. | No host test or runtime launch on that host. |
| Database Administrator | Provision isolated instance/database, role/grants, effective CONNECT and server-side evidence; rotate/revoke credentials. | A/B: `Plan`; C: mocks only unless explicitly approved DB work; D: `—`; E: `Appoint`; F: production DBA authority separately appointed. | PostgreSQL administrative privileges for scoped environment; separate from runner and verifier; all delegated/inherited rights disclosed. | Infrastructure/database service owner (`TBD`). | `TBD`; external dependency. | No database provisioning, credential test, Prisma runtime or cutover. |
| Runtime Operator | Execute only the approved host-only test or Phase 9 sequence; stop on divergence and preserve outcome. | A/B: `Plan`; C: no live operator needed; D: `Appoint` for host test; E: `Appoint`; F: separate production operator. | Scoped identity and least privilege; cannot approve own operation or verify own evidence; no source/production access for disposable work. | Project Owner for project test scope; host/DB authority must accept operational assignment (`TBD`). | `TBD`; external dependency. | No operation; ambiguous execution outcome prohibits retry. |
| Evidence Custodian | Store raw/redacted evidence, enforce access/retention/expiry and protect audit history. | A/B: `Plan`; C: synthetic test store may be used; D: `Appoint` before host evidence; E/F: `Appoint` before operational evidence. | Write/retention custody but separated from producer/verifier; immutable/audited storage as selected. | Evidence-service owner (`TBD`); Project Owner records required policy. | `TBD`; external dependency. | No evidence collection that would be relied on; gate remains unproven. |
| Independent Evidence Verifier | Independently inspect source facts, effective privileges, host/database telemetry, and evidence integrity for assigned gate. | A: define role/criteria; B: include in plan; C/D/E/F: `Appoint` before any evidence gate requiring independent verification. | Read-only to facts/evidence; no producer, host/DB admin, policy/key admin, evidence custodian, or delegated path able to alter reviewed sources. | Project Owner identifies candidate for project plan; relevant external authority appoints/accepts verifier. | `TBD` / no independent external reviewer available. Option B does not fill this role. | No host evidence acceptance, Phase 9 authorization, or production approval. |

Other `TBD` role labels used by O-01–O-11 are classified below so that no role is implicitly treated as appointed merely because a job title appears in a proposed matrix.

| Additional role | Responsibility | Needed by milestone | Required authority | Appointment owner | Current status | NO-GO consequence |
| --- | --- | --- | --- | --- | --- | --- |
| Security/Policy Owner | Own and approve security policy within actual organizational authority; accept policy changes and residual security risks within scope. | A: define remit and approver path; actual appointment before decisions requiring this authority. B/C: approve policy applicable to implementation. D/E/F: approve only under their respective separate gate. | Recognized authority to set the applicable security policy; not inferred from Project Owner or repository role. | Project Owner may record a project assignment only after the proposed person/organization accepts and authority is evidenced; otherwise appointing organization is external. | `TBD`; external dependency for policy decisions. | Affected policy decisions remain OPEN; no approval or operation relying on an unowned policy. |
| Infrastructure/Target Owner | Own dedicated disposable instance, endpoint, network routes, isolation and non-reuse evidence. | A/B: define responsibility and evidence plan; C: design only; D: only if the host test uses externally managed infrastructure; E: `Appoint`; F: separate production infrastructure owner. | Provision/control the scoped infrastructure and provide auditable inventory; cannot be treated as an independent verifier of own changes. | Infrastructure service/organization (`TBD`); Project Owner records the accepted assignment, not the underlying privileges. | `TBD`; external dependency. | No target provisioning, restore, connection or claim of isolation. |
| Credential Custodian / DB Security Owner | Broker one-run credentials, inventory effective grants, rotate/revoke copied credentials, and control credential delivery. | A/B: design policy and separation; C: mocks only until appointed; D: not needed (no DB credentials); E/F: `Appoint` and independently verify grants/credential lifecycle. | Issue/revoke credentials and inspect effective grants for all relevant databases and memberships; separated from runner and verifier. | Database/security authority (`TBD`); Project Owner can approve the required boundary, not grant database privileges. | `TBD`; external dependency. | No live credential, database connection, Prisma execution or cutover. |
| State Authority Owner | Operate external nonce/authorization state, atomic claim, expiry, revocation and anti-rollback controls. | A/B: define and plan; C: appoint before live state-service implementation; D: only if a live approval service is tested; E/F: `Appoint` and verify before use. | Administer the authoritative state service and recovery controls; runner cannot roll back or rewrite it. | State-service/security authority (`TBD`). | `TBD`; external dependency. | No authorization consumption or launch; keep runtime disabled. |
| Application/Database Owner | Own Prisma Migrate version/connection contract, migration artifact and supported target/session evidence design. | A/B: identify decision scope; C: `Appoint` before implementation approval; D: no Prisma use; E/F: approve only their scoped migration path. | Authority over the app/migration artifact and version, but not sole verifier of target/session facts. | Project Owner may record an accountable project owner when accepted; application/database organization appoints technical authority (`TBD`). | `TBD`; external dependency. | No supported target-binding claim or Prisma migration execution. |
| Backup/Restore Operator | Produce/verify backup provenance and restore only to a new approved disposable destination; preserve restore logs. | A/B: specify method and separation; C: no DB operation; D: not required; E/F: `Appoint` separately for disposable or production target. | Operate only the explicitly scoped backup/restore tooling and target; no authority to change approval/evidence independently. | Backup/infrastructure service owner (`TBD`). | `TBD`; external dependency. | No restore or migration; unverified backup/restore means NO-GO. |
| Evidence/Log Policy Owner | Set evidence classification, redaction, retention, expiry, access and audit rules. | A: define plan and role; B/C: define synthetic evidence contract; D/E/F: `Appoint`/approve store policy before real evidence. | Control evidence policy, not necessarily evidence contents; separate from custodian and verifier. | Privacy/security or evidence governance authority (`TBD`); Project Owner records project requirement. | `TBD`; external dependency. | Evidence cannot be accepted or relied upon if retention, access, or redaction authority is absent. |
| Project Decision-Record Custodian | Preserve project-level approvals, rejections, deferrals, expiry and change history. | A: identify a retention method/role; B: maintain scope approval record; C–F: retain separately scoped approvals if issued. | Write/custody access to project decision records; cannot alter external operational evidence or impersonate approver. | Project Owner may assign this project role explicitly; no assignment is recorded yet. | `TBD`; project assignment open. | Project decision state remains PROPOSED/OPEN if its record cannot be authenticated or retrieved. |
| Incident/Recovery/Target-Retirement Authority | Own stop/recovery incident, credential/session revocation confirmation, target isolation/retirement and post-UNKNOWN handling. | A/B: define responsibilities; C/D: only host-test recovery where relevant; E/F: `Appoint` before operational approval. | Authority to stop, revoke, isolate/retire target and preserve evidence, but separated from outcome verifier. | Relevant host/DB/incident-response authority (`TBD`). | `TBD`; external dependency. | No runtime authorization or retry after uncertain execution; keep affected target isolated. |

The Independent External Reviewer is **UNAVAILABLE**, not merely an unassigned operational identity. Accepted Option B covers only M1 design-review assurance; it does not satisfy any Independent Evidence Verifier, host-test verifier, Phase 9 reviewer, or production reviewer requirement.

### Milestone dependency matrix

| Requirement | M1 Design Freeze | M2 Planning | M2 Implementation | Host-only Test | Phase 9 Runtime | Production Cutover |
| --- | --- | --- | --- | --- | --- | --- |
| Governance approval | Record Project Owner choices and accepted Option B limitation; role boundaries and residual risks. | Define bounded implementation scope; no runtime. | Separate implementation scope approval after M1 READY. | Separate host-test approval. | Prior target-/operation-specific written authorization. | Separate written production/cutover approval. |
| Trust root and artifact provenance | Design root, source, signer/custody, lifecycle and evidence plan; identities may remain TBD with no-go. | Specify interfaces and test cases. | Implement/test with fakes or approved non-live test key; no production trust claim. | Synthetic/canary artifacts unless separately approved trust handling. | Actual external root/artifact chain required and independently checked. | Production release chain required. |
| Host enforcement | Define threat boundary, policy requirements, module coverage, evidence and no-go. | Plan host-specific evaluation only. | Implement mocked policy/launch contract; no host test implied. | Actual approved non-production host, named roles, prior approval and independent evidence. | Enforcement and chain evidence must be valid for runtime host. | Production host policy separately approved and verified. |
| Target isolation | Approve dedicated disposable-only instance principle; no source/prod co-residency or route. | Define provisioning and evidence design. | Mock target selection; no database contact. | No DB target or connection. | Fresh isolated instance/database, exact target and independent evidence. | Separate production target governance. |
| Roles and credentials | Define privilege matrix and appointment owner; actual operational identities not generally required for M1. | Specify credential and role interfaces/negative cases. | Fakes only unless separately approved host test; no database credentials. | No DB credential; synthetic host identity only. | Appoint operator, DBA, credential owner, verifier; effective grants and confinement proven. | Appoint production DBA/operator/approver under production policy. |
| Prisma target binding | Select defensible architecture and proof plan; no claim VERIFIED. | Design correlation and fail-closed contract. | Mock Prisma boundary only; no connection or Prisma runtime command. | Prisma/database use prohibited. | Separate Phase 9 approval; target binding independently established for actual migration sessions. | Production target binding and deployment approval separately required. |
| Anti-replay authority | Design state authority, nonce, expiry, atomicity and recovery; evidence plan. | Specify interfaces/state transitions. | Unit/mock validation only. | Not needed for synthetic host test unless authorization system itself is in scope; no live token. | External state authority and anti-rollback evidence required. | Production authorization system separately governed. |
| Evidence storage/custody | Define source, producer, verifier role, custodian, privileges, expiry and invalidation. | Specify schema/redaction/tests. | Synthetic evidence only. | Appoint host-test custodian and verifier before collecting relied-on evidence. | Appoint external custodian and independent verifier; actual evidence protected. | Production evidence custody separately approved. |
| Backup and restore | Define source, verification, destination, recovery plan; no backup/restore operation. | Plan only. | No DB activity. | Prohibited. | Verified pre-run backup and restore to a new disposable destination, explicitly named in approval. | Separate verified production backup/rollback plan. |
| Timeout and concurrency | Define measurement method and gate evidence; do not require runtime measurement in M1. | Design settings and test scenarios. | Mock/process tests only. | No PostgreSQL timeout test. | Values justified by an approved disposable test; lock and session behavior evidenced. | Production values separately approved from representative evidence. |
| Cleanup and recovery | Define outcomes, revocation and NO-GO requirements. | Design cleanup interface/failure handling. | Mock failure/recovery cases. | Host artifact/evidence cleanup only within approval; no DB cleanup. | Credential revocation, session closure, target retirement and independent proof. | Separate production rollback/cutover/recovery approval. |
| Explicit runtime authorization | Not required or granted; runtime stays disabled. | Not granted. | Not granted. | Does not grant Phase 9. | Required before first database/runtime operation. | Does not grant production; separate production approval required. |

### Project Owner decision queue

This queue contains project-policy decisions, not technical values that require host or infrastructure evidence. Recommendations remain proposals until the Project Owner records a choice. Exact OS version, endpoint, grants, identities, signer/key details, and session telemetry must come from the responsible external authority, not be guessed by the Project Owner or Codex.

| Decision ID | Context | Available options | Technical recommendation | Consequence / dependency | Needed for M1? | Needed only for later gate? | Recommended status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| PO-GOV-01 | Security/policy ownership and decision authority. | Accept a qualified policy owner after the person/organization confirms its actual remit; or defer appointment and leave decisions requiring that authority OPEN/NO-GO. | Do not infer authority or invent an identity. Project Owner may record an accepted appointment but cannot confer an organization's security authority. | O-01 policy decisions cannot be approved without an authorized policy owner; independent operational verification remains separate. | Yes, for policy decisions requiring this owner. | Operational appointments for other gates may wait until their milestone. | `OPEN — external candidate/authority required`. |
| PO-F02-01 | F-02 host enforcement policy. | Accept an external OS-enforced, deny-by-default executable/module policy plus protected bundle and no fallback; or reject the proposal and leave host NO-GO pending another equivalent design. | Accept the requirement-level architecture; let the host authority select a supported mechanism only after host capability evidence. | Without a policy choice, enforcement architecture remains open; without host evidence, no host/runtime claim. Host/version is an external dependency. | Yes, requirement-level choice. | Actual mechanism and evidence are later. | `OPEN — PROPOSED`. |
| PO-F02-02 | Direct CLI/programmatic invocation threat claim. | Claim OS/credential controls prevent it only after adversarial proof; or explicitly exclude prevention from the claim and rely on target/credential confinement; or stop if that residual risk is unacceptable. | Do not claim prevention absent demonstrated host controls; approve only a bounded claim with clear residual risk. | Host tests and credential confinement are later independent evidence; Project Owner cannot certify them. | Yes, set design threat scope. | Verification only at host/runtime gates. | `OPEN — PROPOSED`. |
| PO-O07-01 | Prisma target-binding approach. | Combined dedicated instance + per-run credential confinement, with same-session attestation if supported; confinement-only bounded claim if no attestation; or NO-GO if neither is independently defensible. | Adopt the combined architecture; fail closed unless either actual-session evidence or independently proven confinement limits the only possible server/database. | Exact Prisma engine support and telemetry are technical/external dependencies; psql/URL is insufficient. | Yes, architecture choice. | Target/session evidence is Phase 9 only. | `OPEN — PROPOSED`. |
| PO-O03-01 | Disposable target boundary. | Dedicated disposable-only instance with a new database each run; or no disposable runtime until such isolation exists. No shared source/production instance is an option. | Approve the dedicated-instance requirement; exact instance/host/route values are supplied later by infrastructure authority. | Without isolation and non-reuse proof, no restore, connection, or Prisma command. | Yes, policy boundary. | Actual target appointment and verification are later. | `OPEN — PROPOSED`. |
| PO-O11-01 | Formal M1/M2 and approval-gate mapping. | Adopt this register's separation of M1 design, bounded M2 planning/implementation, host-only approval, Phase 9 runtime approval, and separate production approval; or defer and retain NO-GO on ambiguous milestones. | Adopt the separation while preserving each independent approval gate. | A milestone label alone grants no implementation, host, database, or production permission. | Yes. | Each execution still needs its own approval. | `OPEN — PROPOSED`. |

**Already decided; not in queue:** Project Owner accepted governance Option B for M1 design-review assurance on 2026-11-30. It is limited to that governance scope and neither appoints an Independent Evidence Verifier nor authorizes any test or runtime action.

## 6. Evidence and Verification Governance

### Roles

| Role | Responsibility | Independence requirement |
| --- | --- | --- |
| Decision owner | Prepares the decision and owns the policy or operational domain. | Must disclose privilege paths and cannot self-approve a decision requiring independent approval. |
| Approver | Accepts or rejects the exact proposed choice and scope. | Must be authorized for that scope; approval cannot be inferred from silence, design review, or a different gate's approval. |
| Evidence producer | Collects or generates source evidence. | Must identify the source and collection method; cannot be treated as independent verifier by default. |
| Independent verifier | Checks source facts and collection method. | Must be read-only to the facts; must not own/administer them or have direct/indirect privilege, delegation, or telemetry paths that alter them. |
| Evidence custodian | Retains and protects final evidence. | Must be distinct from runner and evidence producer for critical gates; control over deletion, ACL, retention, and audit trail must be reviewed. |
| Runtime operator | Performs only explicitly authorized actions. | Cannot enlarge approval scope; cannot treat their own execution output as independent verification. |

Different principal names do not prove independence. Evaluate direct rights, group/role membership, inherited/delegated rights, administrator/service-account paths, evidence/telemetry control, and recovery access. If effective rights cannot be established, record `BLOCKED` and `NO-GO`.

### Project governance assignment and independent-review limitation

The Project Owner has established the following project-level responsibilities for this register:

| Responsibility | Current assignment | Limit |
| --- | --- | --- |
| Project Decision Owner | **Assigned: Project Owner (user role).** | May accept/reject project design recommendations and assign project decision roles. This does not establish operational authority over an external host, database, credential, or evidence service. |
| Technical Design Reviewer | **Assigned: ChatGPT, AI-assisted technical reviewer.** | May provide technical analysis and consistency review. Must not be represented as an independent human reviewer, security auditor, evidence verifier, or operational approver. |
| Independent External Reviewer | **Unavailable.** | No independent external design review is claimed. The Project Owner accepted reduced assurance for M1 design review under Option B; independent verification of operational facts remains a separate requirement. |

#### F-01 status

- Project decision ownership: **ASSIGNED** — Project Owner (user role).
- Technical design review: **ASSIGNED — AI-assisted** — ChatGPT; not an independent reviewer, auditor, verifier, or operational approver.
- Independent external review: **UNAVAILABLE**.
- M1 design-review assurance limitation: **ACCEPTED BY PROJECT OWNER — Option B**, limited to project governance/design review; it does not authorize runtime or replace operational evidence verification.
- Security trust governance: **PARTIALLY OPEN**.
- Operational security roles: **TBD**.

The following operational roles remain `TBD`: security/policy owner; trust-root owner; artifact signer; key custodian; host administrator; database administrator; runtime operator; evidence custodian; independent evidence verifier; and any authority approving host-only or database runtime tests. Do not infer these identities from repository authorship, commit metadata, or file ownership.

Only the Project Owner may enter or approve project-level decision choices in this register, using an explicit decision record. The Project Owner may assign an operational role only when the responsible person/organization has been explicitly identified and accepted; the assignment does not prove that role's privileges or independence. Operational owners/verifiers must provide evidence of their effective authority and separation before any gate can pass.

Acceptable project approval evidence must identify the decision ID and version, selected option and scope, decision state, approver role and identity, authority basis, rationale, effective date, expiry/review trigger, and authoritative record location/integrity. An explicit chat decision may record the Project Owner's project-level choice, but is not evidence of host/database control, independent verification, or runtime authorization. Rejected decisions require rationale and next disposition. Deferred decisions require the authorized owner, reason, review date/trigger, and continuing NO-GO effect. Until such a record exists, the decision remains `PROPOSED`/`OPEN`.

#### Independent reviewer governance decision

- **Option B — project-owner risk acceptance for design review: ACCEPTED.** On 2026-11-30, the Project Owner (user role) explicitly accepted the reduced assurance for M1 governance/design review without an available independent external reviewer. ChatGPT is recorded only as the AI-assisted Technical Design Reviewer. No independent external review is claimed.
- **Scope and limitations:** This acceptance applies only to the M1 project governance/design-review process. It does not establish trust-root or operational roles; verify host, executable, database, credential, privilege, target, or runtime facts; waive independent verification required for operational evidence; authorize host-only tests, database connections, Phase 9, migration, production deployment, or cutover; or change `DISABLED — NOT AUTHORIZED`.
- **Residual risk:** Technical design review lacks independent external assurance. The Project Owner accepts this bounded governance risk; it remains visible and may be reassessed if a qualified independent reviewer becomes available or governance conditions change.
- **Option A:** Not selected. The Project Owner's accepted Option B supersedes Option A only for the M1 design-review assurance requirement; it does not change independent-verifier requirements for operational evidence or runtime authorization.

**Decision evidence:** The Project Owner's explicit approval in the M1.5.2 task instruction is the project-level decision record for this bounded choice. It is not external approval evidence or evidence of operational control. Reassess on availability of a qualified reviewer or a material change to governance scope.

### Evidence record fields

Every evidence item must record: source; producer; independent verifier; custodian; timestamp; applicable target/run/artifact; expiry; invalidation conditions; integrity method; and redaction classification. Actual identities, evidence-store location, and timestamps are `TBD` until supplied by the responsible parties. A signature establishes attribution/integrity relative to a key, not factual correctness or independence.

Evidence must be invalidated and recollected when its recorded invalidation condition occurs. No evidence item in this register is represented as currently existing unless an external artifact is attached and independently checked.

## 7. Runtime Authorization Boundary

Runtime remains **`DISABLED — NOT AUTHORIZED`**. M1 acceptance, M2 planning, implementation approval, static tests, mock tests, or a successful independent design review do not authorize runtime.

Before the first runtime operation, a separate written approval must explicitly bind:

- target host/instance, endpoint, port, database, and server identity;
- operator, responsible people, OS identities, database roles, and credential boundary;
- each permitted operation and its order, including provisioning, backup/restore, connections, negative credential tests, Prisma commands, integration SQL, and postconditions;
- run window/expiry, backup evidence, stop conditions, rollback/recovery boundary, and authority to halt;
- evidence producer/verifier/custodian, evidence store, and required review.

Only operations named in that approval may occur. Missing, ambiguous, stale, or unverified scope means no operation. Production migration/cutover requires a separate production approval and review; disposable runtime approval cannot authorize it.

### Approval categories

| Category | Permitted scope | Required approval and exclusions |
| --- | --- | --- |
| A. Documentation/static review | Read documents, compare source, and run non-runtime formatting/consistency checks. | Project/document scope approval as applicable. No executable, host-control, database, credential, or network operation. |
| B. Unit/mock implementation tests | Synthetic inputs, mocked filesystem/process/credential interfaces, and tests with no valid credential or database endpoint. | Separate implementation scope approval. No real host-control changes, database credentials, connections, Prisma, or SQL. |
| C. Host-only implementation tests | Only explicitly listed host-policy and executable-chain checks on an approved non-production test host, using synthetic artifacts/canary executables and no database credential or database connection. May inspect/test OS policy, ACL/reparse handling, executable/module loading, and replacement resistance within the approved host-test plan. | Separate written **host-test approval** naming the host, accountable operator, exact checks, tools/artifacts, time window, evidence handling, and stop conditions. Project Owner approves test scope; assigned host administrator/authority approves host access; an independent verifier is assigned for evidence. No database credential or URL, no network connection to PostgreSQL, no Prisma migration/status/deploy, no SQL, and no source/production host or production host-control change. Host-test approval does not authorize Phase 9 or database operations. |
| D. Disposable database runtime | Provision/restore, credential tests, database connections, Prisma, SQL, migration, integration checks, postconditions, cleanup/revocation. | Separate prior Phase 9 written runtime authorization with exact target, identities, operations, backup/stop/recovery scope, and independent review. Host-test approval is insufficient. |
| E. Production migration/cutover | Production preflight/deployment, migration, postcondition, or cutover. | Separate production approval and cutover review. Neither M1/M2 nor disposable runtime approval authorizes this category. |

The category boundary is now aligned in Target Security Policy §7 and Trusted Bootstrap Implementation Design Phase 6 and its acceptance matrix. Category C requires its own prior written host-test approval for an approved non-production host, exact test scope, assigned host authority, and independently verifiable evidence. It excludes database credentials/endpoints/connections, PostgreSQL network access, Prisma, SQL, migration, bootstrap, and source/production hosts; it does not grant Phase 9. This documentation change itself authorizes no host-only test.

## 8. M1 Exit Criteria

M1 may be marked READY (Design Freeze) only when:

- O-01–O-11 have complete records with an accountable role-level owner, approver, and appointment authority/dependency. Actual identities are required for M1 project decision owners/approvers and any role whose authority is needed to approve an M1 decision; operational identities needed only for later milestones may remain `TBD` if their appointment gate, dependency, and NO-GO consequence are explicit. All recommendations remain visibly distinct from approved decisions.
- Every decision requiring approval has a retained decision record from the authority applicable to its scope, or an explicit, approved deferral with owner, rationale, review trigger/date, and continuing NO-GO effect. A Project Owner record is sufficient only for project-level decisions; it cannot substitute for operational authority or independent evidence verification.
- Trust boundary, administrator assumptions, target policy, role/credential model, target binding, anti-replay, host race control, recovery, evidence governance, and timeout-selection method are specific enough to implement and test.
- Each critical gate has a complete **M1 evidence plan**: evidence source; collection method; producer; independent verifier role and independence criteria; custodian; approver; privilege scope needed to collect/verify; objective acceptance criteria; expiry/invalidation; appointment owner and milestone; and NO-GO consequence. Actual identities are assigned only where required for an M1 decision; operational appointments may remain `TBD` until their applicable gate. M1 does **not** require collecting runtime evidence while runtime remains unauthorized.
- No unresolved blocker/high design issue lacks a testable resolution or an explicit NO-GO outcome.
- M1/M2/Phase 0–9 mapping and milestone scope are approved and unambiguous.
- The Project Owner has accepted the bounded M1 design-review assurance limitation under Option B, and the AI-assisted technical review of the register and linked security documents is recorded without claiming independent review or runtime verification.
- Runtime remains disabled pending separate written authorization.

M1 READY is not M2 implementation readiness, disposable runtime authorization, production readiness, or cutover approval.

### M1 evidence plan versus later runtime evidence

M1 requires the evidence plan and governance, not runtime artifacts. Effective role/grant inventories, host-enforcement results, actual Prisma target binding, timeout/session observations, backup/restore results, and cleanup/revocation evidence may be collected only under the applicable separate approval. Their absence keeps the corresponding runtime control `DESIGNED`/`OPEN` and the operation `NO-GO`; it does not authorize collecting them to complete M1.

## 9. M2 Entry Criteria

M2 planning requires M1 READY and a specifically approved planning scope; it does not itself authorize code implementation or runtime. Bootstrap implementation readiness separately requires M1 READY and an implementation-scope approval, plus:

- approved Phase 0 decisions and trust governance;
- approved interfaces, state/event schemas, privilege matrix, target-binding strategy, host/executable controls, evidence model, and failure/recovery behavior;
- test plan distinguishing static, unit/mock, disposable runtime, and production validation;
- independent review of implementation scope and security claims;
- the fail-closed disposable tombstone remains intact unless a separate, explicitly authorized change is approved.

Implementation and static/unit/mock testing do not authorize live credentials, database connections, restore, Prisma, SQL, or migration. Disposable runtime requires prior separate approval under §7. Production deployment and cutover require a separate production decision.

## 10. Remaining External Dependencies

The following are external dependencies, not values to infer from repository configuration:

1. Actual policy, milestone, infrastructure, database-security, host-security, credential, release, privacy, evidence, and incident-response owners and approvers.
2. External trust root, signer, key custody, build/provenance service, dependency source, and revocation process.
3. Host/OS enforcement and a demonstrated race-resistant executable/module chain.
4. Approved disposable target model, endpoint values, network isolation, backup source, restore destination, and evidence of non-reuse.
5. Effective role/grant inventory, credential broker, and proof of target-only confinement.
6. External state authority and anti-rollback mechanism for one-run authorization.
7. Selected Prisma target-binding evidence and correlation method.
8. External evidence store, retention, access policy, redaction evidence, and independent custodian/verifier.
9. Representative runtime measurements to choose timeout values and maintenance window, under a separately authorized disposable test.
10. Cleanup/revocation mechanisms, recovery operators, target-retirement authority, and residual-risk acceptance.

Until these dependencies are resolved to the degree required by the applicable gate, affected decisions remain OPEN/BLOCKED and operations remain NO-GO.

## 11. Decision Change and Invalidation Policy

- Record each decision as a new version; preserve prior proposals, approvals, rejections, and deferrals. Do not overwrite history.
- An approval applies only to the stated choice, scope, target, artifact, and time period. It does not transfer to another target, run, environment, or operation.
- Any change to a decision's assumptions, source documents, target, roles, credential, trust root, executable, dependency, evidence store, policy, or threat model triggers review of dependent decisions and invalidates affected evidence.
- Rejected/deferred decisions remain non-approved. A later change requires an explicit new decision record and approver.
- A `VERIFIED` status must link to inspectable evidence and an independent verification record. Evidence expiry or invalidation returns the affected control to `DESIGNED`, `OPEN`, or `BLOCKED` as appropriate; it must not be silently retained as VERIFIED.
- A runtime approval, if ever granted, is immutable in scope. New operations or changed conditions require separate approval before proceeding. No approval is inferred from milestone completion.

## 12. Revision History

| Revision | Status | Change |
| --- | --- | --- |
| 0.1 | Superseded | Initial consolidated register for O-01–O-11 based on M1.2 audit and M1.3 analysis. No decisions approved; no runtime evidence asserted. |
| 0.2 | Proposed | Targeted design remediation: dedicated disposable instance boundary; host/executable enforcement proposal; Prisma target-binding alternatives and fail-closed correlation; host-only approval category; M1 evidence-plan/runtime-evidence separation; explicit project governance and unavailable external reviewer. No decisions approved and no runtime controls verified. |
| 0.3 | Recorded | M1.5.2: F-04 host-only approval boundaries aligned across target policy and trusted-bootstrap design; Project Owner accepted Option B for M1 design-review assurance only. No independent external review is claimed, no operational role is assigned, no runtime control is verified, and runtime remains disabled. |
| 0.4 | Proposed | M1.5.3: F-02 host/executable enforcement matrix; O-07 Prisma target-binding options and fail-closed evidence; operational role classification; milestone dependency matrix; Project Owner decision queue. No new option is approved and no operational control is verified. |
