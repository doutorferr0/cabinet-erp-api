-- A tesouraria: ONDE o dinheiro fica, e o que acontece com ele.
--
-- Trilho G7, issue api#112 (`comparativo-softlux/05-financeiro.md` #6-#9 e
-- #15-#16). Uma migração só, e não o par `0040`/`0041` da PR #126: aquele par foi
-- escrito contra a `main` de 2026-08-22 (que parava na `0035`) e ficou `DIRTY` em
-- sete arquivos. Esta é a mesma modelagem trazida para a `main` de hoje, com o
-- que a main ganhou no meio do caminho DESCONTADO e quatro defeitos corrigidos.
--
-- ## O que a `main` já dá, e que portanto NÃO se cria aqui
--
-- A `0058` (listas de apoio com dado próprio) trouxe DUAS peças que este trilho
-- pretendia criar sozinho, e as duas dela são melhor medidas que as minhas:
--
--   `banks`        — global, `code varchar(8)` SEM `CHECK` de três dígitos. A
--                    versão da #126 travava em `^[0-9]{3}$`, e isso recusaria
--                    linha real: o dump tem operação em Portugal (`For_NIB`,
--                    `For_BicSwift`), onde o banco não tem código COMPE. A trava
--                    mais apertada teria quebrado a carga do legado.
--   `cost_centers` — POR EMPRESA, com o pacote de RLS completo. A #126
--                    classificava o movimento por `catalog_lookups` (kind
--                    `CENTRO_CUSTO`), e a issue #112 já declarava essa duplicação
--                    como dívida a pagar depois. Ela não chega a existir aqui:
--                    `cash_movements.cost_center_id` nasce com FK **COMPOSTA**
--                    para a tabela de verdade.
--
-- ## A metade da dívida que CONTINUA aberta, e o motivo mudou
--
-- `chart_account_id` segue em `catalog_lookups` (kind `PLANO_CONTA`). O G6
-- (`0070`/`0071`) mergeou enquanto esta migração esperava o CI, então
-- `chart_of_accounts` **existe** na `main` — e mesmo assim não dá para apontar
-- para ela daqui: migração roda em ORDEM NUMÉRICA, e a `0065` roda ANTES da
-- `0070`. Tentar foi medido: `relation "chart_of_accounts" does not exist`.
--
-- Migração não referencia o futuro. O conserto é uma migração POSTERIOR à `0070`
-- repointando a coluna e removendo o kind — um `ALTER`, e o custo de esperar
-- continua sendo zero.
--
-- ## Nenhuma rota nasce aqui, e isso é medido, não atraso
--
-- O `contracts/openapi-v1.json` não declara um único caminho de tesouraria —
-- nada casa `financ|cash|bank|treasur|payab|receiv|transfer|reconcil`. Rota fora
-- do contrato não existe, e o glue responde 501 para operação sem handler. O que
-- entra é exatamente o que o contrato NÃO decide: tabela, invariante e regra. A
-- forma da resposta HTTP é a FASE A, no `cabinet-erp-web`.
--
-- ## As duas invariantes que este módulo existe para garantir
--
--   1. **Transferência é um PAR, e par não tem metade.** Sai de um lado, entra no
--      outro, nas quatro direções. Um lançamento gravado sem o outro é dinheiro
--      inventado ou dinheiro sumido, e nenhum dos dois aparece para quem lançou:
--      aparece semanas depois, na conciliação que não fecha por um valor exato.
--   2. **Período fechado não recebe lançamento retroativo.** Fechar é declarar
--      "estas contas já foram conferidas até este dia". Lançamento entrando atrás
--      dessa data faz o relatório de ontem e o de hoje discordarem sobre o mesmo
--      passado, e quem descobre é o contador, não o sistema.
--
-- As duas são garantidas pelo BANCO, não só pelo código que chama. A transação da
-- borda já desfaz tudo quando o segundo INSERT estoura — é o caminho normal, e
-- funciona. O que ela NÃO cobre é o caminho que ainda não existe: importação,
-- carga do legado, o handler que amanhã alguém escreve sem envolver os dois
-- lados. Garantia que mora só no chamador vale até o próximo chamador.

-- ----------------------------------------------------------- a agência ------

