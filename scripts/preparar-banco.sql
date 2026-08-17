-- Passo de superusuário, roda UMA vez por banco. É o único lugar do repositório
-- onde uma credencial de superusuário aparece — depois dele, nem a migração nem a
-- aplicação precisam de uma.
--
-- Ele existe para que o DONO das tabelas não seja superusuário. Superusuário
-- ignora RLS sempre, e `FORCE ROW LEVEL SECURITY` não o alcança: se as tabelas
-- nascessem sob um superusuário, o teste de isolamento que roda como dono
-- passaria contra um banco sem trava nenhuma. É a armadilha nº1 documentada em
-- `notas-bakeoff.md` do repo de referência.
--
-- Senha aqui é de DESENVOLVIMENTO. Em produção o papel é criado pelo provisionamento,
-- com segredo que nunca entra no git.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_owner') THEN
    -- CREATEROLE porque é a migração que cria o papel de runtime `cabinet_app`
    -- (ver `migrations/0002_rls_multiempresa.sql`). NOSUPERUSER e NOBYPASSRLS são
    -- o ponto inteiro deste arquivo.
    CREATE ROLE cabinet_owner LOGIN PASSWORD 'cabinet_owner' NOSUPERUSER NOBYPASSRLS CREATEROLE;
  END IF;
END
$$;

GRANT CREATE, USAGE ON SCHEMA public TO cabinet_owner;

-- Extensão é objeto do BANCO, não do schema: criá-la exige privilégio que o dono
-- do schema não tem (`permission denied to create extension`, medido). Fica aqui,
-- no único passo de superusuário, e não numa migração — dar `CREATE ON DATABASE`
-- ao papel de migração para caber lá seria alargar privilégio por conveniência.
--
-- `unaccent` é o que faz `iLike` do contrato comparar "ignorando caixa e acento":
-- sem ele, procurar `lumin` não acha `Luminária`. A migração que depende disto
-- (`0004_parceiros.sql`) FALHA ALTO se este passo não tiver rodado — o corpo de
-- `sem_acento()` é validado na criação.
CREATE EXTENSION IF NOT EXISTS unaccent;
