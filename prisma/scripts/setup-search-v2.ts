import { Pool } from "pg";
import { databaseConnection } from "../../lib/db-tls";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is required to set up Search V2.");
}

const setupSql = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;
-- Phase 1 (hybrid search): pgvector for semantic embeddings (Gemini, 768d).
CREATE EXTENSION IF NOT EXISTS vector;

-- IMMUTABLE wrapper around unaccent so it can be used in expression indexes.
-- (unaccent() itself is marked STABLE which prevents direct use in CREATE INDEX.)
CREATE OR REPLACE FUNCTION f_unaccent(text)
  RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $func$ SELECT public.unaccent('public.unaccent', $1) $func$;

CREATE TABLE IF NOT EXISTS product_search_documents (
  product_id text PRIMARY KEY,
  is_active boolean NOT NULL,
  product_code text NOT NULL,
  product_name text NOT NULL,
  product_description text NOT NULL DEFAULT '',
  category_name text NOT NULL DEFAULT '',
  brand_name text NOT NULL DEFAULT '',
  alias_text text NOT NULL DEFAULT '',
  oem_text text NOT NULL DEFAULT '',
  keyword_text text NOT NULL DEFAULT '',
  car_brand_text text NOT NULL DEFAULT '',
  car_model_text text NOT NULL DEFAULT '',
  fitment_text text NOT NULL DEFAULT '',
  search_text text NOT NULL DEFAULT '',
  search_document tsvector NOT NULL,
  stock integer NOT NULL DEFAULT 0,
  sales_count integer NOT NULL DEFAULT 0,
  product_created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Phase B: ensure new columns exist when upgrading from older schemas
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS oem_text text NOT NULL DEFAULT '';
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS keyword_text text NOT NULL DEFAULT '';
-- Phase Q7: popularity / availability ranking signals.
-- stock is refreshed in real time via build_product_search_text (Product
-- updates fire the refresh trigger; a stock-only change writes just stock and
-- updated_at, see trg_refresh_product_search_document). sales_count is a rolling 90-day units-
-- sold figure maintained out-of-band by the refresh-search-popularity script
-- (cron) -- the build function deliberately never overwrites it.
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS stock integer NOT NULL DEFAULT 0;
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS sales_count integer NOT NULL DEFAULT 0;
-- Phase 1 (hybrid search): semantic embedding vector. Populated by app code
-- (backfill + per-product hook), NEVER by the SQL refresh trigger — like
-- sales_count it is deliberately excluded from refresh_product_search_document's
-- ON CONFLICT update so a text edit keeps the (briefly stale) vector until the
-- app re-embeds. NULL until backfilled; lexical search ignores NULL embeddings.
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS embedding vector(768);
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS embedding_model text;
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS embedding_source_hash text;
ALTER TABLE product_search_documents
  ADD COLUMN IF NOT EXISTS embedded_at timestamptz(3);
-- D1 (2026-11-12): leave room on each heap page so the trigger's stock-only
-- update (every sale and purchase line) can be a HOT update: same page, no new
-- entry in any of the table's indexes. Storage only, no rewrite; it applies to
-- pages written from now on. Same statement as
-- prisma/migrations/20261112_review_round3/storage/01-search-documents-fillfactor.sql.
ALTER TABLE product_search_documents SET (fillfactor = 70);

-- Compact trigram probe target (2026-08-03). The candidate clause's fuzzy arm
-- used to run "search_text % query AND similarity(search_text, query) >= 0.12",
-- but at that floor a short Thai query trigram-overlaps nearly every ~3KB
-- search_text document, so the GIN bitmap admitted the whole table and Postgres
-- recomputed full-text similarity per row on recheck: ~585ms of pure CPU per
-- broad-mode search, paid by 64% of chat turns (every semantic rerun + the
-- zero-result OR fallback), and growing linearly with catalog size.
--
-- trgm_text carries only the short identity fields — description (the bulk of
-- search_text) is deliberately excluded. Measured against the full production
-- query corpus before the switch: no row that passed the 0.12 floor on the full
-- search_text depended on description-only text (0 of 60 weak-path queries lost
-- a candidate), so probing this column instead keeps results identical while the
-- per-row similarity gets ~3.5x cheaper and the GIN bitmap gets far narrower.
-- GENERATED ALWAYS keeps it in sync with the refresh pipeline for free — the
-- build/refresh functions never need to know it exists, and every INSERT/UPDATE
-- the refresh triggers perform recomputes it inside the SAME transaction as the
-- product edit (verified against production: editing Product.name or adding a
-- KEYWORD ProductAlias both land in trgm_text immediately).
--
-- Self-healing: a bare ADD COLUMN IF NOT EXISTS would see the existing column
-- and skip silently, so editing the field list below would have NO effect on an
-- already-migrated database (the same reason the trigram indexes further down
-- DROP before CREATE). The version tag in the column comment — not the SQL text —
-- is what decides whether to rebuild, because Postgres rewrites the stored
-- generation_expression into its own normalised form (it adds parentheses and
-- ::text casts), so comparing source text would either need a brittle
-- byte-exact literal or would rebuild on every run.
--
--   >>> BUMP TRGM_TEXT_VERSION BELOW WHENEVER THE FIELD LIST CHANGES <<<
--
-- Rebuild cost is one table rewrite (~950 rows today) plus the GIN index — fast,
-- and it happens inside this script's transaction, so searches never see a
-- half-built column.
DO $trgm$
DECLARE
  -- Bump on every change to the expression. Format: v<n>:<field list>
  wanted_version text := 'v1:code+name+alias+keyword+oem+car_model';
  current_version text;
  column_exists boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'product_search_documents' AND column_name = 'trgm_text'
  ) INTO column_exists;

  IF column_exists THEN
    SELECT col_description('product_search_documents'::regclass, attnum)
      INTO current_version
    FROM pg_attribute
    WHERE attrelid = 'product_search_documents'::regclass AND attname = 'trgm_text';
  END IF;

  IF column_exists AND current_version IS NOT DISTINCT FROM wanted_version THEN
    RAISE NOTICE 'trgm_text: up to date (%)', wanted_version;
    RETURN;
  END IF;

  IF column_exists THEN
    -- Recreated by the CREATE INDEX statement further down.
    DROP INDEX IF EXISTS idx_psd_trgm_text_unaccent_trgm;
    ALTER TABLE product_search_documents DROP COLUMN trgm_text;
    RAISE NOTICE 'trgm_text: version % -> % — rebuilding', coalesce(current_version, '(untagged)'), wanted_version;
  ELSE
    RAISE NOTICE 'trgm_text: creating (%)', wanted_version;
  END IF;

  ALTER TABLE product_search_documents
    ADD COLUMN trgm_text text
    GENERATED ALWAYS AS (
      coalesce(product_code, '') || ' ' || coalesce(product_name, '') || ' ' ||
      coalesce(alias_text, '') || ' ' || coalesce(keyword_text, '') || ' ' ||
      coalesce(oem_text, '') || ' ' || coalesce(car_model_text, '')
    ) STORED;

  EXECUTE format(
    'COMMENT ON COLUMN product_search_documents.trgm_text IS %L',
    wanted_version
  );
