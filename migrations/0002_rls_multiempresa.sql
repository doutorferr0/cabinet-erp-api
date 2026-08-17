-- RLS: multiempresa imposta pelo BANCO.
--
-- A migração anterior deu a metade estrutural (chave composta). Esta dá a metade
-- que recorta a leitura, e ela só vale se TRÊS coisas acontecerem juntas:
--
--   1. `ENABLE` + `FORCE ROW LEVEL SECURITY`. `ENABLE` sozinho não basta: o DONO da
--      tabela ignora a política por padrão. `FORCE` é o que a faz valer para ele.
--   2. Um papel de runtime que NÃO é dono e NÃO tem `BYPASSRLS`. Superusuário
--      ignora sempre, e `FORCE` não o alcança — por isso `scripts/preparar-banco.sql`
--      cria um dono que também não é superusuário.
--   3. Política negando por omissão. Conexão que não declarou empresa lê ZERO
--      linhas — nunca todas.
--
-- Faltando qualquer uma, o RLS é decorativo e os testes de isolamento passam
-- contra um banco sem trava. É o que a prova negativa (`pnpm test:prova-negativa`)
-- existe para demonstrar, desligando cada uma delas de propósito.

-- ------------------------------------------------- papel de runtime da app ----

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_app') THEN
    -- NOLOGIN: é papel de GRUPO. Quem loga (dev, teste, produção) é um usuário
    -- concedido a ele, com senha que nunca entra no repositório.
    CREATE ROLE cabinet_app NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO cabinet_app;

DO $$
DECLARE
  tabela text;
BEGIN
  -- Só DML, para todas. Nada de OWNER, nada de DDL: um papel que pudesse
  -- `ALTER TABLE` poderia desligar a própria política que o prende.
  FOREACH tabela IN ARRAY ARRAY[
    'tenants', 'employees', 'catalog_lookups',
    'employee_company', 'products', 'product_variants', 'product_tenant'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO cabinet_app', tabela);
  END LOOP;
END
$$;

-- `audit_log` é o caso à parte: SELECT e INSERT, nunca UPDATE nem DELETE. É isto
-- que faz "append-only" ser garantia do banco e não promessa do código — nem um
-- bug da aplicação, nem uma credencial de runtime vazada apagam o rastro.
GRANT SELECT, INSERT ON audit_log TO cabinet_app;

-- ------------------------------------------------------ política por tabela ----

DO $$
DECLARE
  tabela text;
  -- O `NULLIF` não é zelo. Sem ele, uma conexão de pool que ainda não recebeu a
  -- empresa tentaria converter string vazia para uuid e ESTOURARIA — a listagem
  -- devolveria 500 em vez de vazio, de forma intermitente e difícil de reproduzir.
  -- Com ele o predicado dá NULL, nada casa, e a consulta volta vazia.
  --
  -- Predicado SIMPLES, sem função embrulhando: é o que o planejador empurra para
  -- o index scan. Lógica dentro da política roda por linha e vira seq scan.
  predicado constant text :=
    'tenant_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid';
BEGIN
  FOREACH tabela IN ARRAY ARRAY[
    'employee_company', 'products', 'product_variants', 'product_tenant', 'audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tabela);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tabela);

    -- Quatro políticas, uma por comando. Uma única `FOR ALL` seria mais curta e
    -- esconderia a assimetria que importa: SELECT e DELETE filtram o que já
    -- existe (`USING`), INSERT valida o que está entrando (`WITH CHECK`), e
    -- UPDATE precisa dos dois — sem o `WITH CHECK` dá para MOVER uma linha para
    -- outra empresa.
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR SELECT USING (%s)', tabela || '_sel', tabela, predicado);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR INSERT WITH CHECK (%s)', tabela || '_ins', tabela, predicado);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR UPDATE USING (%s) WITH CHECK (%s)',
      tabela || '_upd', tabela, predicado, predicado);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR DELETE USING (%s)', tabela || '_del', tabela, predicado);
  END LOOP;
END
$$;
