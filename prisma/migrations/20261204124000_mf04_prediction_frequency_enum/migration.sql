-- MF-04: align Prediction.freq with ForecastFrequency and enforce one row per
-- product/frequency/date horizon. Run only after the disposable-target
-- preflight and during the approved maintenance window.
BEGIN;

DO $$
DECLARE
  target_schema TEXT := current_schema();
  prediction_oid OID;
  enum_oid OID;
  enum_kind "char";
  enum_labels TEXT[];
  column_type TEXT;
  column_not_null BOOLEAN;
  column_default TEXT;
  required_column RECORD;
  required_column_type TEXT;
  required_column_not_null BOOLEAN;
  old_index_oid OID;
  old_index_unique BOOLEAN;
  old_index_valid BOOLEAN;
  old_index_ready BOOLEAN;
  old_index_method TEXT;
  old_index_key_count SMALLINT;
  old_index_attribute_count SMALLINT;
  old_index_has_predicate BOOLEAN;
  old_index_has_expression BOOLEAN;
  old_index_columns TEXT[];
  old_index_opclasses OID[];
  old_index_expected_opclasses OID[];
  old_index_collations OID[];
  old_index_expected_collations OID[];
  old_index_options SMALLINT[];
  invalid_count BIGINT;
  duplicate_group_count BIGINT;
  extra_frequency_index_count BIGINT;
