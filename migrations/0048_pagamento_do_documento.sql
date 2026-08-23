-- Condição de pagamento vira entidade, e o documento passa a carregar o PLANO.
--
-- Até aqui o documento de venda dizia quanto custa e não dizia quando se paga.
-- O legado Softlux resolve isso em três lugares que este arquivo junta:
-- `Forma_Pagamento` (a condição, por empresa), `Forma_Pagamento_Parcela` (as
-- parcelas dela, PK `(Fpg_codigo, Fpp_parcela)`) e `Ven_formaPag` na venda.
--
-- ## O que é REGRA e o que é PLANO — a divisão que organiza o arquivo
--
-- A CONDIÇÃO é regra reutilizável: "30/60/90" é uma linha de cabeçalho e três de
-- parcela, e vale para todo documento que a escolher. O PLANO é o resultado dela
-- contra UM documento: as mesmas três parcelas já resolvidas em datas e centavos.
-- Guardar só a regra obrigaria a recalcular o plano toda vez que alguém abrisse o
-- orçamento — e o resultado mudaria no dia em que a condição fosse editada,
-- reescrevendo o que o cliente assinou. Por isso o plano é CARIMBADO, em tabela
-- própria, e o contrato diz isso por escrito em `QuoteDetailDto.paymentInstallments`:
-- "ecoadas, nunca escritas".
--
-- O mesmo vale para os três limites: eles moram em `installment_policy` e são
-- COPIADOS para o documento na gravação. `InstallmentPolicyDto` explica por quê —
-- carimbo que nunca foi feito não se inventa com o vigente de hoje, senão o
-- documento passa a ser lido sob uma regra que não era a dele.
--
-- ## POR QUE A POLÍTICA É POR EMPRESA, contrariando o legado
--
-- No legado os dois níveis DISCORDAM, e não por descuido de leitura:
-- `Forma_Pagamento` tem `Emp_codigo` (condição é por empresa), enquanto
-- `Paramentros` — onde `par_ParcelarVlAcima`, `Par_VlMinParcela` e
-- `Par_QuantMaxParcela` moram — tem UMA linha, sem PK e sem `Emp_codigo`.
--
-- O contrato publicou a política por empresa ativa, e a razão está escrita lá: um
-- limite que governa uma tabela POR EMPRESA não se sustenta acima dela — a empresa
-- que precisasse de 10× não teria como, sem mudar o limite das outras. E uma
-- tabela sem `tenant_id` seria a segunda global do repo (`catalog_lookups` é a
-- primeira), e cada uma custa uma exceção à garantia de isolamento.
--
-- `Paramentros` é, aliás, o God object de 284 colunas SEM PK que a nota "dívidas
-- do legado — não replicar" já condena. Copiar a forma dele aqui seria replicar
-- justamente o que foi marcado para não replicar.
--
-- ## O QUE NÃO ENTRA, e por quê — o inventário do que falta
--
-- 1. **Desconto e acréscimo por condição.** O legado carrega seis colunas
--    (`Fpg_desconto`, `Fpg_acrescimo` e os pares `_lu`/`_ma`/`_se`) mais a tabela
--    `Forma_PagamentoGrupProd`, com ajuste por GRUPO DE PRODUTO. O contrato as
--    deixou de fora e diz o motivo: grupo de produto não é entidade — vive como
--    `QuoteItemDto.productGroup`, TEXTO livre digitado na linha. Casar por texto
--    faria "PENDENTES" e "Pendentes" renderem descontos diferentes no mesmo
--    documento. Quando o grupo virar cadastro com id, o ajuste entra pendurado
--    nele, que é onde pertence: o desconto é do par (condição, grupo).
-- 2. **Misturar percentual e valor fixo na mesma condição.** É 400 no servidor, e
--    o `CHECK` desta migração o impede no banco. O legado permite
--    (`Fpp_porc_valor` e `Fpp_PorcentagemDoTotal` convivem na linha), mas a ordem
--    de aplicação — se o fixo sai do total antes de os percentuais incidirem, e o
--    que acontece quando o fixo é maior que o total — NÃO foi decidida por
--    ninguém. Gravar uma regra de arredondamento aqui a fixaria para sempre.
-- 3. **`Fpg_DiasPrimeiraParcela` / `Fpg_DiasEntreParcelas`.** São o GERADOR das
--    linhas de parcela, não dado a mais. Guardar os dois lados deixaria duas
--    verdades sobre o mesmo vencimento, e editar uma parcela do meio quebraria a
--    fórmula sem ninguém ver. `days_after_issue` é ABSOLUTO: 30/60/90 são três
--    linhas com 30, 60 e 90.
-- 4. **`partner_tenant.payment_terms` continua TEXTO.** O contrato o manteve
--    `string` livre de propósito: converter texto em id é migração de dado (e
--    escolha de para qual condição cada texto aponta), e fazer as duas coisas
--    junto deixaria a segunda sem quem a revisasse. As duas convivem, e o
--    documento manda — quem grava escolhe `payment_term_id`, e o texto do
--    parceiro é sugestão para quem digita.

