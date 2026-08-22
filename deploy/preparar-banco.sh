#!/bin/bash
# Equivalente de produção do scripts/preparar-banco.sql: mesmo papel, senha via
# ambiente em vez de literal de desenvolvimento. Roda UMA vez, na criação do
# volume do Postgres. CABINET_OWNER_PASSWORD não pode conter aspa simples.
set -euo pipefail

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<-SQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_owner') THEN
      CREATE ROLE cabinet_owner LOGIN PASSWORD '${CABINET_OWNER_PASSWORD}'
        NOSUPERUSER NOBYPASSRLS CREATEROLE;
    END IF;
  END
  \$\$;

  GRANT CREATE, USAGE ON SCHEMA public TO cabinet_owner;

  -- Objeto do BANCO, exige superusuário — único lugar onde ele aparece.
  CREATE EXTENSION IF NOT EXISTS unaccent;
SQL