END
$trgm$;

CREATE INDEX IF NOT EXISTS idx_product_search_documents_is_active
  ON product_search_documents (is_active);

CREATE INDEX IF NOT EXISTS idx_product_search_documents_created_at
  ON product_search_documents (product_created_at DESC);

CREATE INDEX IF NOT EXISTS idx_product_search_documents_code_lower
  ON product_search_documents (lower(product_code));

CREATE INDEX IF NOT EXISTS idx_product_search_documents_name_lower
  ON product_search_documents (lower(product_name));

CREATE INDEX IF NOT EXISTS idx_product_search_documents_document
  ON product_search_documents
  USING GIN (search_document);

-- D2 (2026-11-12): trigram indexes on the RAW search_text / oem_text / keyword_text
-- columns are retired. Every search clause compares f_unaccent(lower(col)), which
-- only the idx_psd_*_unaccent_trgm indexes below can serve, so these were written
-- on every document change and never used (production: 0, 0 and 8 scans). Dropped
-- in production with prisma/migrations/20261112_review_round3/indexes/05-07.sql;
-- the DROPs here keep any other database in line with schema.prisma.
DROP INDEX IF EXISTS idx_product_search_documents_text_trgm;
DROP INDEX IF EXISTS idx_product_search_documents_oem_trgm;
DROP INDEX IF EXISTS idx_product_search_documents_keyword_trgm;