-- ------------------------------------- a condição, que é da EMPRESA ---------

-- fonte: propria — legado Softlux: `Forma_Pagamento` (`Fpg_descricao`,
--   `Fpg_quantidade`, `Fpg_situacao`, `Emp_codigo`), menu Cadastros → Formas de
--   Pagamento
-- tomado: a condição é POR EMPRESA (`Emp_codigo` na tabela do legado), e a
--   desativação é lógica (`Fpg_situacao` A/I) — condição aposentada sai do combo e
--   continua legível nos documentos que já a usaram
-- divergido: sem `Fpg_quantidade`. O legado guarda a contagem de parcelas como
--   COLUNA, gravada à mão, e os dois lados podiam divergir; aqui ela é derivada de
--   `payment_term_installments` e calculada na consulta, que é o que o contrato
--   descreve em `PaymentTermDto.installmentCount`. Também ficam de fora as seis
--   colunas de desconto/acréscimo — ver o item 1 do cabeçalho
CREATE TABLE payment_terms (
  tenant_id  uuid         NOT NULL REFERENCES tenants (id),
  id         uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- `Fpg_descricao` — como o operador a chama. Único entre as ATIVAS da empresa.
  name       varchar(100) NOT NULL,
  -- `Fpg_situacao` (A/I). Desativação lógica: não há DELETE no GRANT abaixo, e
  -- não há por quê — documento emitido continua apontando para a condição dele.
  active     boolean      NOT NULL DEFAULT true,
  created_at timestamptz  NOT NULL DEFAULT now(),
  updated_at timestamptz  NOT NULL DEFAULT now(),
  -- Tenant-first: é a PK que entrega o índice obrigatório com `tenant_id` na
  -- frente, e é ela que as FKs compostas daqui para baixo referenciam.
  CONSTRAINT pk_payment_terms PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_payment_terms_nome_nao_vazio CHECK (btrim(name) <> '')
);

-- Nome único entre as ATIVAS da empresa — o 409 que o contrato promete em
-- `PaymentTermDto.name`. Mesma normalização da busca (`sem_acento`, a função
-- IMMUTABLE da `0004`, com `search_path` fixado) e mesmo recorte por `active` do
-- índice de `catalog_lookups`: condição desativada é histórico e não disputa nome.
--
-- O índice é a VERDADE; o `SELECT` do módulo é a mensagem. Duas inclusões
-- simultâneas do mesmo nome passam as duas pela consulta antes de qualquer uma
-- gravar — quem perde a corrida esbarra aqui, e o `23505` vira o mesmo 409.
CREATE UNIQUE INDEX uq_payment_terms_nome
  ON payment_terms (tenant_id, sem_acento(name)) WHERE active;

-- `DELETE` fica FORA: condição se desativa. Um DELETE quebraria a FK do documento
-- que a usou, e o erro chegaria como 500 de integridade no lugar do 409 que a tela
-- sabe ler — a mesma decisão que a `0032` tomou para `org_roles`.
GRANT SELECT, INSERT, UPDATE ON payment_terms TO cabinet_app;

ALTER TABLE payment_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_terms FORCE ROW LEVEL SECURITY;

CREATE POLICY payment_terms_sel ON payment_terms FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_terms_ins ON payment_terms FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_terms_upd ON payment_terms FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_terms_del ON payment_terms FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------- as parcelas DA CONDIÇÃO (a regra) ----------

