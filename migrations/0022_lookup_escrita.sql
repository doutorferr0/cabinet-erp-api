-- ============================================================================
-- 0022 — as listas de apoio passam a ser ESCRITAS pela tela
-- ============================================================================
--
-- Todo combo do legado tem `+...` (incluir na hora). Enquanto `catalog_lookups`
-- só era lida, cadastrar produto ou cliente novo parava no primeiro combo vazio:
-- a lista de apoio só nascia por seed. Esta migração abre a tabela para a
-- escrita da tela — e o que ela faz é sobretudo GUARDAR essa abertura.
--
-- Sem `CREATE TABLE` nenhuma: `catalog_lookups` é da `0001`. Por isso não há
-- bloco de procedência aqui — `scripts/verificar-procedencia.mjs` cobra
-- `fonte:`/`tomado:`/`divergido:` de tabela NOVA, e a origem desta (ADR-011,
-- opção B) está gravada onde ela nasceu.
--
-- Tabela GLOBAL, sem `tenant_id` e sem RLS, e continua assim: marca, setor e
-- categoria de cliente são do grupo, como `employees` e `products` desde a
-- `0005`. Logo nada aqui mexe em política, `FORCE` ou `TABELAS_POR_EMPRESA` — e
-- o piso da prova negativa não muda, porque não há linha a recortar.
--
-- O `GRANT` também não aparece: `catalog_lookups` já recebeu
-- `SELECT, INSERT, UPDATE, DELETE` para `cabinet_app` na `0002`, quando a
-- escrita ainda não existia no contrato. Repetir aqui daria a impressão de que a
-- permissão é desta migração.

-- -------------------------------------------------- `code` vira opcional ----

-- `code` é o código do LEGADO (`uq_catalog_lookups_kind_code` desde a `0001`), e
-- lookup criada pela tela não tem um: ninguém vai digitar "MULLER" no `+...` de
-- um combo, e inventar um código a partir do nome fabricaria dado que finge vir
-- da migração do legado. Fica nulo, e o único (kind, code) segue valendo para
-- quem TEM código — no Postgres, nulos não conflitam entre si, então N linhas
-- novas convivem sem afrouxar a garantia das antigas.
--
-- Não há `DEFAULT`: default aqui seria o mesmo código repetido em toda linha
-- nova, e aí o único da `0001` reprovaria a segunda inclusão com uma mensagem
-- sobre uma coluna que a tela nem mostra.
ALTER TABLE catalog_lookups ALTER COLUMN code DROP NOT NULL;

-- ------------------------------------------- o nome é único DENTRO do kind ----

-- A guarda que a escrita exige, e ela é do BANCO porque conferência só no
-- código perde a corrida: duas inclusões simultâneas do mesmo "Alumini" passam
-- as duas pelo `SELECT` antes de qualquer uma gravar. O 409 do handler é a
-- mensagem boa; este índice é o que torna a promessa verdadeira.
--
-- `sem_acento(name)` (a função IMMUTABLE da `0004`, com `search_path` fixado) e
-- não `name` cru: quem inclui compara com o olho, e "Müller" ao lado de "Muller"
-- é a lista duplicada que o operador não consegue distinguir no combo. É a MESMA
-- normalização da busca `q` — se fossem duas, procurar acharia uma lista que
-- incluir jurava não existir.
--
-- Parcial, `WHERE active`: lookup desativada é histórico, e histórico não pode
-- barrar o nome. Aposentar "Alumini" e cadastrar "Alumini" de novo é operação
-- legítima — o pedido antigo continua apontando para a linha velha, que ninguém
-- reescreveu. A consequência que a aplicação tem de espelhar: REATIVAR uma linha
-- cujo nome já está em uso por outra ativa é conflito, e o índice recusa.
CREATE UNIQUE INDEX uq_catalog_lookups_kind_nome
  ON catalog_lookups (kind, sem_acento(name))
  WHERE active;