BEGIN
  IF target_schema IS NULL THEN
    RAISE EXCEPTION 'MF-04 preflight failed: no active PostgreSQL schema';
  END IF;

  prediction_oid := to_regclass(format('%I.%I', target_schema, 'Prediction'));
  IF prediction_oid IS NULL THEN
    RAISE EXCEPTION 'MF-04 preflight failed: table %.Prediction is missing', target_schema;
  END IF;

  -- Serialize all reads/writes and keep the inspected data stable through the
  -- conversion and index build. This lock is held until COMMIT/ROLLBACK.
  EXECUTE format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE', target_schema, 'Prediction');

  FOR required_column IN
    SELECT * FROM (VALUES
      ('id', 'text', TRUE),
      ('productId', 'text', TRUE),
      ('predictionDate', 'timestamp(3) without time zone', TRUE),
      ('freq', 'text', TRUE)
    ) AS expected(column_name, type_name, must_be_not_null)
  LOOP
    SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull
      INTO required_column_type, required_column_not_null
    FROM pg_attribute AS a
    WHERE a.attrelid = prediction_oid
      AND a.attname = required_column.column_name
      AND a.attnum > 0
      AND NOT a.attisdropped;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'MF-04 preflight failed: %.Prediction.% is missing',
        target_schema, required_column.column_name;
    END IF;

    IF required_column_type IS DISTINCT FROM required_column.type_name THEN
      RAISE EXCEPTION 'MF-04 preflight failed: %.Prediction.% has type %, expected %',
        target_schema, required_column.column_name, required_column_type, required_column.type_name;
    END IF;
    IF required_column.must_be_not_null AND NOT required_column_not_null THEN
      RAISE EXCEPTION 'MF-04 preflight failed: %.Prediction.% must be NOT NULL',
        target_schema, required_column.column_name;
    END IF;
  END LOOP;

  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull,
         pg_get_expr(d.adbin, d.adrelid)
    INTO column_type, column_not_null, column_default
  FROM pg_attribute AS a
  LEFT JOIN pg_attrdef AS d
    ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = prediction_oid
    AND a.attname = 'freq'
    AND a.attnum > 0
    AND NOT a.attisdropped;

  IF column_type IS DISTINCT FROM 'text'
     OR NOT column_not_null
     OR regexp_replace(column_default, '[()" ]', '', 'g') IS DISTINCT FROM '''D''::text' THEN
    RAISE EXCEPTION 'MF-04 preflight failed: Prediction.freq must be TEXT NOT NULL DEFAULT D';
  END IF;

  -- Refuse an already-created target index: it may indicate a partially
  -- applied or manually altered migration and must be reconciled explicitly.
  IF to_regclass(format('%I.%I', target_schema, 'Prediction_product_freq_date_key')) IS NOT NULL THEN
    RAISE EXCEPTION 'MF-04 preflight failed: target index Prediction_product_freq_date_key already exists';
  END IF;

  SELECT idx.oid, i.indisunique, i.indisvalid, i.indisready,
         am.amname, i.indnkeyatts, i.indnatts,
         i.indpred IS NOT NULL, i.indexprs IS NOT NULL,
         ARRAY(
           SELECT a.attname::TEXT
           FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinal)
           JOIN pg_attribute AS a
             ON a.attrelid = i.indrelid AND a.attnum = key.attnum
           WHERE key.ordinal <= i.indnkeyatts
           ORDER BY key.ordinal
         ),
         ARRAY(
           SELECT key.opclass_oid
           FROM unnest(i.indclass) WITH ORDINALITY AS key(opclass_oid, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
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
         ),
         ARRAY(
           SELECT key.collation_oid
           FROM unnest(i.indcollation) WITH ORDINALITY AS key(collation_oid, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
         ARRAY(
           SELECT a.attcollation
           FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position_number)
           JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
         ARRAY(
           SELECT key.option_value
           FROM unnest(i.indoption) WITH ORDINALITY AS key(option_value, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         )
    INTO old_index_oid, old_index_unique, old_index_valid, old_index_ready,
         old_index_method, old_index_key_count, old_index_attribute_count,
         old_index_has_predicate, old_index_has_expression, old_index_columns,
         old_index_opclasses, old_index_expected_opclasses,
         old_index_collations, old_index_expected_collations, old_index_options
  FROM pg_class AS idx
  JOIN pg_namespace AS idx_ns ON idx_ns.oid = idx.relnamespace
  JOIN pg_index AS i ON i.indexrelid = idx.oid
  JOIN pg_am AS am ON am.oid = idx.relam
  WHERE idx_ns.nspname = target_schema
    AND idx.relname = 'Prediction_productId_freq_predictionDate_idx'
    AND i.indrelid = prediction_oid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MF-04 preflight failed: expected historical frequency index is missing';
  END IF;
  IF old_index_unique
     OR NOT old_index_valid
     OR NOT old_index_ready
     OR old_index_method IS DISTINCT FROM 'btree'
     OR old_index_key_count <> 3
     OR old_index_attribute_count <> 3
     OR old_index_has_predicate
     OR old_index_has_expression
     OR old_index_columns IS DISTINCT FROM ARRAY['productId', 'freq', 'predictionDate']::TEXT[]
     OR old_index_opclasses IS DISTINCT FROM old_index_expected_opclasses
     OR old_index_collations IS DISTINCT FROM old_index_expected_collations
     OR old_index_options IS DISTINCT FROM ARRAY[0, 0, 0]::SMALLINT[] THEN
    RAISE EXCEPTION 'MF-04 preflight failed: historical frequency index definition drifted';
  END IF;

  SELECT count(*)
    INTO extra_frequency_index_count
  FROM pg_index AS i
  JOIN pg_class AS idx ON idx.oid = i.indexrelid
  WHERE i.indrelid = prediction_oid
    AND idx.relname <> 'Prediction_productId_freq_predictionDate_idx'
    AND (
      EXISTS (
        SELECT 1
        FROM unnest(i.indkey) WITH ORDINALITY AS index_key(attnum, position_number)
        JOIN pg_attribute AS a
          ON a.attrelid = i.indrelid AND a.attnum = index_key.attnum
        WHERE index_key.position_number <= i.indnatts
          AND a.attname = 'freq'
      )
      OR (
        i.indexprs IS NOT NULL
        AND position('freq' IN pg_get_indexdef(i.indexrelid)) > 0
      )
    );
  IF extra_frequency_index_count <> 0 THEN
    RAISE EXCEPTION 'MF-04 preflight failed: unexpected additional Prediction index references freq';
  END IF;

  SELECT t.oid, t.typtype
    INTO enum_oid, enum_kind
  FROM pg_type AS t
  JOIN pg_namespace AS n ON n.oid = t.typnamespace
  WHERE n.nspname = target_schema
    AND t.typname = 'ForecastFrequency';

  IF FOUND THEN
    IF enum_kind <> 'e' THEN
      RAISE EXCEPTION 'MF-04 preflight failed: %.ForecastFrequency exists but is not an enum', target_schema;
    END IF;
    SELECT array_agg(e.enumlabel::TEXT ORDER BY e.enumsortorder)
      INTO enum_labels
    FROM pg_enum AS e
    WHERE e.enumtypid = enum_oid;
    IF enum_labels IS DISTINCT FROM ARRAY['D', 'W']::TEXT[] THEN
      RAISE EXCEPTION 'MF-04 preflight failed: %.ForecastFrequency labels/order differ from D, W', target_schema;
    END IF;
  ELSIF to_regtype('ForecastFrequency') IS NOT NULL THEN
    RAISE EXCEPTION 'MF-04 preflight failed: ForecastFrequency resolves from a different schema';
  END IF;

  EXECUTE format(
    'SELECT count(*) FROM %I.%I WHERE %I IS NULL OR %I NOT IN (%L, %L)',
    target_schema, 'Prediction', 'freq', 'freq', 'D', 'W'
  ) INTO invalid_count;
  IF invalid_count <> 0 THEN
    RAISE EXCEPTION 'MF-04 preflight failed: Prediction contains % NULL or non-D/W frequency rows', invalid_count;
  END IF;

  EXECUTE format(
    'SELECT count(*) FROM (SELECT 1 FROM %I.%I GROUP BY %I, %I, %I HAVING count(*) > 1) AS duplicates',
    target_schema, 'Prediction', 'productId', 'freq', 'predictionDate'
  ) INTO duplicate_group_count;
  IF duplicate_group_count <> 0 THEN
    RAISE EXCEPTION 'MF-04 preflight failed: Prediction contains % duplicate product/frequency/date groups', duplicate_group_count;
  END IF;
END;
$$;

DO $$
DECLARE
  target_schema TEXT := current_schema();
  enum_oid OID;
  enum_kind "char";
  enum_labels TEXT[];
BEGIN
  SELECT t.oid, t.typtype
    INTO enum_oid, enum_kind
  FROM pg_type AS t
  JOIN pg_namespace AS n ON n.oid = t.typnamespace
  WHERE n.nspname = target_schema
    AND t.typname = 'ForecastFrequency';

  IF FOUND THEN
    IF enum_kind <> 'e' THEN
      RAISE EXCEPTION 'MF-04 conversion failed: %.ForecastFrequency is not an enum', target_schema;
    END IF;
    SELECT array_agg(e.enumlabel::TEXT ORDER BY e.enumsortorder)
      INTO enum_labels
    FROM pg_enum AS e
    WHERE e.enumtypid = enum_oid;
    IF enum_labels IS DISTINCT FROM ARRAY['D', 'W']::TEXT[] THEN
      RAISE EXCEPTION 'MF-04 conversion failed: ForecastFrequency labels/order differ from D, W';
    END IF;
  ELSE
    EXECUTE format(
      'CREATE TYPE %I.%I AS ENUM (%L, %L)',
      target_schema, 'ForecastFrequency', 'D', 'W'
    );
  END IF;

  EXECUTE format(
    'ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT',
    target_schema, 'Prediction', 'freq'
  );
  EXECUTE format(
    'ALTER TABLE %I.%I ALTER COLUMN %I TYPE %I.%I USING %I::%I.%I',
    target_schema, 'Prediction', 'freq', target_schema, 'ForecastFrequency',
    'freq', target_schema, 'ForecastFrequency'
  );
  EXECUTE format(
    'ALTER TABLE %I.%I ALTER COLUMN %I SET NOT NULL',
    target_schema, 'Prediction', 'freq'
  );
  EXECUTE format(
    'ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %L::%I.%I',
    target_schema, 'Prediction', 'freq', 'D', target_schema, 'ForecastFrequency'
  );

  EXECUTE format('DROP INDEX %I.%I', target_schema, 'Prediction_productId_freq_predictionDate_idx');
  EXECUTE format(
    'CREATE UNIQUE INDEX %I ON %I.%I (%I, %I, %I)',
    'Prediction_product_freq_date_key', target_schema, 'Prediction',
    'productId', 'freq', 'predictionDate'
  );
END;
$$;

DO $$
DECLARE
  target_schema TEXT := current_schema();
  prediction_oid OID;
  enum_oid OID;
  enum_labels TEXT[];
  frequency_type TEXT;
  frequency_not_null BOOLEAN;
  frequency_default TEXT;
  target_index_unique BOOLEAN;
  target_index_valid BOOLEAN;
  target_index_ready BOOLEAN;
  target_index_method TEXT;
  target_index_key_count SMALLINT;
  target_index_attribute_count SMALLINT;
  target_index_has_predicate BOOLEAN;
  target_index_has_expression BOOLEAN;
  target_index_columns TEXT[];
  target_index_opclasses OID[];
  target_index_expected_opclasses OID[];
  target_index_collations OID[];
  target_index_expected_collations OID[];
  target_index_options SMALLINT[];
  invalid_count BIGINT;
  duplicate_group_count BIGINT;
BEGIN
  prediction_oid := to_regclass(format('%I.%I', target_schema, 'Prediction'));
  IF prediction_oid IS NULL THEN
    RAISE EXCEPTION 'MF-04 final verification failed: %.Prediction is missing', target_schema;
  END IF;

  SELECT t.oid INTO enum_oid
  FROM pg_type AS t
  JOIN pg_namespace AS n ON n.oid = t.typnamespace
  WHERE n.nspname = target_schema AND t.typname = 'ForecastFrequency' AND t.typtype = 'e';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MF-04 final verification failed: ForecastFrequency enum is missing';
  END IF;
  SELECT array_agg(e.enumlabel::TEXT ORDER BY e.enumsortorder)
    INTO enum_labels
  FROM pg_enum AS e WHERE e.enumtypid = enum_oid;
  IF enum_labels IS DISTINCT FROM ARRAY['D', 'W']::TEXT[] THEN
    RAISE EXCEPTION 'MF-04 final verification failed: ForecastFrequency labels/order differ from D, W';
  END IF;

  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull,
         pg_get_expr(d.adbin, d.adrelid)
    INTO frequency_type, frequency_not_null, frequency_default
  FROM pg_attribute AS a
  LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = prediction_oid AND a.attname = 'freq'
    AND a.attnum > 0 AND NOT a.attisdropped;
  IF NOT FOUND
     OR frequency_type IS DISTINCT FROM format_type(enum_oid, NULL)
     OR NOT frequency_not_null
     OR regexp_replace(frequency_default, '[()" ]', '', 'g') NOT LIKE '''D''::%ForecastFrequency' THEN
    RAISE EXCEPTION 'MF-04 final verification failed: Prediction.freq type/default/nullability mismatch';
  END IF;

  SELECT i.indisunique, i.indisvalid, i.indisready, am.amname,
         i.indnkeyatts, i.indnatts, i.indpred IS NOT NULL, i.indexprs IS NOT NULL,
         ARRAY(
           SELECT a.attname::TEXT
           FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinal)
           JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
           WHERE key.ordinal <= i.indnkeyatts
           ORDER BY key.ordinal
         ),
         ARRAY(
           SELECT key.opclass_oid
           FROM unnest(i.indclass) WITH ORDINALITY AS key(opclass_oid, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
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
         ),
         ARRAY(
           SELECT key.collation_oid
           FROM unnest(i.indcollation) WITH ORDINALITY AS key(collation_oid, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
         ARRAY(
           SELECT a.attcollation
           FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position_number)
           JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = key.attnum
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         ),
         ARRAY(
           SELECT key.option_value
           FROM unnest(i.indoption) WITH ORDINALITY AS key(option_value, position_number)
           WHERE key.position_number <= i.indnkeyatts
           ORDER BY key.position_number
         )
    INTO target_index_unique, target_index_valid, target_index_ready, target_index_method,
         target_index_key_count, target_index_attribute_count,
         target_index_has_predicate, target_index_has_expression, target_index_columns,
         target_index_opclasses, target_index_expected_opclasses,
         target_index_collations, target_index_expected_collations, target_index_options
  FROM pg_class AS idx
  JOIN pg_namespace AS idx_ns ON idx_ns.oid = idx.relnamespace
  JOIN pg_index AS i ON i.indexrelid = idx.oid
  JOIN pg_am AS am ON am.oid = idx.relam
  WHERE idx_ns.nspname = target_schema
    AND idx.relname = 'Prediction_product_freq_date_key'
    AND i.indrelid = prediction_oid;
  IF NOT FOUND
     OR NOT target_index_unique
     OR NOT target_index_valid
     OR NOT target_index_ready
     OR target_index_method IS DISTINCT FROM 'btree'
     OR target_index_key_count <> 3
     OR target_index_attribute_count <> 3
     OR target_index_has_predicate
     OR target_index_has_expression
     OR target_index_columns IS DISTINCT FROM ARRAY['productId', 'freq', 'predictionDate']::TEXT[]
     OR target_index_opclasses IS DISTINCT FROM target_index_expected_opclasses
     OR target_index_collations IS DISTINCT FROM target_index_expected_collations
     OR target_index_options IS DISTINCT FROM ARRAY[0, 0, 0]::SMALLINT[] THEN
    RAISE EXCEPTION 'MF-04 final verification failed: unique horizon index mismatch';
  END IF;

  IF to_regclass(format('%I.%I', target_schema, 'Prediction_productId_freq_predictionDate_idx')) IS NOT NULL THEN
    RAISE EXCEPTION 'MF-04 final verification failed: old non-unique index remains';
  END IF;

  EXECUTE format(
    'SELECT count(*) FROM %I.%I WHERE %I IS NULL OR %I NOT IN (%L, %L)',
    target_schema, 'Prediction', 'freq', 'freq', 'D', 'W'
  ) INTO invalid_count;
  EXECUTE format(
    'SELECT count(*) FROM (SELECT 1 FROM %I.%I GROUP BY %I, %I, %I HAVING count(*) > 1) AS duplicates',
    target_schema, 'Prediction', 'productId', 'freq', 'predictionDate'
  ) INTO duplicate_group_count;
  IF invalid_count <> 0 OR duplicate_group_count <> 0 THEN
    RAISE EXCEPTION 'MF-04 final verification failed: invalid frequency rows=%; duplicate groups=%',
      invalid_count, duplicate_group_count;
  END IF;
END;
$$;

COMMIT;