-- Phase 1 (hybrid search): HNSW index for cosine similarity over the embedding.
-- Safe to create while the column is all-NULL; it simply starts empty.
CREATE INDEX IF NOT EXISTS idx_psd_embedding_hnsw
  ON product_search_documents
  USING hnsw (embedding vector_cosine_ops);

-- Phase Q2: accent-insensitive trigram indexes (use f_unaccent IMMUTABLE wrapper).
-- The expression MUST match the query expression exactly — every search clause
-- uses f_unaccent(lower(col)), so the index key must be f_unaccent(lower(col))
-- too. Earlier versions indexed f_unaccent(col) (no lower) which Postgres could
-- never match against the lower() queries, silently falling back to seq scans.
-- DROP the old (wrong-expression) index first so existing DBs self-heal — a bare
-- CREATE IF NOT EXISTS would see the same name and skip, keeping the bad index.
DROP INDEX IF EXISTS idx_psd_search_text_unaccent_trgm;
CREATE INDEX IF NOT EXISTS idx_psd_search_text_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(search_text)) gin_trgm_ops);

DROP INDEX IF EXISTS idx_psd_name_unaccent_trgm;
CREATE INDEX IF NOT EXISTS idx_psd_name_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(product_name)) gin_trgm_ops);

DROP INDEX IF EXISTS idx_psd_oem_unaccent_trgm;
CREATE INDEX IF NOT EXISTS idx_psd_oem_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(oem_text)) gin_trgm_ops);

DROP INDEX IF EXISTS idx_psd_keyword_unaccent_trgm;
CREATE INDEX IF NOT EXISTS idx_psd_keyword_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(keyword_text)) gin_trgm_ops);

-- Candidate fuzzy arm probes trgm_text (see the column comment above). The
-- expression must be exactly f_unaccent(lower(trgm_text)) to match the query.
CREATE INDEX IF NOT EXISTS idx_psd_trgm_text_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(trgm_text)) gin_trgm_ops);

-- Accent-insensitive trigram index on product_code, matching the
-- f_unaccent(lower(product_code)) expression used by the ranked/candidate
-- similarity() and LIKE clauses. Without it, fuzzy code matches must be seeded
-- by other branches and the code-similarity term is evaluated unindexed.
CREATE INDEX IF NOT EXISTS idx_psd_code_unaccent_trgm
  ON product_search_documents
  USING GIN (f_unaccent(lower(product_code)) gin_trgm_ops);

