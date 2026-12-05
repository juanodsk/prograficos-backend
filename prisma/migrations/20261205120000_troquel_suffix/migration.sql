-- Sufijo opcional (A/B/C/D) para distinguir dos troqueles de un mismo producto
-- (ej: M93A y M93B). null = sin sufijo.
ALTER TABLE "troqueles" ADD COLUMN "suffix" VARCHAR(1);

-- La unicidad pasa de (size, code) a (size, code, suffix), para que M93A y M93B
-- convivan. NULLS NOT DISTINCT (Postgres 15+) asegura que dos troqueles "sin
-- sufijo" del mismo size+code sigan colisionando (un solo M93 sin sufijo).
-- Se mantiene parcial (WHERE deleted_at IS NULL) para que el soft delete libere
-- el código y pueda reutilizarse.
DROP INDEX "troqueles_size_code_active_key";

CREATE UNIQUE INDEX "troqueles_size_code_suffix_active_key"
  ON "troqueles" ("size", "code", "suffix") NULLS NOT DISTINCT
  WHERE "deleted_at" IS NULL;
