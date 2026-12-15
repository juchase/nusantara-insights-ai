"""Opt-in PostgreSQL integration tests for MF02 Keyword Summary write fencing.

Run manually from ai-service with MF02_RUN_POSTGRES_INTEGRATION=1 and an
 explicit DATABASE_URL for the approved MF-02 test database. Importing this
module without opt-in does not create an engine or connect to a database.
"""

import json
import os
import secrets
import tempfile
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit
from unittest.mock import patch

from app.tests.mf02_test_target import EXPECTED


MANIFEST_DIRECTORY = Path(tempfile.gettempdir()) / "nusantara-mf02-worker-fixtures"
REVIEW_TEXT = "pengiriman rusak"
PRODUCT_NAME = "MF02 Integration Product"
def _parse_database_url(raw_url):
    if not raw_url:
        raise RuntimeError("DATABASE_URL is required when MF02_RUN_POSTGRES_INTEGRATION=1")
    parsed = urlsplit(raw_url)
    if parsed.scheme not in ("postgres", "postgresql", "postgresql+psycopg2"):
        raise RuntimeError("DATABASE_URL must use PostgreSQL")
    target = {
        "host": parsed.hostname,
        "port": parsed.port,
        "database": unquote(parsed.path.lstrip("/")),
        "role": unquote(parsed.username or ""),
        "schema": "public",
    }
    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    target["schema"] = unquote(query.get("schema", "public"))
    if any(target[key] != EXPECTED[key] for key in ("host", "port", "database", "role", "schema")):
        raise RuntimeError("DATABASE_URL does not match the approved MF-02 host, port, database, role, and schema")
    # Prisma appends `schema=...`, but Psycopg does not recognize that libpq
    # option. Validate it above, then remove it only from this SQLAlchemy URL.
    normalized_query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True)
                        if key.lower() != "schema"]
    # Select the driver already installed by requirements.txt. This avoids
    # SQLAlchemy resolving postgresql:// to an unavailable psycopg (v3) driver.
    driver_scheme = "postgresql+psycopg2" if parsed.scheme in ("postgres", "postgresql") else parsed.scheme
    return urlunsplit((driver_scheme, parsed.netloc, parsed.path, urlencode(normalized_query), parsed.fragment))


class DatabaseUrlNormalizationTests(unittest.TestCase):
    def test_prisma_schema_parameter_is_validated_then_removed_for_sqlalchemy(self):
        url = (f"postgresql://{EXPECTED['role']}:never-print-this@{EXPECTED['host']}:{EXPECTED['port']}/"
               f"{EXPECTED['database']}?schema=public&connect_timeout=5")

        normalized = _parse_database_url(url)

        self.assertEqual(urlsplit(normalized).scheme, "postgresql+psycopg2")
        self.assertEqual(urlsplit(normalized).query, "connect_timeout=5")
        self.assertNotIn("schema", dict(parse_qsl(urlsplit(normalized).query)))

    def test_url_without_schema_parameter_keeps_query_and_selects_declared_driver(self):
        url = (f"postgresql://{EXPECTED['role']}:secret@{EXPECTED['host']}:{EXPECTED['port']}/"
               f"{EXPECTED['database']}?connect_timeout=5")

        normalized = _parse_database_url(url)

        self.assertEqual(urlsplit(normalized).scheme, "postgresql+psycopg2")
        self.assertEqual(urlsplit(normalized).query, "connect_timeout=5")