-- fonte: propria — legado Softlux: `Forma_Pagamento_Parcela`, PK
--   `(Fpg_codigo, Fpp_parcela)`, colunas `Fpp_dias`, `Fpp_porc_valor`
-- tomado: a identidade da parcela é o PAR condição + ordinal, não um id próprio —
--   é por isso que ela viaja EMBUTIDA no `PaymentTermDto` e não tem rota own
-- divergido: `CHECK` que exige exatamente UM entre `percent` e `amount_cents`. O
--   legado deixa os dois conviverem na linha e resolve a ordem de aplicação no
--   Delphi; aqui a ordem não foi decidida (item 2 do cabeçalho), e recusar deixa a
--   falta visível em vez de fixar uma regra de arredondamento por omissão
CREATE TABLE payment_term_installments (
  tenant_id        uuid    NOT NULL REFERENCES tenants (id),
  payment_term_id  uuid    NOT NULL,
  -- `Fpp_parcela` — ordinal 1-based dentro da condição. É a ordem de exibição e a
  -- metade legível da chave. O módulo cobra sequência sem buraco (1,2,4 não tem
  -- leitura única na hora de imprimir); o banco cobra só que seja positivo, porque
  -- "sem buraco" é propriedade do CONJUNTO e não da linha.
  number           integer NOT NULL,
  -- `Fpp_dias` — dias corridos entre a EMISSÃO do documento e o vencimento desta
  -- parcela. ABSOLUTO, não incremental. Entrada à vista é uma parcela com `0`.
  days_after_issue integer NOT NULL,
  -- Fatia do total, int com 4 casas implícitas: `1000000` = 100%. MESMA escala de
  -- `quotes.discount_percent`, e não uma nova — as duas se encontram no mesmo
  -- rodapé, e duas escalas ali seriam dois jeitos de calcular no mesmo documento.
  percent          integer,
  -- Valor fixo, em centavos: a entrada de R$ 500 que não é fração do total.
  -- Dinheiro é inteiro; float é veto do projeto.
  amount_cents     bigint,
  CONSTRAINT pk_payment_term_installments PRIMARY KEY (tenant_id, payment_term_id, number),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, a parcela da empresa A poderia
  -- pender da condição da empresa B. O RLS não pega isso — ele filtra LINHA e não
  -- valida REFERÊNCIA, e integridade referencial ignora política SEMPRE.
  -- `CASCADE` porque a parcela não sobrevive à condição: ela é parte dela, e o
  -- `PUT` que substitui a condição inteira apaga e reinsere.
  CONSTRAINT fk_payment_term_installments_term
    FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT ck_payment_term_installments_numero CHECK (number >= 1),
  CONSTRAINT ck_payment_term_installments_dias CHECK (days_after_issue >= 0),
  CONSTRAINT ck_payment_term_installments_percent
    CHECK (percent IS NULL OR percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_payment_term_installments_valor
    CHECK (amount_cents IS NULL OR amount_cents >= 0),
  -- Exatamente UM dos dois. `<>` entre dois booleanos é XOR, e é a forma mais
  -- curta de dizer "um e só um" sem repetir as quatro combinações.
  CONSTRAINT ck_payment_term_installments_um_modo
    CHECK ((percent IS NULL) <> (amount_cents IS NULL))
);

GRANT SELECT, INSERT, UPDATE, DELETE ON payment_term_installments TO cabinet_app;

ALTER TABLE payment_term_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_term_installments FORCE ROW LEVEL SECURITY;

CREATE POLICY payment_term_installments_sel ON payment_term_installments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_installments_ins ON payment_term_installments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_installments_upd ON payment_term_installments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_installments_del ON payment_term_installments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ------------------------------------- os três limites, por empresa ---------

-- fonte: propria — legado Softlux: `Paramentros.par_ParcelarVlAcima`,
--   `Par_VlMinParcela`, `Par_QuantMaxParcela` (103 de 284 colunas preenchidas;
--   na Vertz valem 100, 50 e 6)
-- tomado: os TRÊS limites e o que cada um significa — total mínimo para parcelar,
--   valor mínimo de cada parcela e teto de parcelas
-- divergido: tabela POR EMPRESA com PK, contra a linha única global e SEM PK do
--   legado. `Paramentros` é o God object que a nota "não replicar" condena, e um
--   limite que governa `payment_terms` (que é por empresa) não se sustenta acima
--   dela — ver o cabeçalho
CREATE TABLE installment_policy (
  -- PK só de `tenant_id`: SINGLETON por empresa. É o que faz o `PUT` do contrato
  -- ser substituição e não criação de uma segunda linha — e o que impede duas
  -- políticas concorrentes na mesma empresa sem precisar de guarda na aplicação.
  tenant_id                  uuid        NOT NULL REFERENCES tenants (id),
  -- `par_ParcelarVlAcima` — total mínimo do documento para que ele possa ser
  -- parcelado. Abaixo dele, só condição de parcela única.
  min_total_to_install_cents bigint      NOT NULL,
  -- `Par_VlMinParcela` — valor mínimo de CADA parcela. É o limite que corta o
  -- plano na prática: R$ 240 em 6× dá R$ 40 e não passa.
  min_installment_cents      bigint      NOT NULL,
  -- `Par_QuantMaxParcela` — teto de parcelas.
  max_installments           integer     NOT NULL,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_installment_policy PRIMARY KEY (tenant_id),
  -- Nenhum dos três é anulável, e é decisão do contrato: "sem teto" seria um
  -- segundo modo de ler o mesmo campo. Quem não quer teto grava um alto.
  CONSTRAINT ck_installment_policy_min_total CHECK (min_total_to_install_cents >= 0),
  CONSTRAINT ck_installment_policy_min_parcela CHECK (min_installment_cents >= 0),
  CONSTRAINT ck_installment_policy_teto CHECK (max_installments >= 1)
);

GRANT SELECT, INSERT, UPDATE ON installment_policy TO cabinet_app;

ALTER TABLE installment_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE installment_policy FORCE ROW LEVEL SECURITY;

CREATE POLICY installment_policy_sel ON installment_policy FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY installment_policy_ins ON installment_policy FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY installment_policy_upd ON installment_policy FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY installment_policy_del ON installment_policy FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- ---------------------------- o documento aponta para a condição ------------
--
-- `Ven_formaPag` do legado. NULO é o estado do orçamento recém-aberto, e o
-- contrato o declara assim (`QuoteDetailDto.paymentTermId`: "null enquanto o
-- documento não tem plano de pagamento").
--
-- A FK é COMPOSTA e leva `tenant_id` junto, como toda referência entre tabelas
-- por empresa deste schema. Sem ela, o orçamento da empresa A poderia apontar
-- para a condição da empresa B — e como a política do RLS filtra LINHA e não
-- valida REFERÊNCIA, ninguém veria.
--
-- **Sem `ON DELETE`**, que é `NO ACTION` por padrão, e é o que se quer: a condição
-- não tem DELETE no GRANT, então esta FK existe para o caso que só alcança quem
-- migra — e recusar é a resposta certa, porque documento não perde o plano dele.

ALTER TABLE quotes ADD COLUMN payment_term_id uuid;
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_payment_term
  FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id);

ALTER TABLE orders ADD COLUMN payment_term_id uuid;
ALTER TABLE orders ADD CONSTRAINT fk_orders_payment_term
  FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id);

