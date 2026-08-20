-- A OBRA do cliente — o lugar onde o móvel vai ser instalado.
--
-- ## Por que este arquivo já nasceu com DOIS números
--
-- Ele entrou na `main` como `0026_obra_do_cliente.sql` (PR #48) e foi renumerado
-- para `0027` horas depois. Não é capricho: `0026_parceiro_enderecos.sql` (PR
-- #47) mergeou quatro minutos ANTES, com o mesmo número, e nada reprovou —
-- `migrar.ts` chaveia `schema_migrations` pelo NOME COMPLETO do arquivo, então
-- dois `0026_*` são duas linhas distintas e as duas aplicam.
--
-- O dano seria depois: com a numeração repetida, a ordem relativa passa a
-- depender do resto do nome, e um `0026_x.sql` futuro entraria ANTES destes dois
-- num banco novo e DEPOIS deles num banco que já migrou. É o "banco de um dev com
-- a trava e o do outro sem" que o cabeçalho de `migrar.ts` existe para impedir.
--
-- Renumerou quem mergeou por ÚLTIMO — regra de merge serial. `0024` continua
-- vago de propósito (reserva consumida, como `0006` e `0011`-`0013`): reprovar
-- buraco obrigaria a renumerar migração já aplicada, que é o pecado que o sha256
-- pega. A guarda que passa a reprovar número REPETIDO é `tests/migracoes.test.ts`
-- (issue #46).
--
-- **Banco de dev que já aplicou o nome antigo** não vai reconhecer o novo e
-- tentaria recriar a tabela. O conserto é uma linha, antes do próximo `migrate`:
--   UPDATE schema_migrations SET versao = '0027_obra_do_cliente.sql'
--    WHERE versao = '0026_obra_do_cliente.sql';
-- O sha256 não muda, porque o conteúdo abaixo é o mesmo.
--
-- É pré-requisito do orçamento no legado (`Venda.Obr_codigo`), e a tela agrupa o
-- corpo do documento por ambiente DA OBRA. Sem ela, "APARTAMENTO IBIRAPUERA" e
-- "CASA ALPHAVILLE" do mesmo cliente viram dois orçamentos que ninguém consegue
-- distinguir seis meses depois.
--
-- ## A camada, e por que ela é EMPRESA (a decisão não foi minha)
--
-- Está escrita no contrato, em `WorkDto.description`, e foi MEDIDA no dump do
-- legado: `Obras` (9.454 linhas) **tem `Emp_codigo`**, e a `Venda` que a
-- referencia é da empresa. Contato (52 linhas) não tem, e por isso ficou na
-- organização, na `0025`. Duas tabelas do mesmo bloco, camadas diferentes, e a
-- evidência é a mesma coluna do legado.
--
-- Consequência direta: esta tabela nasce com o pacote completo — PK composta
-- `(tenant_id, id)`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, as quatro políticas,
-- `GRANT` ao `cabinet_app`, índice com `tenant_id` na frente, entrada em
-- `src/core/tenancy/tabelas.ts` e caso próprio na bateria de isolamento. **O piso
-- da prova negativa CRESCE por causa dela**, e os números novos estão medidos e
-- declarados em `scripts/prova-negativa.mjs` no mesmo commit.
--
-- ## A FK para o cliente é SIMPLES, e isso não é esquecimento
--
-- `customer_id` aponta para `partners`, que é cadastro da ORGANIZAÇÃO e não tem
-- `tenant_id` — não há coluna de empresa do outro lado para levar junto. A regra
-- da FK composta vale entre tabelas COM `tenant_id` (é o que impede o item da
-- empresa A pender do orçamento da B, na `0007`). Quem garante que a obra é de um
-- cliente que ESTA empresa enxerga é o handler, conferindo `partner_tenant`
-- recortado pela política — o contrato reserva **404** para o cliente que não
-- está lá.

-- fonte: propria — tabela `Obras` do legado Softlux (`Obr_*`, 9.454 linhas, com `Emp_codigo`), comparativo de Cadastros bloco 2 (Cowork, 2026-08-20)
-- tomado: nenhum
-- divergido: `WorkEffort` do OFBiz (já usado em `projects`/`plan_phases`, NOTICE) não serve aqui — lá o registro é o ESFORÇO, com datas, progresso e recursão de pai; obra aqui é o LOCAL do cliente, sem prazo e sem hierarquia, e o esforço de executá-la é o Planner, que já existe e aponta para outro lugar
CREATE TABLE works (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- O dono da obra. `NOT NULL` porque o contrato o exige: obra sem cliente é
  -- endereço solto, e o orçamento chega nela partindo do cliente.
  --
  -- Sem `ON DELETE`: apagar um parceiro que tem obra é recusado pelo banco, não
  -- convertido em nulo silencioso. É o mesmo desenho de `category_id` na `0023`.
  customer_id           uuid         NOT NULL REFERENCES partners (id),
  -- Como o operador chama a obra (`Obr_Descricao`). É por ela que a obra é
  -- escolhida no orçamento, então vazia não pode: o `CHECK` é a rede embaixo do
  -- 400 do handler, para o caso de alguém gravar por fora.
  description           varchar(200) NOT NULL,
  -- `Obr_tipoObra`: residencial, comercial, corporativa. TEXTO e não
  -- `catalog_lookups`, por decisão escrita no contrato: o legado guarda string
  -- livre de 11 caracteres e a extração não fixou o vocabulário. Vira lookup no
  -- dia em que a lista for conhecida, e o campo não muda de nome quando isso
  -- acontecer.
  work_type             varchar(60),
  -- O endereço ACHATADO, com os mesmos nomes e tamanhos da `0021`. O contrato
  -- reusa `PartnerAddress` de propósito — um `WorkAddress` idêntico seria a
  -- segunda definição da mesma coisa, divergindo na primeira mudança. Aqui vale
  -- o mesmo: divergir no tamanho faria a migração do legado truncar de um lado e
  -- não do outro.
  address_zip_code      varchar(9),
  address_street        varchar(160),
  -- Número é TEXTO: `s/n` e `120-A` são endereço tanto quanto `120`.
  address_number        varchar(20),
  address_complement    varchar(80),
  address_district      varchar(80),
  address_city          varchar(80),
  address_state         varchar(2),
  -- Desativação lógica. Obra terminada não some: os orçamentos dela continuam
  -- apontando para cá, e obra apagada deixaria documento órfão.
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_works PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_works_description_nao_vazia CHECK (length(btrim(description)) > 0)
);

-- O recorte que a tela faz: "as obras DESTE cliente". É por `filters` que ela
-- pede — o contrato publica `customerId` na whitelist, e é por isso que não
-- existe caminho aninhado em parceiro.
--
-- Só este índice, e a ausência dos outros é decisão: `description` é a ordem
-- padrão da listagem e está na whitelist, mas são 9.454 obras no legado INTEIRO,
-- espalhadas por empresa — ordenar isso em memória é barato, e índice para
-- consulta que ninguém mediu é custo de escrita sem leitor. Entra quando houver
-- volume que o justifique.
CREATE INDEX ix_works_cliente ON works (tenant_id, customer_id);

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON works TO cabinet_app;

ALTER TABLE works ENABLE ROW LEVEL SECURITY;
ALTER TABLE works FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007, 0009 e 0020, repetidas e não fatoradas: migração é foto do schema num
-- instante do tempo, e uma função compartilhada faria as anteriores mudarem de
-- significado quando esta mudasse.
--
-- Negar por OMISSÃO é o ponto do `NULLIF`: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois do NULLIF porque GUC vazio não é uuid.
CREATE POLICY works_sel ON works FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY works_ins ON works FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY works_upd ON works FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY works_del ON works FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
