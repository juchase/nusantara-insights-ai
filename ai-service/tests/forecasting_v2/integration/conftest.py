
import os
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from mf05_database_target_guard import (
    validate_mf05_server_identity,
    validate_mf05_test_database_url,
)
from mf04_database_target_guard import (
    create_guarded_mf04_engine,
    validate_mf04_server_identity,
)


@pytest.fixture(scope="session")
def test_engine():
    database_url = os.getenv("MF04_TEST_DATABASE_URL")

    try:
        engine, target_url = create_guarded_mf04_engine(database_url, create_engine)
    except ValueError as exc:
        pytest.fail(str(exc), pytrace=False)

    try:
        try:
            with engine.connect() as connection:
                identity = connection.execute(text("""
                    SELECT host(inet_server_addr()) AS server_host,
                           inet_server_port() AS server_port,
                           current_database() AS database_name,
                           current_user AS "current_user"
                """)).mappings().one()
                validate_mf04_server_identity(identity, target_url)
        except Exception:
            pytest.fail("Tidak dapat memverifikasi identitas target PostgreSQL MF04.", pytrace=False)
        yield engine
    finally:
        engine.dispose()


@pytest.fixture(scope="session")
def mf05_test_engine():
    database_url = os.getenv("MF05_TEST_DATABASE_URL")

    try:
        target_url = validate_mf05_test_database_url(database_url)
    except ValueError as exc:
        pytest.fail(str(exc), pytrace=False)

    engine = create_engine(
        database_url,
        pool_pre_ping=True,
        hide_parameters=True,
    )

    try:
        with engine.connect() as connection:
            try:
                identity = connection.execute(text("""
                    SELECT host(inet_server_addr()) AS server_host,
                           inet_server_port() AS server_port,
                           current_database() AS database_name,
                           current_user AS "current_user"
                """)).mappings().one()
                validate_mf05_server_identity(identity, target_url)
            except Exception:
                pytest.fail("Tidak dapat memverifikasi identitas target PostgreSQL MF05.", pytrace=False)
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def db_session(test_engine):
    connection = test_engine.connect()
    transaction = connection.begin()

    session = Session(
        bind=connection,
        join_transaction_mode="create_savepoint",
        autoflush=False,
    )

    try:
        yield session
    finally:
        session.close()
        transaction.rollback()
        connection.close()


@pytest.fixture
def test_product(db_session):
    user_id = str(uuid4())
    dataset_id = str(uuid4())
    product_id = str(uuid4())

    db_session.execute(
        text("""
            INSERT INTO "User" (
                "id",
                "email",
                "createdAt",
                "updatedAt"
            )
            VALUES (
                :id,
                :email,
                NOW(),
                NOW()
            )
        """),
        {
            "id": user_id,
            "email": f"{user_id}@integration.test",
        },
    )

    db_session.execute(
        text('''
            INSERT INTO "Dataset" (
                "id",
                "ownerUserId",
                "type",
                "source",
                "createdAt",
                "updatedAt"
            )
            VALUES (
                :id,
                :owner_user_id,
                'SALES',
                'mf04-postgres-integration-test',
                NOW(),
                NOW()
            )
        '''),
        {
            "id": dataset_id,
            "owner_user_id": user_id,
        },
    )

    db_session.execute(
        text("""
            INSERT INTO "Product" (
                "id",
                "userId",
                "datasetId",
                "name"
            )
            VALUES (
                :id,
                :user_id,
                :dataset_id,
                :name
            )
        """),
        {
            "id": product_id,
            "user_id": user_id,
            "dataset_id": dataset_id,
            "name": "Integration Test Product",
        },
    )

    return product_id