-- "Quais documentos usam esta condição" — a pergunta que a tela faz antes de
-- desativar uma. Tenant na frente, como todo índice daqui.
CREATE INDEX ix_quotes_payment_term ON quotes (tenant_id, payment_term_id);
CREATE INDEX ix_orders_payment_term ON orders (tenant_id, payment_term_id);

-- --------------------------- o CARIMBO da política no documento -------------
--
-- Os três limites que valiam quando o documento foi gravado. No legado eles são
-- COLUNAS da própria `Venda`, e a razão é a mesma aqui: a política muda, e o
-- documento tem de continuar legível sob a regra que era a dele.
--
-- **ANULÁVEIS, e isso é o contrato falando.** `QuoteDetailDto.installmentPolicy`
-- é AUSENTE (não `null`) no documento anterior à publicação deste bloco: carimbo
-- que nunca foi feito não se inventa com o vigente de hoje, senão o valor todo do
-- carimbo se perde. Nulo aqui é "não houve carimbo", e o handler omite a chave.
--
-- Um `DEFAULT` retroativo seria exatamente o erro que o contrato descreve: ele
-- reescreveria 34 mil documentos de histórico sob uma regra que não os governava.

ALTER TABLE quotes ADD COLUMN policy_min_total_to_install_cents bigint;
ALTER TABLE quotes ADD COLUMN policy_min_installment_cents      bigint;
ALTER TABLE quotes ADD COLUMN policy_max_installments           integer;

ALTER TABLE orders ADD COLUMN policy_min_total_to_install_cents bigint;
ALTER TABLE orders ADD COLUMN policy_min_installment_cents      bigint;
ALTER TABLE orders ADD COLUMN policy_max_installments           integer;

