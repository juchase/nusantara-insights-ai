"""PostgreSQL tests for the MF04 frequency migration.

These tests require the existing loopback-only disposable TEST_DATABASE_URL.
Each case exercises the migration in a newly created isolated schema, never in
the database's public schema. They are intentionally not part of the unit-test
run and were not executed as part of source implementation.
"""

from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text


MIGRATION_PATH = (
    Path(__file__).resolve().parents[4]
    / "prisma"
    / "migrations"
    / "20261204124000_mf04_prediction_frequency_enum"
    / "migration.sql"
)
MIGRATION_SQL = MIGRATION_PATH.read_text(encoding="utf-8")


@pytest.fixture
def frequency_migration_schema(test_engine):
    schema = f"mf04_frequency_migration_{uuid4().hex}"
    with test_engine.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')

    try:
        yield schema
    finally:
        with test_engine.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')


def _create_historical_prediction_shape(
    engine,
    schema,
    *,
    index_drift=None,
    enum_drift=False,
    nullable_frequency=False,
):
    with engine.begin() as connection:
        product_collation = ' TEXT COLLATE "C"' if index_drift == "collation" else " TEXT"
        frequency_nullability = "" if nullable_frequency else " NOT NULL"
        connection.exec_driver_sql(
            f'''
            CREATE TABLE "{schema}"."Prediction" (
                "id" TEXT NOT NULL PRIMARY KEY,
                "productId"{product_collation} NOT NULL,
                "predictionDate" TIMESTAMP(3) NOT NULL,
                "freq" TEXT{frequency_nullability} DEFAULT 'D'
            )
            '''
        )
        index_columns = '"productId", "freq", "predictionDate"'
        include_clause = ""
        if index_drift == "columns":
            index_columns = '"productId"'
        elif index_drift == "opclass":
            index_columns = '"productId", "freq" text_pattern_ops, "predictionDate"'
        elif index_drift == "collation":
            index_columns = '"productId" COLLATE "POSIX", "freq", "predictionDate"'
        elif index_drift == "sort":
            index_columns = '"productId" DESC, "freq", "predictionDate"'
        elif index_drift == "include":
            include_clause = ' INCLUDE ("id")'
        connection.exec_driver_sql(
            'CREATE INDEX "Prediction_productId_freq_predictionDate_idx" '
            f'ON "{schema}"."Prediction" ({index_columns}){include_clause}'
        )
        if enum_drift:
            connection.exec_driver_sql(
                f'CREATE TYPE "{schema}"."ForecastFrequency" AS ENUM (\'X\', \'Y\')'
            )


def _apply_migration(engine, schema):
    # Run with an autocommit connection so the migration's own explicit
    # BEGIN/COMMIT block owns the PostgreSQL transaction.
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        previous_search_path = connection.execute(
            text("SELECT current_setting('search_path')")
        ).scalar_one()
        try:
            connection.exec_driver_sql(f'SET search_path TO "{schema}", pg_catalog')
            try:
                connection.exec_driver_sql(
                    MIGRATION_SQL,
                    execution_options={"no_parameters": True},
                )
            except Exception:
                connection.rollback()
                raise
        finally:
            connection.execute(
                text("SELECT set_config('search_path', :search_path, false)"),
                {"search_path": previous_search_path},
            )


def _seed_prediction(engine, schema, prediction_id, product_id, day, frequency):
    with engine.begin() as connection:
        connection.execute(
            text(
                f'''INSERT INTO "{schema}"."Prediction"
                    ("id", "productId", "predictionDate", "freq")
                    VALUES (:id, :product_id, :prediction_date, :frequency)'''
            ),
            {
                "id": prediction_id,
                "product_id": product_id,
                "prediction_date": day,
                "frequency": frequency,
            },
        )