-- Phase Q6: accent-insensitive trigram indexes on the "did you mean" candidate
-- sources. Lets suggestDidYouMean filter with the % operator (index scan)
-- instead of computing similarity() over EVERY Product / ProductAlias /
-- SearchSynonym row on each (already-failed) query.
CREATE INDEX IF NOT EXISTS idx_product_name_unaccent_trgm
  ON "Product" USING GIN (f_unaccent(lower(name)) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_product_alias_unaccent_trgm
  ON "ProductAlias" USING GIN (f_unaccent(lower(alias)) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_search_synonym_term_unaccent_trgm
  ON "SearchSynonym" USING GIN (f_unaccent(lower(term)) gin_trgm_ops);

-- Phase B: return-type changed (added oem_text, keyword_text) — must drop first
DROP FUNCTION IF EXISTS build_product_search_text(text);

CREATE OR REPLACE FUNCTION build_product_search_text(target_product_id text)
RETURNS TABLE (
  is_active boolean,
  product_code text,
  product_name text,
  product_description text,
  category_name text,
  brand_name text,
  alias_text text,
  oem_text text,
  keyword_text text,
  car_brand_text text,
  car_model_text text,
  fitment_text text,
  search_text text,
  search_document tsvector,
  stock integer,
  product_created_at timestamptz
)
LANGUAGE sql
AS $$
  WITH alias_docs AS (
    SELECT
      pa."productId" AS product_id,
      COALESCE(string_agg(CASE WHEN pa.kind = 'ALIAS' THEN pa.alias END, ' '), '') AS alias_text,
      COALESCE(string_agg(CASE WHEN pa.kind IN ('OEM', 'PART_NO', 'CROSS_REF') THEN pa.alias END, ' '), '') AS oem_text,
      COALESCE(string_agg(CASE WHEN pa.kind IN ('KEYWORD', 'MISSPELL', 'EN', 'TH') THEN pa.alias END, ' '), '') AS keyword_text
    FROM "ProductAlias" pa
    WHERE pa."productId" = target_product_id
    GROUP BY pa."productId"
  ),
  fitment_docs AS (
    SELECT
      pcm."productId" AS product_id,
      COALESCE(string_agg(DISTINCT cb.name, ' '), '') AS car_brand_text,
      COALESCE(string_agg(DISTINCT cm.name, ' '), '') AS car_model_text,
      COALESCE(
        string_agg(
          DISTINCT concat_ws(
            ' ',
            cb.name,
            cm.name,
            pcm.submodel,
            CASE
              WHEN pcm."yearStart" IS NOT NULL AND pcm."yearEnd" IS NOT NULL
                THEN pcm."yearStart"::text || '-' || pcm."yearEnd"::text
              WHEN pcm."yearStart" IS NOT NULL
                THEN pcm."yearStart"::text || '+'
              WHEN pcm."yearEnd" IS NOT NULL
                THEN '-' || pcm."yearEnd"::text
              ELSE NULL
            END,
            pcm."engineCode",
            pcm."engineSize",
            pcm.note
          ),
          ' '
        ),
        ''
      ) AS fitment_text
    FROM "ProductCarModel" pcm
    INNER JOIN "CarModel" cm ON cm.id = pcm."carModelId"
    INNER JOIN "CarBrand" cb ON cb.id = cm."carBrandId"
    WHERE pcm."productId" = target_product_id
    GROUP BY pcm."productId"
  ),
  base AS (
    SELECT
      p."isActive" AS is_active,
      p.code AS product_code,
      p.name AS product_name,
      COALESCE(p.description, '') AS product_description,
      COALESCE(c.name, '') AS category_name,
      COALESCE(pb.name, '') AS brand_name,
      COALESCE(ad.alias_text, '') AS alias_text,
      COALESCE(ad.oem_text, '') AS oem_text,
      COALESCE(ad.keyword_text, '') AS keyword_text,
      COALESCE(fd.car_brand_text, '') AS car_brand_text,
      COALESCE(fd.car_model_text, '') AS car_model_text,
      COALESCE(fd.fitment_text, '') AS fitment_text,
      p.stock AS stock,
      p."createdAt" AS product_created_at
    FROM "Product" p
    INNER JOIN "Category" c ON c.id = p."categoryId"
    LEFT JOIN "PartsBrand" pb ON pb.id = p."brandId"
    LEFT JOIN alias_docs ad ON ad.product_id = p.id
    LEFT JOIN fitment_docs fd ON fd.product_id = p.id
    WHERE p.id = target_product_id
  )
  SELECT
    base.is_active,
    base.product_code,
    base.product_name,
    base.product_description,
    base.category_name,
    base.brand_name,
    base.alias_text,
    base.oem_text,
    base.keyword_text,
    base.car_brand_text,
    base.car_model_text,
    base.fitment_text,
    trim(concat_ws(
      ' ',
      base.product_code,
      base.product_name,
      base.product_description,
      base.category_name,
      base.brand_name,
      base.alias_text,
      base.oem_text,
      base.keyword_text,
      base.car_brand_text,
      base.car_model_text,
      base.fitment_text
    )) AS search_text,
    to_tsvector(
      'simple',
      f_unaccent(trim(concat_ws(
        ' ',
        base.product_code,
        base.product_name,
        base.product_description,
        base.category_name,
        base.brand_name,
        base.alias_text,
        base.oem_text,
        base.keyword_text,
        base.car_brand_text,
        base.car_model_text,
        base.fitment_text
      )))
    ) AS search_document,
    base.stock,
    base.product_created_at
  FROM base;
$$;

CREATE OR REPLACE FUNCTION refresh_product_search_document(target_product_id text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM product_search_documents
  WHERE product_id = target_product_id
    AND NOT EXISTS (SELECT 1 FROM "Product" p WHERE p.id = target_product_id);

  INSERT INTO product_search_documents (
    product_id,
    is_active,
    product_code,
    product_name,
    product_description,
    category_name,
    brand_name,
    alias_text,
    oem_text,
    keyword_text,
    car_brand_text,
    car_model_text,
    fitment_text,
    search_text,
    search_document,
    stock,
    product_created_at,
    updated_at
  )
  SELECT
    target_product_id,
    built.is_active,
    built.product_code,
    built.product_name,
    built.product_description,
    built.category_name,
    built.brand_name,
    built.alias_text,
    built.oem_text,
    built.keyword_text,
    built.car_brand_text,
    built.car_model_text,
    built.fitment_text,
    built.search_text,
    built.search_document,
    built.stock,
    built.product_created_at,
    now()
  FROM build_product_search_text(target_product_id) built
  ON CONFLICT (product_id) DO UPDATE SET
    is_active = EXCLUDED.is_active,
    product_code = EXCLUDED.product_code,
    product_name = EXCLUDED.product_name,
    product_description = EXCLUDED.product_description,
    category_name = EXCLUDED.category_name,
    brand_name = EXCLUDED.brand_name,
    alias_text = EXCLUDED.alias_text,
    oem_text = EXCLUDED.oem_text,
    keyword_text = EXCLUDED.keyword_text,
    car_brand_text = EXCLUDED.car_brand_text,
    car_model_text = EXCLUDED.car_model_text,
    fitment_text = EXCLUDED.fitment_text,
    search_text = EXCLUDED.search_text,
    search_document = EXCLUDED.search_document,
    stock = EXCLUDED.stock,
    product_created_at = EXCLUDED.product_created_at,
    updated_at = now();
  -- NOTE: sales_count is intentionally NOT touched here; it is owned by the
  -- popularity refresh job so per-product edits never reset it.
END;
$$;

CREATE OR REPLACE FUNCTION refresh_product_search_documents_for_products(target_product_ids text[])
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  target_product_id text;
BEGIN
  IF target_product_ids IS NULL OR array_length(target_product_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  FOREACH target_product_id IN ARRAY target_product_ids LOOP
    PERFORM refresh_product_search_document(target_product_id);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_document()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM product_search_documents WHERE product_id = OLD.id;
    RETURN OLD;
  END IF;

  -- build_product_search_text reads these Product columns: id, isActive, code,
  -- name, description, categoryId, brandId, stock and createdAt. When none but
  -- stock changed (every sale, purchase, return and stock adjustment), the full
  -- refresh would rewrite each other column with the value it already holds and
  -- set updated_at = now(), so write exactly stock and updated_at. Without a
  -- document row yet, fall through to the full refresh, which inserts it.
  IF TG_OP = 'UPDATE'
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW."isActive" IS NOT DISTINCT FROM OLD."isActive"
     AND NEW.code IS NOT DISTINCT FROM OLD.code
     AND NEW.name IS NOT DISTINCT FROM OLD.name
     AND NEW.description IS NOT DISTINCT FROM OLD.description
     AND NEW."categoryId" IS NOT DISTINCT FROM OLD."categoryId"
     AND NEW."brandId" IS NOT DISTINCT FROM OLD."brandId"
     AND NEW."createdAt" IS NOT DISTINCT FROM OLD."createdAt"
  THEN
    UPDATE product_search_documents
    SET stock = NEW.stock,
        updated_at = now()
    WHERE product_id = NEW.id;
    IF FOUND THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM refresh_product_search_document(NEW.id);
  RETURN NEW;
END;
$$;

-- Statement-level: one refresh per affected product per statement. An UPDATE
-- refreshes the product before and after the change, so a row moved to another
-- product also refreshes the product it left.
CREATE OR REPLACE FUNCTION trg_refresh_product_search_alias()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT DISTINCT changed."productId" FROM product_search_new_rows changed
    ));
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT changed."productId" FROM product_search_new_rows changed
      UNION
      SELECT changed."productId" FROM product_search_old_rows changed
    ));
  ELSE
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT DISTINCT changed."productId" FROM product_search_old_rows changed
    ));
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_fitment()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT DISTINCT changed."productId" FROM product_search_new_rows changed
    ));
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT changed."productId" FROM product_search_new_rows changed
      UNION
      SELECT changed."productId" FROM product_search_old_rows changed
    ));
  ELSE
    PERFORM refresh_product_search_documents_for_products(ARRAY(
      SELECT DISTINCT changed."productId" FROM product_search_old_rows changed
    ));
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_category()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_product_search_documents_for_products(
    ARRAY(
      SELECT p.id
      FROM "Product" p
      WHERE p."categoryId" = COALESCE(NEW.id, OLD.id)
    )
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_parts_brand()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_product_search_documents_for_products(
    ARRAY(
      SELECT p.id
      FROM "Product" p
      WHERE p."brandId" = COALESCE(NEW.id, OLD.id)
    )
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_car_model()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_product_search_documents_for_products(
    ARRAY(
      SELECT pcm."productId"
      FROM "ProductCarModel" pcm
      WHERE pcm."carModelId" = COALESCE(NEW.id, OLD.id)
    )
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION trg_refresh_product_search_car_brand()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_product_search_documents_for_products(
    ARRAY(
      SELECT DISTINCT pcm."productId"
      FROM "ProductCarModel" pcm
      INNER JOIN "CarModel" cm ON cm.id = pcm."carModelId"
      WHERE cm."carBrandId" = COALESCE(NEW.id, OLD.id)
    )
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS product_search_document_refresh_on_product ON "Product";
CREATE TRIGGER product_search_document_refresh_on_product
AFTER INSERT OR UPDATE OR DELETE ON "Product"
FOR EACH ROW
EXECUTE FUNCTION trg_refresh_product_search_document();

-- D1 (2026-11-12): statement-level with transition tables (see the functions above).
-- Transition tables allow one event per trigger, hence three triggers per table.
-- The function + trigger SQL is byte-identical to
-- prisma/migrations/20261112_review_round3/triggers/01-search-document-triggers.sql.
DROP TRIGGER IF EXISTS product_search_document_refresh_on_alias ON "ProductAlias";
DROP TRIGGER IF EXISTS product_search_document_refresh_on_alias_insert ON "ProductAlias";
CREATE TRIGGER product_search_document_refresh_on_alias_insert
AFTER INSERT ON "ProductAlias"
REFERENCING NEW TABLE AS product_search_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_alias();
DROP TRIGGER IF EXISTS product_search_document_refresh_on_alias_update ON "ProductAlias";
CREATE TRIGGER product_search_document_refresh_on_alias_update
AFTER UPDATE ON "ProductAlias"
REFERENCING OLD TABLE AS product_search_old_rows NEW TABLE AS product_search_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_alias();
DROP TRIGGER IF EXISTS product_search_document_refresh_on_alias_delete ON "ProductAlias";
CREATE TRIGGER product_search_document_refresh_on_alias_delete
AFTER DELETE ON "ProductAlias"
REFERENCING OLD TABLE AS product_search_old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_alias();

DROP TRIGGER IF EXISTS product_search_document_refresh_on_fitment ON "ProductCarModel";
DROP TRIGGER IF EXISTS product_search_document_refresh_on_fitment_insert ON "ProductCarModel";
CREATE TRIGGER product_search_document_refresh_on_fitment_insert
AFTER INSERT ON "ProductCarModel"
REFERENCING NEW TABLE AS product_search_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_fitment();
DROP TRIGGER IF EXISTS product_search_document_refresh_on_fitment_update ON "ProductCarModel";
CREATE TRIGGER product_search_document_refresh_on_fitment_update
AFTER UPDATE ON "ProductCarModel"
REFERENCING OLD TABLE AS product_search_old_rows NEW TABLE AS product_search_new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_fitment();
DROP TRIGGER IF EXISTS product_search_document_refresh_on_fitment_delete ON "ProductCarModel";
CREATE TRIGGER product_search_document_refresh_on_fitment_delete
AFTER DELETE ON "ProductCarModel"
REFERENCING OLD TABLE AS product_search_old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION trg_refresh_product_search_fitment();

DROP TRIGGER IF EXISTS product_search_document_refresh_on_category ON "Category";
CREATE TRIGGER product_search_document_refresh_on_category
AFTER UPDATE ON "Category"
FOR EACH ROW
EXECUTE FUNCTION trg_refresh_product_search_category();

DROP TRIGGER IF EXISTS product_search_document_refresh_on_parts_brand ON "PartsBrand";
CREATE TRIGGER product_search_document_refresh_on_parts_brand
AFTER UPDATE ON "PartsBrand"
FOR EACH ROW
EXECUTE FUNCTION trg_refresh_product_search_parts_brand();

DROP TRIGGER IF EXISTS product_search_document_refresh_on_car_model ON "CarModel";
CREATE TRIGGER product_search_document_refresh_on_car_model
AFTER UPDATE ON "CarModel"
FOR EACH ROW
EXECUTE FUNCTION trg_refresh_product_search_car_model();

DROP TRIGGER IF EXISTS product_search_document_refresh_on_car_brand ON "CarBrand";
CREATE TRIGGER product_search_document_refresh_on_car_brand
AFTER UPDATE ON "CarBrand"
FOR EACH ROW
EXECUTE FUNCTION trg_refresh_product_search_car_brand();

-- Phase B mini-step: zero-downtime batch rebuild (no TRUNCATE)
-- Removes only orphan rows; upserts active products in batches of BATCH_SIZE.
DELETE FROM product_search_documents
WHERE product_id NOT IN (SELECT id FROM "Product");

DO $rebuild$
DECLARE
  BATCH_SIZE CONSTANT INT := 500;
  last_id TEXT := '';
  processed INT;
BEGIN
  LOOP
    WITH next_batch AS (
      SELECT p.id
      FROM "Product" p
      WHERE p.id > last_id
      ORDER BY p.id
      LIMIT BATCH_SIZE
    ),
    inserted AS (
      INSERT INTO product_search_documents (
        product_id,
        is_active,
        product_code,
        product_name,
        product_description,
        category_name,
        brand_name,
        alias_text,
        oem_text,
        keyword_text,
        car_brand_text,
        car_model_text,
        fitment_text,
        search_text,
        search_document,
        stock,
        product_created_at,
        updated_at
      )
      SELECT
        nb.id,
        built.is_active,
        built.product_code,
        built.product_name,
        built.product_description,
        built.category_name,
        built.brand_name,
        built.alias_text,
        built.oem_text,
        built.keyword_text,
        built.car_brand_text,
        built.car_model_text,
        built.fitment_text,
        built.search_text,
        built.search_document,
        built.stock,
        built.product_created_at,
        now()
      FROM next_batch nb
      INNER JOIN LATERAL build_product_search_text(nb.id) built ON TRUE
      ON CONFLICT (product_id) DO UPDATE SET
        is_active = EXCLUDED.is_active,
        product_code = EXCLUDED.product_code,
        product_name = EXCLUDED.product_name,
        product_description = EXCLUDED.product_description,
        category_name = EXCLUDED.category_name,
        brand_name = EXCLUDED.brand_name,
        alias_text = EXCLUDED.alias_text,
        oem_text = EXCLUDED.oem_text,
        keyword_text = EXCLUDED.keyword_text,
        car_brand_text = EXCLUDED.car_brand_text,
        car_model_text = EXCLUDED.car_model_text,
        fitment_text = EXCLUDED.fitment_text,
        search_text = EXCLUDED.search_text,
        search_document = EXCLUDED.search_document,
        stock = EXCLUDED.stock,
        product_created_at = EXCLUDED.product_created_at,
        updated_at = now()
      RETURNING product_id
    )
    SELECT COUNT(*), COALESCE(MAX(product_id), last_id)
      INTO processed, last_id
    FROM inserted;

    EXIT WHEN processed = 0;
    RAISE NOTICE 'product_search_documents: processed batch up to id=%, count=%', last_id, processed;
  END LOOP;
END
$rebuild$;
`;

async function main() {
  const pool = new Pool({
    ...databaseConnection(connectionString),
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });

  try {
    await pool.query(setupSql);
    const { rows } = await pool.query<{ doc_total: string; product_total: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM product_search_documents) AS doc_total,
         (SELECT COUNT(*)::text FROM "Product") AS product_total`,
    );
    const docTotal = rows[0]?.doc_total ?? "0";
    const productTotal = rows[0]?.product_total ?? "0";
    if (docTotal !== productTotal) {
      console.warn(
        `Search V2 setup WARNING: docs=${docTotal} but products=${productTotal} — counts do not match.`,
      );
    }
    console.log(
      `Search V2 setup complete. Indexed products: ${docTotal} (of ${productTotal})`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Search V2 setup failed.");
  console.error(error);
  process.exitCode = 1;
});