-- Os três andam JUNTOS: ou o documento foi carimbado, ou não foi. Um carimbo pela
-- metade não tem leitura — seria um documento que declara teto e não declara
-- mínimo, e a tela não teria como dizer sob que regra ele passou.
ALTER TABLE quotes ADD CONSTRAINT ck_quotes_carimbo_inteiro CHECK (
  (policy_min_total_to_install_cents IS NULL) = (policy_min_installment_cents IS NULL)
  AND (policy_min_total_to_install_cents IS NULL) = (policy_max_installments IS NULL)
);
ALTER TABLE orders ADD CONSTRAINT ck_orders_carimbo_inteiro CHECK (
  (policy_min_total_to_install_cents IS NULL) = (policy_min_installment_cents IS NULL)
  AND (policy_min_total_to_install_cents IS NULL) = (policy_max_installments IS NULL)
);

-- ------------------------- as parcelas DO ORÇAMENTO (o plano) ---------------

-- fonte: propria — legado Softlux: `Ven_formaPag` + `FormaPagExtra` /
--   `formaPagHist`, o plano gravado na venda
-- tomado: o plano fica NO DOCUMENTO, resolvido em datas e valores, e não é
--   recalculado na leitura — editar a condição não pode reescrever o que já foi
--   assinado
-- divergido: tabela PRÓPRIA em vez das colunas repetidas de `FormaPagExtra`. O
--   legado espalha o plano em colunas paralelas na venda, o que fixa o número
--   máximo de parcelas no SCHEMA; em linha, o teto é regra (`max_installments`) e
--   muda sem migração
CREATE TABLE quote_installments (
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  quote_id     uuid        NOT NULL,
  -- Ordinal 1-based. Faz parte da chave pelo mesmo motivo de `quote_items`: duas
  -- parcelas 3 no mesmo documento é a grade mentindo sobre si mesma.
  number       integer     NOT NULL,
  -- Vencimento RESOLVIDO: `issued_at` + `days_after_issue` da parcela da condição.
  -- `date` e não `timestamptz`, e é o contrato quem manda (`DocumentInstallmentDto.
  -- dueDate`, `format: date`): parcela vence no DIA, e um instante traria fuso
  -- para uma pergunta que não tem hora.
  due_date     date        NOT NULL,
  -- Valor já resolvido, em centavos. A SOMA das parcelas é `total_cents` EXATA — a
  -- sobra do arredondamento vai para a ÚLTIMA, que é onde o legado a põe e onde
  -- ela é conferível a olho contra o total impresso.
  amount_cents bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_quote_installments PRIMARY KEY (tenant_id, quote_id, number),
  -- COMPOSTA, e `CASCADE`: a parcela é parte do documento, e o `PUT` que o
  -- substitui inteiro apaga e reinsere.
  CONSTRAINT fk_quote_installments_quote
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_quote_installments_numero CHECK (number >= 1),
  -- Parcela de valor ZERO não é parcela; ela apareceria na impressão como uma
  -- linha que não cobra nada, e o operador a leria como erro de sistema.
  CONSTRAINT ck_quote_installments_valor_positivo CHECK (amount_cents > 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON quote_installments TO cabinet_app;

ALTER TABLE quote_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_installments FORCE ROW LEVEL SECURITY;

CREATE POLICY quote_installments_sel ON quote_installments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_installments_ins ON quote_installments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_installments_upd ON quote_installments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY quote_installments_del ON quote_installments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- --------------------------- as parcelas DO PEDIDO (o plano) ----------------

-- fonte: propria — legado Softlux: o mesmo `Ven_formaPag` na venda de tipo `P`
--   (`Ven_Tipo` = Pedido, 11.103 linhas)
-- tomado: espelho exato de `quote_installments` — a conversão orçamento → pedido
--   COPIA o plano, como já copia itens e ambientes
-- divergido: nenhum
CREATE TABLE order_installments (
  tenant_id    uuid        NOT NULL REFERENCES tenants (id),
  order_id     uuid        NOT NULL,
  number       integer     NOT NULL,
  due_date     date        NOT NULL,
  amount_cents bigint      NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_order_installments PRIMARY KEY (tenant_id, order_id, number),
  CONSTRAINT fk_order_installments_order
    FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT ck_order_installments_numero CHECK (number >= 1),
  CONSTRAINT ck_order_installments_valor_positivo CHECK (amount_cents > 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON order_installments TO cabinet_app;

ALTER TABLE order_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_installments FORCE ROW LEVEL SECURITY;

CREATE POLICY order_installments_sel ON order_installments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_installments_ins ON order_installments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_installments_upd ON order_installments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY order_installments_del ON order_installments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