def _fixture_manifest(ids):
    MANIFEST_DIRECTORY.mkdir(parents=True, exist_ok=True)
    path = MANIFEST_DIRECTORY / f"keyword-python-{uuid.uuid4()}.jsonl"
    target = {"host": EXPECTED["host"], "port": EXPECTED["port"], "database": EXPECTED["database"],
              "role": EXPECTED["role"], "schema": EXPECTED["schema"],
              "serverVersionNum": EXPECTED["server_version_num"]}
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
        stream.write(json.dumps({"event": "run", "version": 1, "runId": ids["runId"],
                                 "processId": os.getpid(), "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                 "target": target}, separators=(",", ":")) + "\n")
        for entity in ("user", "dataset", "product", "uploadRun", "review", "stage", "attempt", "retryRequest"):
            value = ids.get(entity)
            if value:
                stream.write(json.dumps({"event": "fixture", "entity": entity, "id": value}, separators=(",", ":")) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    return path


@unittest.skipUnless(os.environ.get("MF02_RUN_POSTGRES_INTEGRATION") == "1",
                     "manual PostgreSQL integration test; set MF02_RUN_POSTGRES_INTEGRATION=1 to opt in")
class KeywordStageWriteFencingPostgreSQLTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw_url = _parse_database_url(os.environ.get("DATABASE_URL"))
        from sqlalchemy import create_engine, text

        cls.engine = create_engine(
            raw_url,
            pool_pre_ping=True,
            connect_args={"options": "-c search_path=public"},
        )
        try:
            with cls.engine.connect() as connection:
                identity = dict(connection.execute(text('''
                    SELECT current_database() AS database, current_user AS role,
                           host(inet_server_addr()) AS server_address,
                           inet_server_port() AS port,
                           current_schema() AS schema,
                           current_setting('server_version_num')::integer AS server_version_num
                ''')).mappings().one())

            # host adalah alamat endpoint dari DATABASE_URL,
            # sedangkan server_address adalah alamat server PostgreSQL.
            identity["host"] = urlsplit(raw_url).hostname

            if any(identity[key] != EXPECTED[key] for key in EXPECTED):
                raise RuntimeError("Connected PostgreSQL identity is not the approved MF-02 test target")

            # Cleanup uses a separate, independently verified admin connection.
            raw_admin_url = os.environ.get("MF02_ADMIN_DATABASE_URL")
            admin_parts = urlsplit(raw_admin_url or "")
            admin_query = dict(parse_qsl(admin_parts.query))

            if (
                admin_parts.scheme not in (
                    "postgres", "postgresql", "postgresql+psycopg2"
                )
                or admin_parts.hostname != EXPECTED["host"]
                or admin_parts.port != EXPECTED["port"]
                or admin_parts.path.lstrip("/") != EXPECTED["database"]
                or admin_parts.username != "postgres"
                or admin_query.get("schema", "public") != "public"
            ):
                raise RuntimeError(
                    "MF02 cleanup URL must target the approved disposable database as postgres"
                )

            normalized_query = [
                (key, value)
                for key, value in parse_qsl(
                    admin_parts.query, keep_blank_values=True
                )
                if key.lower() != "schema"
            ]

            admin_url = urlunsplit((
                "postgresql+psycopg2",
                admin_parts.netloc,
                admin_parts.path,
                urlencode(normalized_query),
                admin_parts.fragment,
            ))

            cls.admin_engine = create_engine(
                admin_url,
                pool_pre_ping=True,
                connect_args={"options": "-c search_path=public"},
            )

            with cls.admin_engine.connect() as admin_connection:
                admin_identity = dict(admin_connection.execute(text("""
                    SELECT current_database() AS database,
                           session_user AS session_role,
                           current_user AS role,
                           r.rolsuper AS is_superuser,
                           host(inet_server_addr()) AS server_address,
                           inet_server_port() AS port,
                           current_schema() AS schema,
                           current_setting('server_version_num')::integer AS server_version_num
                    FROM pg_roles r
                    WHERE r.rolname = session_user
                """)).mappings().one())

            admin_identity["host"] = admin_parts.hostname

            if (
                admin_identity["database"] != EXPECTED["database"]
                or admin_identity["host"] != EXPECTED["host"]
                or admin_identity["server_address"] != EXPECTED["server_address"]
                or admin_identity["port"] != EXPECTED["port"]
                or admin_identity["schema"] != EXPECTED["schema"]
                or admin_identity["server_version_num"] != EXPECTED["server_version_num"]
                or admin_identity["session_role"] != "postgres"
                or admin_identity["role"] != "postgres"
                or admin_identity["is_superuser"] is not True
            ):
                raise RuntimeError(
                    "MF02 cleanup connection is not the approved disposable postgres superuser"
                )

            from sqlalchemy.orm import sessionmaker
            from app.services import keyword_service
            from app.utils import db as app_db

            # Application import only constructs an unused lazy engine. Bind the
            # real service to the already identity-verified engine for all tests.
            app_db.engine.dispose()
            cls.SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=cls.engine)
            cls.service = keyword_service
            cls.service.SessionLocal = cls.SessionLocal
        except BaseException:
            if hasattr(cls, "engine"):
                cls.engine.dispose()
            if hasattr(cls, "admin_engine"):
                cls.admin_engine.dispose()
            raise

    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, "engine"):
            cls.engine.dispose()
        if hasattr(cls, "admin_engine"):
            cls.admin_engine.dispose()

    def setUp(self):
        from sqlalchemy import text

        self.ids = {key: str(uuid.uuid4()) for key in (
            "user", "dataset", "product", "uploadRun", "review", "stage", "attempt", "retryRequest", "runId",
        )}
        self.ids["email"] = f"mf02-keyword-{self.ids['user']}@integration.invalid"
        self.ids["token"] = str(uuid.uuid4())
        self.ids["fingerprint"] = self.service.keyword_input_fingerprint(PRODUCT_NAME, [
            {"id": self.ids["review"], "reviewText": REVIEW_TEXT, "sentiment": "negative"},
        ])
        self.manifest_path = _fixture_manifest(self.ids)
        with self.engine.connect() as connection:
            now_result = connection.execute(text("SELECT clock_timestamp() AS now")).mappings().one()
        # Keep fixture timestamps a little ahead of wall clock for stable lease checks.
        now = now_result["now"]
        from datetime import timedelta
        self.lease_expires = now + timedelta(minutes=5)
        self.baseline_keyword_rows = []
        try:
            with self.engine.begin() as connection:
                connection.execute(text('''INSERT INTO "User" (id, name, email, "updatedAt")
                    VALUES (:id, :name, :email, clock_timestamp())'''),
                    {"id": self.ids["user"], "name": "MF02 keyword integration", "email": self.ids["email"]})
                connection.execute(text('''INSERT INTO "Dataset"
                    (id, "ownerUserId", type, source, status, "createdAt", "updatedAt")
                    VALUES (:id, :owner, 'REVIEW', 'mf02-integration', 'READY', clock_timestamp(), clock_timestamp())'''),
                    {"id": self.ids["dataset"], "owner": self.ids["user"]})
                connection.execute(text('''INSERT INTO "DatasetUploadRun"
                    (id, "uploadAttemptId", "datasetId", "ownerUserId", checksum, "datasetType",
                     "expectedBatchCount", "expectedRecordCount", "preRejectedCount", status,
                     "createdAt", "updatedAt", "completedAt")
                    VALUES (:id, :attempt, :dataset, :owner, :checksum, 'REVIEW', 1, 1, 0,
                            'COMPLETED', clock_timestamp(), clock_timestamp(), clock_timestamp())'''),
                    {"id": self.ids["uploadRun"], "attempt": str(uuid.uuid4()), "dataset": self.ids["dataset"],
                     "owner": self.ids["user"], "checksum": secrets.token_hex(32)})
                connection.execute(text('''INSERT INTO "Product"
                    (id, "userId", "datasetId", name, "createdAt")
                    VALUES (:id, :owner, :dataset, :name, clock_timestamp())'''),
                    {"id": self.ids["product"], "owner": self.ids["user"], "dataset": self.ids["dataset"], "name": PRODUCT_NAME})
                connection.execute(text('''INSERT INTO "Review"
                    (id, "productId", "reviewText", rating, sentiment, "reviewDate", "createdAt")
                    VALUES (:id, :product, :review_text, 1, 'negative', clock_timestamp(), clock_timestamp())'''),
                    {"id": self.ids["review"], "product": self.ids["product"], "review_text": REVIEW_TEXT})
                self._insert_processing_claim(connection)
                connection.execute(text('''INSERT INTO "KeywordSummary" (id, "productId", word, count, category)
                    VALUES (:id, :product, 'lama', 7, 'pengiriman')'''),
                    {"id": str(uuid.uuid4()), "product": self.ids["product"]})
            self.baseline_keyword_rows = self._keyword_rows()
        except Exception:
            self._cleanup_fixture()
            raise

    def tearDown(self):
        self._cleanup_fixture()

    def _insert_processing_claim(self, connection, *, cycle=1, attempt_number=1, token=None, lease=None):
        from sqlalchemy import text
        from datetime import timedelta

        token = token or self.ids["token"]
        lease = lease or self.lease_expires
        connection.execute(text('''INSERT INTO "DatasetProcessingStage"
            (id, "taskKey", "stageType", status, "ownerUserId", "triggerDatasetId", "uploadRunId",
             "subjectDatasetId", "subjectProductId", "retryCycle", "inputFingerprint", "processorVersion",
             "attemptCount", "maxAttempts", "workerToken", "leaseExpiresAt", "heartbeatAt", "startedAt",
             "completedAt", "errorCategory", "nextAttemptAt", "createdAt", "updatedAt")
            VALUES (:id, :task_key, 'KEYWORD_SUMMARY', 'PROCESSING', :owner, :dataset, :upload_run,
                    :subject_dataset, :product, :cycle, :fingerprint, 'keyword-summary-integration-v1',
                    :attempt_number, 4, :token, :lease, clock_timestamp(), clock_timestamp(),
                    NULL, NULL, NULL, clock_timestamp(), clock_timestamp())'''), {
                "id": self.ids["stage"], "task_key": f"mf02-keyword-integration:{self.ids['stage']}",
                "owner": self.ids["user"], "dataset": self.ids["dataset"], "upload_run": self.ids["uploadRun"],
                "subject_dataset": self.ids["dataset"], "product": self.ids["product"], "cycle": cycle,
                "fingerprint": self.ids["fingerprint"], "attempt_number": attempt_number, "token": token, "lease": lease,
            })
        kind = "INITIAL" if cycle == 1 and attempt_number == 1 else (
            "MANUAL_RETRY" if cycle > 1 and attempt_number == 1 else "AUTOMATIC_RETRY")
        connection.execute(text('''INSERT INTO "DatasetProcessingStageAttempt"
            (id, "stageId", "retryCycle", "attemptNumber", "attemptKind", status, "workerToken",
             terminal, "startedAt", "finishedAt", "errorCategory")
            VALUES (:id, :stage, :cycle, :attempt_number, :kind, 'RUNNING', :token,
                    FALSE, clock_timestamp(), NULL, NULL)'''), {
                "id": self.ids["attempt"], "stage": self.ids["stage"], "cycle": cycle,
                "attempt_number": attempt_number, "kind": kind, "token": token,
            })

    def _keyword_rows(self):
        from sqlalchemy import text

        with self.engine.connect() as connection:
            return [tuple(row) for row in connection.execute(text('''
                SELECT word, count, category FROM "KeywordSummary"
                WHERE "productId" = :product ORDER BY word
            '''), {"product": self.ids["product"]}).all()]

    def _call_service(self, claim=None):
        claim = claim or {"stage_id": self.ids["stage"], "retry_cycle": 1,
                          "attempt_number": 1, "worker_token": self.ids["token"]}
        return self.service.update_keyword_summary(
            self.ids["product"], expected_fingerprint=self.ids["fingerprint"], stage_claim=claim,
        )

    def _fake_nlp(self, _review_text):
        from types import SimpleNamespace

        return [SimpleNamespace(lemma_="pengiriman"), SimpleNamespace(lemma_="rusak")]

    def _cleanup_fixture(self):
        from sqlalchemy import text

        try:
            with self.admin_engine.begin() as connection:
                for entity, table in (
                    ("retryRequest", '"DatasetProcessingStageRetryRequest"'),
                    ("attempt", '"DatasetProcessingStageAttempt"'),
                    ("stage", '"DatasetProcessingStage"'),
                    ("review", '"Review"'),
                ):
                    value = self.ids.get(entity)
                    if value:
                        connection.execute(text(f"DELETE FROM {table} WHERE id = :id"), {"id": value})
                if self.ids.get("product"):
                    connection.execute(text('DELETE FROM "KeywordSummary" WHERE "productId" = :id'), {"id": self.ids["product"]})
                for entity, table in (
                    ("uploadRun", '"DatasetUploadRun"'), ("product", '"Product"'),
                    ("dataset", '"Dataset"'), ("user", '"User"'),
                ):
                    value = self.ids.get(entity)
                    if value:
                        connection.execute(text(f"DELETE FROM {table} WHERE id = :id"), {"id": value})
            with self.manifest_path.open("a", encoding="utf-8", newline="\n") as stream:
                stream.write(json.dumps({"event": "cleanup_complete", "runId": self.ids["runId"],
                                         "completedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, separators=(",", ":")) + "\n")
                stream.flush()
                os.fsync(stream.fileno())
        except Exception as error:
            raise RuntimeError(f"Fixture cleanup incomplete; preserve manifest for manual cleanup: {self.manifest_path}") from error

    def test_valid_claim_replaces_keyword_summary(self):
        from sqlalchemy import event, text

        statements = []
        claim_before = self._stage_attempt_state()
        def record(_conn, _cursor, statement, _parameters, _context, _executemany):
            if any(token in statement for token in (
                "pg_advisory_xact_lock", 'FROM "DatasetProcessingStage" s',
                'FROM "DatasetProcessingStageAttempt" a', 'DELETE FROM "KeywordSummary"',
                'INSERT INTO "KeywordSummary"',
            )):
                statements.append(statement)

        event.listen(self.engine, "before_cursor_execute", record)
        try:
            with patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                self.assertTrue(self._call_service())
        finally:
            event.remove(self.engine, "before_cursor_execute", record)
        self.assertEqual(self.baseline_keyword_rows, [("lama", 7, "pengiriman")])
        self.assertEqual(self._keyword_rows(), [("rusak", 1, "kemasan")])
        advisory = next(i for i, sql in enumerate(statements) if "pg_advisory_xact_lock" in sql)
        stage_lock = next(i for i, sql in enumerate(statements) if 'FROM "DatasetProcessingStage" s' in sql)
        attempt_lock = next(i for i, sql in enumerate(statements) if 'FROM "DatasetProcessingStageAttempt" a' in sql)
        delete = next(i for i, sql in enumerate(statements) if 'DELETE FROM "KeywordSummary"' in sql)
        insert = next(i for i, sql in enumerate(statements) if 'INSERT INTO "KeywordSummary"' in sql)
        self.assertLess(advisory, stage_lock)
        self.assertLess(stage_lock, attempt_lock)
        self.assertLess(attempt_lock, delete)
        self.assertLess(delete, insert)
        self.assertEqual(self._stage_attempt_state(), claim_before)

    def test_rejects_wrong_token_cycle_attempt_status_and_expired_lease_without_writes(self):
        from sqlalchemy import text
        cases = [
            ("wrong token", {"worker_token": str(uuid.uuid4())}),
            ("wrong cycle", {"retry_cycle": 2}),
            ("wrong attempt number", {"attempt_number": 2}),
        ]
        for label, override in cases:
            with self.subTest(claim=label), patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                claim = {"stage_id": self.ids["stage"], "retry_cycle": 1, "attempt_number": 1,
                         "worker_token": self.ids["token"], **override}
                with self.assertRaises(self.service.KeywordProcessingError) as raised:
                    self._call_service(claim)
                self.assertEqual(raised.exception.code, "stale_claim")
                self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)

        with self.subTest(claim="attempt is not RUNNING"):
            with self.engine.begin() as connection:
                connection.execute(text('''UPDATE "DatasetProcessingStageAttempt"
                    SET status='PERMANENT_FAILED', terminal=TRUE, "finishedAt"=clock_timestamp(), "errorCategory"='test'
                    WHERE id=:id'''), {"id": self.ids["attempt"]})
                connection.execute(text('''UPDATE "DatasetProcessingStage"
                    SET status='FAILED', "workerToken"=NULL, "leaseExpiresAt"=NULL, "heartbeatAt"=NULL,
                        "nextAttemptAt"=NULL, "completedAt"=NULL, "errorCategory"='test',
                        "updatedAt"=clock_timestamp() WHERE id=:id'''), {"id": self.ids["stage"]})
            with patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                with self.assertRaises(self.service.KeywordProcessingError) as raised:
                    self._call_service()
            self.assertEqual(raised.exception.code, "stale_claim")
            self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)

        with self.subTest(claim="expired lease on an otherwise active claim"):
            with self.engine.begin() as connection:
                connection.execute(text('''UPDATE "DatasetProcessingStageAttempt"
                    SET status='RUNNING', terminal=FALSE, "finishedAt"=NULL, "errorCategory"=NULL WHERE id=:id'''),
                    {"id": self.ids["attempt"]})
                connection.execute(text('''UPDATE "DatasetProcessingStage"
                    SET status='PROCESSING', "workerToken"=:token,
                        "leaseExpiresAt"=clock_timestamp() - interval '1 second',
                        "heartbeatAt"=clock_timestamp(), "nextAttemptAt"=NULL, "completedAt"=NULL,
                        "errorCategory"=NULL, "attemptCount"=1, "updatedAt"=clock_timestamp()
                    WHERE id=:id'''), {"id": self.ids["stage"], "token": self.ids["token"]})
            with patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                with self.assertRaises(self.service.KeywordProcessingError) as raised:
                    self._call_service()
            self.assertEqual(raised.exception.code, "stale_claim")
            self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)

    def test_manual_retry_cycle_transition_rejects_old_worker_before_keyword_write(self):
        from sqlalchemy import text

        with self.engine.begin() as connection:
            connection.execute(text('''UPDATE "DatasetProcessingStageAttempt"
                SET status='PERMANENT_FAILED', terminal=TRUE, "finishedAt"=clock_timestamp(), "errorCategory"='test'
                WHERE id=:id'''), {"id": self.ids["attempt"]})
            connection.execute(text('''INSERT INTO "DatasetProcessingStageRetryRequest"
                (id, "stageId", "retryCycle", "idempotencyKey", "requestedByUserId", "requestedByUserRef")
                VALUES (:id, :stage, 2, :key, :requester, :requester)'''), {
                    "id": self.ids["retryRequest"], "stage": self.ids["stage"],
                    "key": str(uuid.uuid4()), "requester": self.ids["user"],
                })
            connection.execute(text('''UPDATE "DatasetProcessingStage"
                SET status='PENDING', "retryCycle"=2, "attemptCount"=0,
                    "workerToken"=NULL, "leaseExpiresAt"=NULL, "heartbeatAt"=NULL,
                    "nextAttemptAt"=clock_timestamp(), "completedAt"=NULL,
                    "errorCategory"=NULL, "updatedAt"=clock_timestamp()
                WHERE id=:id'''), {"id": self.ids["stage"]})
        with patch.object(self.service, "nlp", side_effect=self._fake_nlp):
            with self.assertRaises(self.service.KeywordProcessingError) as raised:
                self._call_service()
        self.assertEqual(raised.exception.code, "stale_claim")
        self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)

    def test_cycle_transition_during_nlp_rejects_old_worker_before_keyword_write(self):
        from sqlalchemy import text

        nlp_started = threading.Event()
        release_nlp = threading.Event()

        def delayed_nlp(review_text):
            nlp_started.set()
            if not release_nlp.wait(15):
                raise RuntimeError("test NLP barrier timed out")
            return self._fake_nlp(review_text)

        with ThreadPoolExecutor(max_workers=1) as pool:
            with patch.object(self.service, "nlp", side_effect=delayed_nlp):
                worker = pool.submit(self._call_service)
                self.assertTrue(nlp_started.wait(10), "keyword service did not reach NLP")
                try:
                    with self.engine.begin() as connection:
                        connection.execute(text('''UPDATE "DatasetProcessingStageAttempt"
                            SET status='TRANSIENT_FAILED', terminal=FALSE, "finishedAt"=clock_timestamp(),
                                "errorCategory"='lease_expired' WHERE id=:id'''), {"id": self.ids["attempt"]})
                        connection.execute(text('''UPDATE "DatasetProcessingStage"
                            SET status='PENDING', "workerToken"=NULL, "leaseExpiresAt"=NULL,
                                "heartbeatAt"=NULL, "nextAttemptAt"=clock_timestamp() + interval '1 minute',
                                "errorCategory"='lease_expired', "updatedAt"=clock_timestamp() WHERE id=:id'''),
                            {"id": self.ids["stage"]})
                finally:
                    release_nlp.set()
                with self.assertRaises(self.service.KeywordProcessingError) as raised:
                    worker.result(timeout=15)
        self.assertEqual(raised.exception.code, "stale_claim")
        self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)

    def test_retry_row_lock_contention_serializes_with_keyword_write(self):
        from sqlalchemy import text

        stage_locked = threading.Event()
        release_write = threading.Event()
        worker_pid = {}
        retry_pid = {}
        retry_observed_status = {}

        class PausingSession:
            def __init__(self, session):
                self.session = session

            def execute(self, statement, parameters=None):
                result = self.session.execute(statement, parameters)
                sql = str(statement)
                if 'FROM "DatasetProcessingStage" s' in sql and "FOR UPDATE OF s" in sql:
                    worker_pid["pid"] = self.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
                    stage_locked.set()
                    if not release_write.wait(15):
                        raise RuntimeError("test keyword write barrier timed out")
                return result

            def commit(self): return self.session.commit()
            def rollback(self): return self.session.rollback()
            def close(self): return self.session.close()

        def retry_transition():
            with self.engine.begin() as connection:
                retry_pid["pid"] = connection.execute(text("SELECT pg_backend_pid()")).scalar_one()
                row = connection.execute(text('''SELECT status::text FROM "DatasetProcessingStage"
                    WHERE id=:id FOR UPDATE'''), {"id": self.ids["stage"]}).one()
                retry_observed_status["status"] = row[0]

        def worker_call():
            def session_factory():
                return PausingSession(self.SessionLocal())
            with patch.object(self.service, "SessionLocal", session_factory), \
                 patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                return self._call_service()

        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                worker = pool.submit(worker_call)
                self.assertTrue(stage_locked.wait(10), "keyword processor did not lock the active Stage")
                retry = pool.submit(retry_transition)
                deadline = time.monotonic() + 10
                observed = None
                while time.monotonic() < deadline:
                    with self.engine.connect() as connection:
                        observed = connection.execute(text('''
                            SELECT a.wait_event_type, pg_blocking_pids(a.pid) AS blockers
                            FROM pg_stat_activity a
                            WHERE a.pid=:pid AND a.datname=current_database()
                        '''), {"pid": retry_pid.get("pid", -1)}).mappings().first()
                    if observed and observed["wait_event_type"] == "Lock" \
                            and worker_pid.get("pid") in observed["blockers"]:
                        break
                    time.sleep(0.05)
                self.assertIsNotNone(observed, "PostgreSQL did not report the retry transaction blocked on a row lock")
                self.assertEqual(observed["wait_event_type"], "Lock")
                self.assertIn(worker_pid["pid"], observed["blockers"], "keyword write must own the row lock blocking retry")
                release_write.set()
                self.assertTrue(worker.result(timeout=15))
                retry.result(timeout=15)
        finally:
            release_write.set()
        self.assertEqual(retry_observed_status.get("status"), "PROCESSING")
        self.assertEqual(self._keyword_rows(), [("rusak", 1, "kemasan")])
        with self.engine.connect() as connection:
            row = connection.execute(text('''SELECT status::text, "retryCycle", "attemptCount"
                FROM "DatasetProcessingStage" WHERE id=:id'''), {"id": self.ids["stage"]}).one()
            request_count = connection.execute(text('''SELECT count(*) FROM "DatasetProcessingStageRetryRequest"
                WHERE "stageId"=:id'''), {"id": self.ids["stage"]}).scalar_one()
        self.assertEqual(tuple(row), ("PROCESSING", 1, 1))
        self.assertEqual(request_count, 0, "retry observing PROCESSING must not create a RetryRequest")

    def test_insert_failure_after_delete_rolls_back_keyword_summary(self):
        from sqlalchemy import event, text

        observed = {"delete": False, "insert": False}
        stage_before = self._stage_attempt_state()

        def fail_after_insert(_connection, _cursor, statement, _parameters, _context, _executemany):
            if 'DELETE FROM "KeywordSummary"' in statement:
                observed["delete"] = True
            if 'INSERT INTO "KeywordSummary"' in statement:
                observed["insert"] = True
                raise RuntimeError("controlled failure after INSERT execution")

        event.listen(self.engine, "after_cursor_execute", fail_after_insert)
        try:
            with patch.object(self.service, "nlp", side_effect=self._fake_nlp):
                with self.assertRaises(self.service.KeywordProcessingError) as raised:
                    self._call_service()
        finally:
            event.remove(self.engine, "after_cursor_execute", fail_after_insert)
        self.assertEqual(raised.exception.code, "keyword_processing_failed")
        self.assertTrue(observed["delete"], "the real DELETE must execute before the injected failure")
        self.assertTrue(observed["insert"], "the INSERT must execute before the injected failure")
        self.assertEqual(self._keyword_rows(), self.baseline_keyword_rows)
        self.assertEqual(self._stage_attempt_state(), stage_before)

    def _stage_attempt_state(self):
        from sqlalchemy import text

        with self.engine.connect() as connection:
            stage = connection.execute(text('''SELECT status::text, "retryCycle", "attemptCount", "workerToken"
                FROM "DatasetProcessingStage" WHERE id=:id'''), {"id": self.ids["stage"]}).one()
            attempt = connection.execute(text('''SELECT status::text, terminal, "workerToken"
                FROM "DatasetProcessingStageAttempt" WHERE id=:id'''), {"id": self.ids["attempt"]}).one()
            return tuple(stage), tuple(attempt)


if __name__ == "__main__":
    unittest.main()