def _assert_failed_attempt_left_historical_schema(
    engine,
    schema,
    *,
    enum_preexisted=False,
    expected_not_null=True,
    expected_null_rows=0,
):
    with engine.connect() as connection:
        state = connection.execute(
            text(
                """
                SELECT format_type(a.atttypid, a.atttypmod) AS column_type,
                       a.attnotnull AS not_null,
                       pg_get_expr(d.adbin, d.adrelid) AS column_default
                FROM pg_attribute AS a
                LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = to_regclass(:table_name)
                  AND a.attname = 'freq'
                  AND a.attnum > 0
                  AND NOT a.attisdropped
                """
            ),
            {"table_name": f'{schema}."Prediction"'},
        ).mappings().one()
        assert state["column_type"] == "text"
        assert state["not_null"] is expected_not_null
        assert state["column_default"] == "'D'::text"
        null_count = connection.execute(
            text(
                f'SELECT count(*) FROM "{schema}"."Prediction" WHERE "freq" IS NULL'
            )
        ).scalar_one()
        assert null_count == expected_null_rows
        assert connection.execute(
            text("SELECT to_regclass(:index_name) IS NOT NULL"),
            {"index_name": f'{schema}."Prediction_productId_freq_predictionDate_idx"'},
        ).scalar_one() is True
        assert connection.execute(
            text("SELECT to_regclass(:index_name) IS NOT NULL"),
            {"index_name": f'{schema}."Prediction_product_freq_date_key"'},
        ).scalar_one() is False
        assert connection.execute(
            text("SELECT to_regtype(:type_name) IS NOT NULL"),
            {"type_name": f'"{schema}"."ForecastFrequency"'},
        ).scalar_one() is enum_preexisted


def test_frequency_migration_converts_historical_shape_and_preserves_d_w(
    test_engine,
    frequency_migration_schema,
):
    schema = frequency_migration_schema
    _create_historical_prediction_shape(test_engine, schema)
    _seed_prediction(test_engine, schema, "daily", "product-1", "2026-01-01", "D")
    _seed_prediction(test_engine, schema, "weekly", "product-1", "2026-01-05", "W")

    _apply_migration(test_engine, schema)

    with test_engine.begin() as connection:
        rows = connection.execute(
            text(
                f'SELECT "id", "freq"::text FROM "{schema}"."Prediction" ORDER BY "id"'
            )
        ).all()
        assert rows == [("daily", "D"), ("weekly", "W")]

        connection.execute(
            text(
                f'''INSERT INTO "{schema}"."Prediction"
                    ("id", "productId", "predictionDate")
                    VALUES ('default-d', 'product-1', '2026-01-06')'''
            )
        )
        assert connection.execute(
            text(f'SELECT "freq"::text FROM "{schema}"."Prediction" WHERE "id" = \'default-d\'')
        ).scalar_one() == "D"

        index_state = connection.execute(
            text(
                """
                SELECT i.indisunique, i.indisvalid, i.indisready,
                       am.amname, i.indnkeyatts, i.indnatts,
                       i.indpred IS NULL AS no_predicate,
                       i.indexprs IS NULL AS no_expression,
                       ARRAY(
                         SELECT a.attname::text
                         FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position_number)
                         JOIN pg_attribute AS a
                           ON a.attrelid = i.indrelid AND a.attnum = key.attnum
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS key_columns,
                       ARRAY(
                         SELECT key.opclass_oid
                         FROM unnest(i.indclass) WITH ORDINALITY AS key(opclass_oid, position_number)
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS actual_opclasses,
                       ARRAY(
                         SELECT expected.opclass_oid
                         FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position_number)
                         JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
                         JOIN pg_type AS column_type ON column_type.oid = a.atttypid
                         JOIN LATERAL (
                           SELECT opc.oid AS opclass_oid
                           FROM pg_opclass AS opc
                           WHERE opc.opcmethod = idx.relam
                             AND opc.opcdefault
                             AND (
                               opc.opcintype = a.atttypid
                               OR (column_type.typtype = 'e' AND opc.opcintype = 'anyenum'::regtype)
                             )
                           ORDER BY (opc.opcintype = a.atttypid) DESC
                           LIMIT 1
                         ) AS expected ON TRUE
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS expected_opclasses,
                       ARRAY(
                         SELECT key.collation_oid
                         FROM unnest(i.indcollation) WITH ORDINALITY AS key(collation_oid, position_number)
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS actual_collations,
                       ARRAY(
                         SELECT a.attcollation
                         FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position_number)
                         JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS expected_collations,
                       ARRAY(
                         SELECT key.option_value
                         FROM unnest(i.indoption) WITH ORDINALITY AS key(option_value, position_number)
                         WHERE key.position_number <= i.indnkeyatts
                         ORDER BY key.position_number
                       ) AS sort_options
                FROM pg_index AS i
                JOIN pg_class AS idx ON idx.oid = i.indexrelid
                JOIN pg_namespace AS n ON n.oid = idx.relnamespace
                JOIN pg_am AS am ON am.oid = idx.relam
                WHERE n.nspname = :schema_name
                  AND idx.relname = 'Prediction_product_freq_date_key'
                """
            ),
            {"schema_name": schema},
        ).mappings().one()
        assert index_state["indisunique"] is True
        assert index_state["indisvalid"] is True
        assert index_state["indisready"] is True
        assert index_state["amname"] == "btree"
        assert index_state["indnkeyatts"] == 3
        assert index_state["indnatts"] == 3  # No INCLUDE columns.
        assert index_state["no_predicate"] is True
        assert index_state["no_expression"] is True
        assert index_state["key_columns"] == ["productId", "freq", "predictionDate"]
        assert index_state["actual_opclasses"] == index_state["expected_opclasses"]
        assert index_state["actual_collations"] == index_state["expected_collations"]
        assert index_state["sort_options"] == [0, 0, 0]  # ASC NULLS LAST for btree.

    with test_engine.connect() as connection:
        transaction = connection.begin()
        with pytest.raises(Exception):
            connection.execute(
                text(
                    f'''INSERT INTO "{schema}"."Prediction"
                        ("id", "productId", "predictionDate", "freq")
                        VALUES ('duplicate', 'product-1', '2026-01-01', 'D')'''
                )
            )
        transaction.rollback()


