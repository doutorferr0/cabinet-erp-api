#!/bin/bash
# Equivalente de produção do scripts/preparar-banco.sql: mesmos papéis, senha via
# ambiente em vez de literal de desenvolvimento. Roda UMA vez, na criação do
# volume do Postgres. As senhas não podem conter aspa simples.
set -euo pipefail

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<-SQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_owner') THEN
      CREATE ROLE cabinet_owner LOGIN PASSWORD '${CABINET_OWNER_PASSWORD}'
        NOSUPERUSER NOBYPASSRLS CREATEROLE;
    END IF;

    -- QUARTA identidade, e a única que enxerga as linhas de TODAS as empresas.
    -- Sem BYPASSRLS o pg_dump é filtrado pelas políticas e devolve um dump
    -- VAZIO com código de saída 0 — medido, ver o cabeçalho de backup.sh.
    -- FORCE RLS submete até o dono da tabela, então cabinet_owner também não
    -- serve. pg_read_all_data dá SELECT em tudo e escrita em NADA: é a
    -- credencial mínima de um backup, e é por isso que não é o superusuário.
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_backup') THEN
      CREATE ROLE cabinet_backup LOGIN PASSWORD '${CABINET_BACKUP_PASSWORD}'
        NOSUPERUSER BYPASSRLS;
    END IF;
  END
  \$\$;

  GRANT pg_read_all_data TO cabinet_backup;
  GRANT CREATE, USAGE ON SCHEMA public TO cabinet_owner;

  -- Objeto do BANCO, exige superusuário — único lugar onde ele aparece.
  CREATE EXTENSION IF NOT EXISTS unaccent;
SQL