-- fonte: propria — agência é dado do BANCO (número e dígito), e nenhuma das quatro fontes de referência modela rede bancária brasileira
-- tomado: nenhum
-- divergido: nenhum
--
-- Global, como o `banks` da `0058` de que ela pende: a agência 1234 do Bradesco é
-- a mesma para todo mundo. O que é da empresa é a CONTA que ela mantém lá — e por
-- isso esta tabela não entra em `TABELAS_POR_EMPRESA` nem ganha RLS. O que
-- recorta aqui é que não há o que recortar.
--
-- `digit` separado de `number` porque é assim que ele viaja em boleto, DOC e
-- arquivo de remessa. Juntá-los em `1234-5` obrigaria a separar de novo em todo
-- lugar que fala com banco, e é exatamente onde o dígito se perde.
CREATE TABLE bank_branches (
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  bank_id    uuid         NOT NULL REFERENCES banks (id),
  number     varchar(10)  NOT NULL,
  digit      varchar(2),
  name       varchar(120) NOT NULL,
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_bank_branches PRIMARY KEY (id),
  -- O número da agência é único DENTRO do banco, nunca fora dele: a 1234 do Itaú
  -- e a 1234 do Bradesco são duas agências diferentes.
  CONSTRAINT uq_bank_branches_numero UNIQUE (bank_id, number),
  CONSTRAINT ck_bank_branches_numero_nao_vazio CHECK (length(btrim(number)) > 0),
  CONSTRAINT ck_bank_branches_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

CREATE INDEX ix_bank_branches_banco ON bank_branches (bank_id);

GRANT SELECT, INSERT, UPDATE ON bank_branches TO cabinet_app;

-- ------------------------------------------------- a conta e o caixa --------

-- As duas tabelas abaixo são o par que o resto do módulo trata como uma coisa só:
-- uma CONTA DE DINHEIRO. O legado as separa (Financeiro tem "Contas Bancárias" e
-- "Caixas" em menus distintos), e o contrato do front vai decidir se elas
-- aparecem juntas ou separadas — por isso a separação física fica, e quem as une
-- é a leitura.
--
-- **Por que DUAS tabelas e não uma com coluna de tipo:** a conta bancária tem
-- agência, número e dígito, e nada disso existe em caixa; o caixa tem código
-- curto de operação, e isso não existe em banco. Uma tabela só teria metade das
-- colunas nulas em metade das linhas, e o CHECK que amarra "se é banco então
-- agência é obrigatória" seria uma condicional por coluna. O preço da escolha
-- está declarado em `cash_movements`: ele carrega DUAS chaves estrangeiras
-- exclusivas em vez de uma.

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — FinAccount (Apache-2.0)
-- tomado: a conta de dinheiro é ENTIDADE própria, com saldo de abertura e estado ativo/inativo — o movimento pende dela, e não de um código digitado no lançamento
-- divergido: sem `finAccountTypeId` — o TIPO virou tabela separada (`banks` de um lado, `cash_registers` do outro), porque conta bancária e caixa não compartilham coluna nenhuma além de nome e saldo; e sem `actualBalance`/`availableBalance` materializados, porque saldo aqui é a soma dos movimentos mais `opening_balance_cents`, e coluna de saldo é cache que precisa de quem o reconcilie — o ADR-009 já paga essa conta uma vez em `product_tenant.stock_qty`
CREATE TABLE bank_accounts (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  branch_id             uuid         NOT NULL REFERENCES bank_branches (id),
  number                varchar(20)  NOT NULL,
  digit                 varchar(2),
  name                  varchar(120) NOT NULL,
  kind                  varchar(10)  NOT NULL DEFAULT 'checking',
  -- Dinheiro em CENTAVOS, `bigint`. Float é veto no repositório inteiro, e aqui
  -- seria o pior lugar possível: saldo é soma acumulada, e erro de representação
  -- em soma acumulada não se cancela — ele cresce.
  opening_balance_cents bigint       NOT NULL DEFAULT 0,
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_bank_accounts PRIMARY KEY (tenant_id, id),
  -- A mesma conta não se cadastra duas vezes na mesma empresa. Empresas
  -- DIFERENTES do grupo podendo declarar a mesma conta é caso real (conta
  -- compartilhada entre filiais), então a trava leva o `tenant_id`.
  CONSTRAINT uq_bank_accounts_numero UNIQUE (tenant_id, branch_id, number),
  -- Vocabulário fechado, em inglês como todo enumerado do repositório
  -- (`quotes.status`, `stock_movements.source_type`). `payment` é a conta de
  -- pagamentos que banco digital oferece e que o legado trata como corrente —
  -- entra separada porque quem concilia precisa saber que ela não tem talão.
  CONSTRAINT ck_bank_accounts_kind CHECK (kind IN ('checking', 'savings', 'investment', 'payment')),
  CONSTRAINT ck_bank_accounts_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

-- `tenant_id` na frente, como manda o pacote. Serve à tela que lista as contas
-- ATIVAS da empresa, que é a leitura de toda tela de lançamento.
CREATE INDEX ix_bank_accounts_ativas ON bank_accounts (tenant_id, active, name);

-- Sem `DELETE`, pelo mesmo motivo de `stock_locations` na `0030`: conta se
-- DESATIVA, não se apaga. Apagar deixaria movimento apontando para conta que não
-- existe mais, e extrato que perde a conta deixa de ser extrato.
GRANT SELECT, INSERT, UPDATE ON bank_accounts TO cabinet_app;

ALTER TABLE bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_accounts FORCE ROW LEVEL SECURITY;

CREATE POLICY bank_accounts_sel ON bank_accounts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY bank_accounts_ins ON bank_accounts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY bank_accounts_upd ON bank_accounts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY bank_accounts_del ON bank_accounts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — FinAccount (Apache-2.0)
-- tomado: o caixa é a MESMA entidade que a conta bancária do ponto de vista do movimento — tem saldo de abertura, tem estado, e o lançamento pende dele
-- divergido: tabela PRÓPRIA em vez de `finAccountTypeId = 'CASH'` na mesma tabela; sem hierarquia de caixa, que o legado não tem; e sem `organizationPartyId`, porque aqui quem responde "de quem é este caixa" é o `tenant_id`
CREATE TABLE cash_registers (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  code                  varchar(20)  NOT NULL,
  name                  varchar(120) NOT NULL,
  opening_balance_cents bigint       NOT NULL DEFAULT 0,
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_cash_registers PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_cash_registers_code UNIQUE (tenant_id, code),
  CONSTRAINT ck_cash_registers_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

CREATE INDEX ix_cash_registers_ativos ON cash_registers (tenant_id, active, name);

GRANT SELECT, INSERT, UPDATE ON cash_registers TO cabinet_app;

ALTER TABLE cash_registers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_registers FORCE ROW LEVEL SECURITY;

CREATE POLICY cash_registers_sel ON cash_registers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_registers_ins ON cash_registers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_registers_upd ON cash_registers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_registers_del ON cash_registers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------------------- o par da transferência ---

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — FinAccountTrans (Apache-2.0)
-- tomado: a transferência é DUAS transações, uma em cada conta, e não uma linha com coluna de origem e coluna de destino — o extrato de cada conta é a leitura das transações DELA, e uma linha de dois lados apareceria torta em um dos dois extratos
-- divergido: cabeçalho PRÓPRIO amarrando o par, que o OFBiz não tem (lá as duas transações se ligam por `paymentId` compartilhado) — o cabeçalho existe para dar ao banco onde pendurar a conferência do par, e sem ele "estas duas linhas são uma transferência" seria convenção, que não é verificável
CREATE TABLE cash_transfers (
  tenant_id    uuid         NOT NULL REFERENCES tenants (id),
  id           uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- `date`, e não `timestamptz`, e esta é divergência CONSCIENTE da convenção de
  -- dado do repositório. Transferência tem DIA, não instante: ela é lançada na
  -- competência de um dia de caixa, e o fechamento compara com essa mesma
  -- grandeza. Com `timestamptz`, "o dia 31 está fechado" viraria pergunta sobre
  -- FUSO — o mesmo lançamento cairia dentro ou fora do período conforme o
  -- servidor, e a trava passaria a depender de onde o container roda.
  -- `created_at` continua `timestamptz` porque ele é instante de verdade.
  --
  -- A `main` converge nisto por três caminhos independentes: `due_date` da `0048`
  -- e `settled_on` do G6 tomaram a mesma decisão com a mesma justificativa.
  occurred_on  date         NOT NULL,
  amount_cents bigint       NOT NULL,
  description  varchar(200) NOT NULL,
  employee_id  uuid         REFERENCES employees (id),
  created_at   timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_cash_transfers PRIMARY KEY (tenant_id, id),
  -- Transferência de zero não é transferência, e de valor negativo é a mesma
  -- transferência escrita ao contrário — que é o jeito de o mesmo dinheiro
  -- aparecer duas vezes na soma, com sinais que se cancelam num relatório e não
  -- no outro.
  CONSTRAINT ck_cash_transfers_valor CHECK (amount_cents > 0)
);

CREATE INDEX ix_cash_transfers_data ON cash_transfers (tenant_id, occurred_on);

-- Sem `DELETE` e sem `UPDATE`: transferência errada se ESTORNA com outra
-- transferência, não se apaga. Apagar deixaria os dois movimentos órfãos — e,
-- pior, deixaria o extrato de uma conta consistente e o da outra não.
GRANT SELECT, INSERT ON cash_transfers TO cabinet_app;

ALTER TABLE cash_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_transfers FORCE ROW LEVEL SECURITY;

CREATE POLICY cash_transfers_sel ON cash_transfers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_transfers_ins ON cash_transfers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_transfers_upd ON cash_transfers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_transfers_del ON cash_transfers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ----------------------------------------------- o fechamento do período ----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — CustomTimePeriod (Apache-2.0)
-- tomado: o período fechado é LINHA gravada, com quem fechou e quando — e não uma flag no cadastro da conta, que só saberia dizer o estado de hoje
-- divergido: sem `periodTypeId`/`fromDate` — aqui o período é aberto à esquerda e se declara só o ÚLTIMO dia conferido (`closed_through`), porque a pergunta que a trava faz é sempre "esta data já foi fechada?", nunca "de qual período ela é"; e sem hierarquia de períodos, porque o legado fecha por data e inventar o exercício aqui seria modelar o relatório fiscal, que é outra fase
CREATE TABLE treasury_closings (
  tenant_id        uuid        NOT NULL REFERENCES tenants (id),
  id               uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- O mesmo par exclusivo de `cash_movements` — ver o CHECK lá embaixo para por
  -- que são duas colunas e não uma.
  bank_account_id  uuid,
  cash_register_id uuid,
  closed_through   date        NOT NULL,
  closed_at        timestamptz NOT NULL DEFAULT now(),
  employee_id      uuid        REFERENCES employees (id),
  CONSTRAINT pk_treasury_closings PRIMARY KEY (tenant_id, id),
  CONSTRAINT fk_treasury_closings_conta
    FOREIGN KEY (tenant_id, bank_account_id) REFERENCES bank_accounts (tenant_id, id),
  CONSTRAINT fk_treasury_closings_caixa
    FOREIGN KEY (tenant_id, cash_register_id) REFERENCES cash_registers (tenant_id, id),
  CONSTRAINT ck_treasury_closings_uma_conta
    CHECK ((bank_account_id IS NULL) <> (cash_register_id IS NULL))
);

-- A pergunta que a trava faz, e ela é feita em TODO lançamento: "qual a última
-- data fechada desta conta?". Sem estes índices ela é varredura da tabela inteira
-- a cada INSERT de movimento.
CREATE INDEX ix_treasury_closings_conta
  ON treasury_closings (tenant_id, bank_account_id, closed_through DESC)
  WHERE bank_account_id IS NOT NULL;
CREATE INDEX ix_treasury_closings_caixa
  ON treasury_closings (tenant_id, cash_register_id, closed_through DESC)
  WHERE cash_register_id IS NOT NULL;

-- **Sem `DELETE` no GRANT, e isto é dívida DECLARADA, não decisão fechada.**
-- Reabrir período é operação real em ERP e vai precisar existir; o que ainda não
-- existe é a decisão de quem pode e de como fica o rastro. Enquanto ela não vem,
-- fechar é definitivo — que é o lado seguro do erro. Quando vier, a reabertura
-- entra como LINHA nova (com `reopened_at`/`reopened_by`), nunca como DELETE
-- desta: apagar o fechamento apagaria a prova de que alguém conferiu.
GRANT SELECT, INSERT ON treasury_closings TO cabinet_app;

ALTER TABLE treasury_closings ENABLE ROW LEVEL SECURITY;
ALTER TABLE treasury_closings FORCE ROW LEVEL SECURITY;

CREATE POLICY treasury_closings_sel ON treasury_closings FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY treasury_closings_ins ON treasury_closings FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY treasury_closings_upd ON treasury_closings FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY treasury_closings_del ON treasury_closings FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------------------------------------- o movimento -----

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — FinAccountTrans (Apache-2.0)
-- tomado: o lançamento é uma linha por conta, com SENTIDO próprio (`finAccountTransTypeId` DEPOSIT/WITHDRAWAL), valor positivo e a conta a que pertence — o extrato é a leitura ordenada dessas linhas
-- divergido: valor sempre POSITIVO com `direction` à parte, em vez do sinal embutido no valor; e sem `AcctgTrans`, porque contabilidade de partidas dobradas é outra fase — aqui o lançamento carrega a classificação em duas colunas (conta contábil e centro de custo) em vez de gerar as duas pernas do débito e do crédito
CREATE TABLE cash_movements (
  tenant_id        uuid         NOT NULL REFERENCES tenants (id),
  id               uuid         NOT NULL DEFAULT gen_random_uuid(),

  -- **O par exclusivo: o movimento é de UMA conta, e ela é banco OU caixa.**
  -- Duas colunas em vez de uma porque as duas apontam para tabelas diferentes, e
  -- uma referência polimórfica aqui perderia a FK — que é justamente o que não se
  -- pode perder: movimento apontando para conta que não existe é linha de extrato
  -- sem extrato. A `0035` aceitou perder a FK em `stock_movements.source_id`
  -- porque lá o alvo é qualquer documento, presente ou futuro; aqui o alvo é
  -- fechado em dois, e dois cabem em duas colunas.
  bank_account_id  uuid,
  cash_register_id uuid,

  -- Sentido e valor separados. Guardar `-1500` para uma saída pareceria mais
  -- curto e custaria caro em toda soma: `SUM(amount_cents)` já seria o saldo, mas
  -- "quanto entrou no mês" viraria `SUM(...) FILTER (WHERE amount_cents > 0)` e o
  -- dia em que um estorno gravasse entrada negativa, ele contaria como saída. Com
  -- o sentido em coluna própria, o CHECK garante que valor é sempre grandeza e
  -- nunca direção.
  direction        varchar(3)   NOT NULL,
  amount_cents     bigint       NOT NULL,

  -- `date` pelo mesmo motivo de `cash_transfers.occurred_on`: é o dia de caixa, e
  -- é com ele que o fechamento compara.
  occurred_on      date         NOT NULL,

  -- **A classificação, e as duas pontas têm histórias diferentes.**
  --
  -- `cost_center_id` tem FK **COMPOSTA** para `cost_centers` (`0058`), a tabela
  -- por empresa de verdade. A #126 apontava `catalog_lookups` (kind
  -- `CENTRO_CUSTO`) porque a tabela não existia quando ela foi escrita, e a
  -- issue #112 carregava a duplicação como dívida. Composta, e não simples,
  -- porque as duas pontas têm `tenant_id`: sem ele na chave, o movimento da
  -- empresa A se classificaria no centro de custo da B, e o RLS **não pega
  -- isso** — ele filtra LINHA, não valida REFERÊNCIA. Caso próprio na bateria.
  --
  -- `chart_account_id` continua em `catalog_lookups` (kind `PLANO_CONTA`), com
  -- FK SIMPLES — precedente de `employee_company.sector_id` (`0014`): a lista é
  -- da ORGANIZAÇÃO e não tem `tenant_id` para levar junto. O banco garante que o
  -- id existe, e NÃO que ele é do kind certo; quem confere isso é o módulo.
  --
  -- **E aqui está o motivo, que NÃO é "o G6 não mergeou":** ele mergeou, e
  -- `chart_of_accounts` existe na `main` — na `0070`. Migração roda em ORDEM
  -- NUMÉRICA, e esta é a `0065`: ela roda ANTES, num banco onde aquela tabela
  -- ainda não existe. Referenciá-la daqui não é dívida de desenho, é erro de
  -- execução (`relation "chart_of_accounts" does not exist`, medido). Migração
  -- não referencia o futuro.
  --
  -- Fica portanto como dívida REAL, e o conserto é uma migração POSTERIOR à
  -- `0070` que repointa a coluna e remove o kind — um `ALTER`, sem risco. O
  -- alternativo seria renumerar esta migração para depois da `0070`, e o número
  -- `0065` está reservado para ela.
  chart_account_id uuid         REFERENCES catalog_lookups (id),
  cost_center_id   uuid,

  description      varchar(200) NOT NULL,

  -- **De onde veio o lançamento** — a mesma forma que a `0035` deu ao kardex, e
  -- pela mesma razão: sem isso, casar movimento com o documento que o causou
  -- seria procurar por `description`, que é texto livre digitado por gente.
  --
  -- **Segunda e terceira correções sobre a #126, e as duas vêm de conferir esta
  -- tabela contra o que entrou na `main` depois que ela foi escrita:**
  --
  --   `installment` — a `0048` pôs o plano de pagamento NO documento
  --                   (`quote_installments`/`order_installments`). O recebimento
  --                   de uma parcela não tinha termo aqui, e cairia em `sale`.
  --   `commission`  — a `0044` fez o fechamento de comissão gerar conta a pagar
  --                   (`commission_closing_entries`, fonte `contas_apagar` com
  --                   `Tpd_codigo = 1004`). O pagamento dela também não tinha
  --                   termo, e cairia em `manual` — que é o termo que declara
  --                   "ninguém sabe de onde veio".
  --
  -- É o defeito da `0035` ao contrário: lá havia nome sem produtor (`transfer` e
  -- `inventory` esperaram a `0042` para ganhar quem os emitisse); aqui havia
  -- produtor sem nome, e produtor sem nome grava origem errada em silêncio.
  source_type      varchar(20)  NOT NULL DEFAULT 'manual',
  source_id        uuid,

  -- **A quarta correção, e é a que a conferência contra a `0048` tornou
  -- obrigatória.** As parcelas do documento NÃO têm `id` próprio: a PK de
  -- `order_installments` é `(tenant_id, order_id, number)`, e a identidade da
  -- parcela é o PAR documento + ordinal. Um `source_id uuid` sozinho alcança o
  -- documento e para ali — "recebi a 3ª de 6" ficaria indistinguível de "entrou
  -- dinheiro do pedido X", e num documento parcelado essa é a única pergunta que
  -- importa. `source_number` é esse ordinal.
  --
  -- Sem FK, como a `0035`: o alvo é polimórfico e `installment` não é o único
  -- `source_type` que existe, então uma FK composta obrigaria TODA linha a ser
  -- parcela de pedido. Quem confere o par é o módulo — e o CHECK abaixo garante
  -- ao menos que o ordinal só existe onde ele significa alguma coisa.
  source_number    integer,

  -- O outro lado da transferência. FK COMPOSTA, como toda referência entre
  -- tabelas por empresa desde a `0007`.
  transfer_id      uuid,

  -- Conciliação: o movimento foi conferido contra o extrato do banco. Nulo é o
  -- estado normal de quem acabou de lançar.
  reconciled_at    timestamptz,
  reconciled_by    uuid         REFERENCES employees (id),

  employee_id      uuid         REFERENCES employees (id),
  created_at       timestamptz  NOT NULL DEFAULT now(),

  CONSTRAINT pk_cash_movements PRIMARY KEY (tenant_id, id),

  CONSTRAINT fk_cash_movements_conta
    FOREIGN KEY (tenant_id, bank_account_id) REFERENCES bank_accounts (tenant_id, id),
  CONSTRAINT fk_cash_movements_caixa
    FOREIGN KEY (tenant_id, cash_register_id) REFERENCES cash_registers (tenant_id, id),
  CONSTRAINT fk_cash_movements_transferencia
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES cash_transfers (tenant_id, id),
  CONSTRAINT fk_cash_movements_centro_custo
    FOREIGN KEY (tenant_id, cost_center_id) REFERENCES cost_centers (tenant_id, id),

  -- Exatamente uma conta. `<>` sobre dois `IS NULL` é o "ou exclusivo" escrito de
  -- forma que o Postgres avalia sem `CASE`: as duas nulas dá `true <> true` =
  -- falso, as duas preenchidas dá `false <> false` = falso.
  CONSTRAINT ck_cash_movements_uma_conta
    CHECK ((bank_account_id IS NULL) <> (cash_register_id IS NULL)),

  CONSTRAINT ck_cash_movements_direction CHECK (direction IN ('in', 'out')),
  CONSTRAINT ck_cash_movements_valor CHECK (amount_cents > 0),

  CONSTRAINT ck_cash_movements_source_type
    CHECK (source_type IN ('manual', 'transfer', 'settlement', 'sale', 'purchase',
                           'installment', 'commission')),

  -- **Origem tipada, não decorativa** — o mesmo CHECK do par que a `0035`
  -- introduziu. `settlement` sem dizer QUAL baixa é o buraco de antes com um
  -- rótulo por cima; `manual` com documento seria origem inventada. `transfer`
  -- fica de fora dos dois lados porque o documento dela não é `source_id` e sim
  -- `transfer_id`, que tem FK de verdade.
  CONSTRAINT ck_cash_movements_origem_completa
    CHECK ((source_type IN ('manual', 'transfer')) = (source_id IS NULL)),

  -- O ordinal só existe onde ele significa alguma coisa. Fora de `installment`
  -- ele seria número solto ao lado de um documento que não tem linha numerada — e
  -- número solto é o tipo de coluna que alguém preenche "porque estava lá".
  CONSTRAINT ck_cash_movements_parcela
    CHECK ((source_number IS NOT NULL) = (source_type = 'installment')),
  CONSTRAINT ck_cash_movements_parcela_positiva
    CHECK (source_number IS NULL OR source_number >= 1),

  -- Transferência e cabeçalho andam juntos NOS DOIS SENTIDOS. Sem a segunda
  -- metade, um lançamento manual poderia se pendurar num par já formado e o
  -- cabeçalho passaria a ter três movimentos — que a conferência lá embaixo
  -- recusaria, mas com a mensagem errada.
  CONSTRAINT ck_cash_movements_transferencia_completa
    CHECK ((source_type = 'transfer') = (transfer_id IS NOT NULL)),

  -- Quem conferiu e quando andam juntos: "conciliado por ninguém" e "conciliado
  -- em data nenhuma" são os dois jeitos de a conciliação existir pela metade.
  CONSTRAINT ck_cash_movements_conciliacao
    CHECK ((reconciled_at IS NULL) = (reconciled_by IS NULL))
);

-- O extrato: os movimentos DE UMA conta, na empresa declarada, em ordem de dia.
-- Dois índices porque são duas colunas, e cada um é PARCIAL — indexar as linhas
-- de caixa no índice de banco pagaria escrita para servir consulta que nunca as
-- procura.
CREATE INDEX ix_cash_movements_extrato_conta
  ON cash_movements (tenant_id, bank_account_id, occurred_on)
  WHERE bank_account_id IS NOT NULL;
CREATE INDEX ix_cash_movements_extrato_caixa
  ON cash_movements (tenant_id, cash_register_id, occurred_on)
  WHERE cash_register_id IS NOT NULL;

-- "O que este documento moveu no financeiro?" — a leitura do estorno, e a que a
-- baixa do G6 vai usar quando existir. `source_number` entra na chave porque sem
-- ele a busca pela parcela 3 leria as seis do documento. PARCIAL: `manual` é a
-- maioria das linhas e nunca é procurada por origem.
CREATE INDEX ix_cash_movements_origem
  ON cash_movements (tenant_id, source_type, source_id, source_number)
  WHERE source_id IS NOT NULL;

-- A tela de conciliação pergunta o oposto: o que AINDA NÃO foi conferido.
CREATE INDEX ix_cash_movements_a_conciliar
  ON cash_movements (tenant_id, occurred_on)
  WHERE reconciled_at IS NULL;

-- O rateio por centro de custo, que é a leitura que justifica a coluna existir.
CREATE INDEX ix_cash_movements_centro_custo
  ON cash_movements (tenant_id, cost_center_id, occurred_on)
  WHERE cost_center_id IS NOT NULL;

-- `UPDATE` entra por causa da conciliação — marcar conferido é UPDATE de duas
-- colunas. `DELETE` fica de fora: movimento errado se ESTORNA com movimento
-- contrário, e é assim que o extrato continua contando a verdade sobre o que
-- aconteceu, inclusive sobre o erro.
GRANT SELECT, INSERT, UPDATE ON cash_movements TO cabinet_app;

ALTER TABLE cash_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_movements FORCE ROW LEVEL SECURITY;

CREATE POLICY cash_movements_sel ON cash_movements FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_movements_ins ON cash_movements FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_movements_upd ON cash_movements FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cash_movements_del ON cash_movements FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ======================= a trava do período fechado ========================
--
-- Recusa lançamento cuja data já foi conferida, e recusa também MOVER um
-- lançamento para dentro do período fechado (ou para fora dele, o que faria a
-- conferência de ontem passar a somar diferente).
--
-- **Por que no banco, e não só no módulo.** O módulo confere primeiro e devolve
-- problem+json com a data — é ele quem dá a mensagem boa, e é ele que a tela lê.
-- Esta função é a rede: rotina de importação, carga do legado e o handler que
-- amanhã alguém escreve não passam necessariamente pelo módulo, e uma trava que
-- depende de todo chamador lembrar dela é uma trava que já falhou.
--
-- `SECURITY INVOKER` (o padrão, explícito aqui porque a diferença importa): a
-- função roda com o papel de quem lançou, sob as políticas de RLS e com o GUC da
-- transação já declarado. Ela portanto só enxerga fechamentos da MESMA empresa —
-- se fosse `SECURITY DEFINER`, veria os de todas e o fechamento da empresa A
-- passaria a travar o lançamento da empresa B.
--
-- `SET search_path` fixo pelo mesmo motivo que o CLAUDE.md exige em função usada
-- em índice: sem ele, o significado da função depende de quem a chama.
CREATE FUNCTION conferir_periodo_aberto() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  fechado_ate date;
  data_alvo   date;
BEGIN
  -- No UPDATE, as DUAS datas são conferidas: a de destino (para não entrar no
  -- período fechado) e a de origem (para não sair dele). Conferir só a nova
  -- deixaria aberto o caminho de tirar o lançamento de um mês já conferido.
  FOREACH data_alvo IN ARRAY (
    CASE WHEN TG_OP = 'UPDATE' AND OLD.occurred_on <> NEW.occurred_on
         THEN ARRAY[NEW.occurred_on, OLD.occurred_on]
         ELSE ARRAY[NEW.occurred_on]
    END
  ) LOOP
    SELECT max(c.closed_through) INTO fechado_ate
      FROM treasury_closings c
     WHERE c.bank_account_id IS NOT DISTINCT FROM NEW.bank_account_id
       AND c.cash_register_id IS NOT DISTINCT FROM NEW.cash_register_id;

    IF fechado_ate IS NOT NULL AND data_alvo <= fechado_ate THEN
      -- `errcode` próprio para o módulo distinguir esta recusa de qualquer outra
      -- sem casar texto de mensagem. `55000` é `object_not_in_prerequisite_state`
      -- da classe 55 (operação recusada pelo estado do objeto) — a classe certa:
      -- não é violação de integridade (23), é o período estar fechado.
      RAISE EXCEPTION 'lançamento em % recusado: a conta está fechada até %',
                      data_alvo, fechado_ate
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

CREATE TRIGGER tg_cash_movements_periodo_aberto
  BEFORE INSERT OR UPDATE OF occurred_on, amount_cents, direction
  ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION conferir_periodo_aberto();

-- ==================== a conferência do par da transferência ================
--
-- **`CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`, e é o adiamento que
-- faz esta conferência ser possível.** Um trigger normal rodaria no instante do
-- INSERT do cabeçalho, quando nenhum dos dois movimentos existe ainda — e
-- recusaria toda transferência. Adiado, ele roda no COMMIT, quando a transação já
-- escreveu tudo o que ia escrever: é o único momento em que "o par está
-- completo?" tem resposta.
--
-- É isto que transforma "2 movimentos ou nenhum" de promessa do chamador em
-- garantia do banco. A transação da borda continua sendo o caminho normal e
-- continua desfazendo tudo quando o segundo INSERT estoura; esta conferência
-- cobre o caso em que ninguém estourou porque ninguém tentou o segundo.
CREATE FUNCTION conferir_par_da_transferencia() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  saidas   int;
  entradas int;
  fora     int;
BEGIN
  SELECT count(*) FILTER (WHERE m.direction = 'out'),
         count(*) FILTER (WHERE m.direction = 'in'),
         count(*) FILTER (WHERE m.amount_cents <> NEW.amount_cents
                             OR m.occurred_on  <> NEW.occurred_on)
    INTO saidas, entradas, fora
    FROM cash_movements m
   WHERE m.transfer_id = NEW.id;

  -- **`ERRCODE` PRÓPRIO, e não o `55000` da trava do fechamento.** Os dois
  -- triggers recusam por estado, mas a saída da tela é oposta: período fechado se
  -- resolve mudando a DATA do lançamento, par incompleto se resolve corrigindo o
  -- CÓDIGO que gravou metade. Um código só faria o módulo traduzir as duas na
  -- mesma mensagem, e a corrida que a tradução existe para cobrir (fechamento
  -- entre a leitura e o INSERT) passaria a engolir um defeito de programação.
  -- `CB001` é SQLSTATE de aplicação — cinco caracteres, fora das classes que o
  -- Postgres define.
  IF saidas <> 1 OR entradas <> 1 THEN
    RAISE EXCEPTION
      'transferência % precisa de exatamente uma saída e uma entrada; tem % e %',
      NEW.id, saidas, entradas
      USING ERRCODE = 'CB001';
  END IF;

  -- O par tem de mover o MESMO dinheiro no MESMO dia. Sem isto, dois movimentos
  -- de valores diferentes formariam um par válido e a diferença viraria dinheiro
  -- criado — que é o defeito que a conferência existe para impedir, só que
  -- escrito de outro jeito.
  IF fora > 0 THEN
    RAISE EXCEPTION
      'transferência %: os dois lados têm de ter o mesmo valor e a mesma data', NEW.id
      USING ERRCODE = 'CB001';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER tg_cash_transfers_par_completo
  AFTER INSERT ON cash_transfers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION conferir_par_da_transferencia();