@pytest.mark.parametrize(
    ("case", "expected_message"),
    [
        ("invalid-frequency", "NULL or non-D/W frequency rows"),
        ("duplicate-horizon", "duplicate product/frequency/date groups"),
        ("enum-drift", "ForecastFrequency labels/order differ from D, W"),
        ("index-columns-drift", "historical frequency index definition drifted"),
        ("index-opclass-drift", "historical frequency index definition drifted"),
        ("index-collation-drift", "historical frequency index definition drifted"),
        ("index-sort-drift", "historical frequency index definition drifted"),
        ("index-include-drift", "historical frequency index definition drifted"),
    ],
)
def test_frequency_migration_fails_closed_and_rolls_back(
    test_engine,
    frequency_migration_schema,
    case,
    expected_message,
):
    schema = frequency_migration_schema
    _create_historical_prediction_shape(
        test_engine,
        schema,
        index_drift=case.removeprefix("index-").removesuffix("-drift")
        if case.startswith("index-")
        else None,
        enum_drift=case == "enum-drift",
    )
    if case == "invalid-frequency":
        _seed_prediction(test_engine, schema, "invalid", "product-1", "2026-01-01", "M")
    elif case == "duplicate-horizon":
        _seed_prediction(test_engine, schema, "duplicate-1", "product-1", "2026-01-01", "D")
        _seed_prediction(test_engine, schema, "duplicate-2", "product-1", "2026-01-01", "D")

    with pytest.raises(Exception, match=expected_message):
        _apply_migration(test_engine, schema)

    _assert_failed_attempt_left_historical_schema(
        test_engine,
        schema,
        enum_preexisted=case == "enum-drift",
    )


def test_frequency_migration_rejects_null_frequency_and_preserves_nullable_historical_shape(
    test_engine,
    frequency_migration_schema,
):
    schema = frequency_migration_schema
    _create_historical_prediction_shape(
        test_engine,
        schema,
        nullable_frequency=True,
    )
    _seed_prediction(test_engine, schema, "null-frequency", "product-1", "2026-01-01", None)

    # The migration rejects this drifted nullable schema before its row-level
    # NULL/non-D/W count. The explicit SQL data preflight remains a separate
    # defense for any schema state that passes the historical contract check.
    with pytest.raises(Exception, match="Prediction.freq must be TEXT NOT NULL DEFAULT D"):
        _apply_migration(test_engine, schema)

    _assert_failed_attempt_left_historical_schema(
        test_engine,
        schema,
        expected_not_null=False,
        expected_null_rows=1,
    )


def test_apply_migration_restores_initial_search_path(
    test_engine,
    frequency_migration_schema,
):
    schema = frequency_migration_schema
    isolated_engine = create_engine(
        test_engine.url,
        pool_size=1,
        max_overflow=0,
        pool_pre_ping=True,
        hide_parameters=True,
    )
    try:
        with isolated_engine.connect() as connection:
            initial_search_path = connection.execute(
                text("SELECT current_setting('search_path')")
            ).scalar_one()
        _create_historical_prediction_shape(isolated_engine, schema)
        _apply_migration(isolated_engine, schema)
        with isolated_engine.connect() as connection:
            restored_search_path = connection.execute(
                text("SELECT current_setting('search_path')")
            ).scalar_one()
        assert restored_search_path == initial_search_path
    finally:
        isolated_engine.dispose()
