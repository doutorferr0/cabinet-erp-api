-- O perfil de CUSTO do fornecedor: a metade de compra da formação de preço.
--
-- Trilho G9 (Preço), issue #114, metade CUSTO. A metade VENDA — o índice
-- (`Indice_preco.Ipr_Indice`) — é o outro trilho e NÃO entra aqui.
--
-- ---------------------------------------------------------------------------
-- O QUE ESTA TABELA REPRODUZ, E CONTRA QUE FONTE
--
-- `Custo` do legado: 40 colunas, 385 linhas na operação real. Ela é o cadastro
-- que responde "quanto esta peça me custa de verdade" — e a resposta não é o
-- preço de tabela do fornecedor, é o preço de tabela depois de uma CASCATA de
-- quatro descontos, mais IPI, embalagem, encargo financeiro, frete e as taxas
-- que só existem porque a venda existe (Simples, cartão, custo fixo).
--
-- A aritmética não foi deduzida: está literal na stored procedure
-- `CalcularProduto` (`docs/legado/schema/bdprincipal-rotinas.sql:3541`, no repo
-- do front), e foi conferida contra os 376 índices reais de
-- `docs/legado/config/indice_preco.csv`, que gravam entrada e saída da mesma
-- conta. Ver `src/modules/precos/custo.ts` e `tests/precos-custo.test.ts` — o
-- caso de ouro do DoD é um deles, copiado linha a linha.
--
-- ---------------------------------------------------------------------------
-- POR QUE POR EMPRESA (e não pelo grupo, como `product_suppliers`)
--
-- A grade produto × fornecedor da `0052` é da ORGANIZAÇÃO, e o cabeçalho dela
-- explica: código da peça no fornecedor não varia entre as empresas do grupo.
-- Aqui varia, e é o ponto inteiro da tabela — a cascata de descontos É a
-- negociação, e a mesma rede negocia diferente em cada loja. É o mesmo critério
-- que pôs preço e saldo em `product_tenant` e o catálogo em `products`: o que
-- varia por empresa mora na tabela por empresa.
--
-- Consequência de segurança, e ela é o motivo de o critério não ser estético: um
-- perfil compartilhado deixaria a empresa A editar a margem da empresa B com um
-- `UPDATE` que nenhuma política recorta — vazamento pelo lado da ESCRITA, que o
-- RLS não pega porque a linha não teria dono.
--
-- ---------------------------------------------------------------------------
-- O QUE NÃO ENTRA, COM DONO
--
-- **`Cus_TributacaoICMS` e os seis campos que dependem dele** — `Cus_Icms`,
-- `Cus_IcmsDestino`, `Cus_MargValAgreg`, `Cus_ICMSDifAlqIPI`, `Cus_STEmbalagem`,
-- `Cus_ICMSValorCompra`. Eles ramificam o custo em SETE caminhos (ST com MVA
-- com e sem embalagem, DIFAL com e sem IPI, ICMS normal, IVA, e o ramo vazio), e
-- Substituição Tributária domina **317 dos 385 perfis reais**. Qual deles
-- reproduzir é decisão de CONTADOR, registrada como pendente na memória
-- compartilhada ("contador fiscal (trava módulo Preço)") e como pergunta #5 da
-- issue #114. Dono: o user, junto com o trilho G14 (fiscal), issue #113.
--
-- Enquanto não entrar, o custo que este módulo calcula é **incompleto por
-- declaração, não por acidente**: `CostSimulationDto.excludesIcms` é `true` no
-- contrato, e o campo existe para a tela DIZER isso a quem lê.
--
-- **`Cus_Importacao` e `Cus_Cambio`** também ficam de fora, e por outro motivo:
-- os dois mudam a BASE da venda (com câmbio, a venda passa a sair do líquido em
-- vez do preço de tabela), e venda é o trilho do índice. Zero linhas em 385
-- perfis — nenhum dos dois foi usado em onze anos.
--
-- **`Cus_TpVlNFo` e os oito `Cus_NFo*`** (o valor da peça na nota do fornecedor)
-- ficam de fora porque a conta deles soma o ICMS: sem os sete caminhos, o campo
-- sairia errado em silêncio. Zero linhas nos oito booleanos.
--
-- ---------------------------------------------------------------------------
-- OS CAMPOS QUE ENTRAM E TÊM ZERO LINHAS — e por que entram assim mesmo
--
-- Contados nos 385 perfis reais (`docs/legado/config/custo.csv`):
--
--   discount1  22 · discount2   2 · discount3  0 · discount4  0
--   ipi       132 · frete       0 · embalagem  0 · financeira 0
--   simples     1 · outros      0 · cartão     0 · custo fixo 0
--   desc.custo  0 · créditos ICMS/PIS/COFINS: 0, 0 e 0
--
-- Onze dos dezessete nunca foram preenchidos. A memória do projeto registra o
-- padrão contrário — `Ven_RtAutomatico` e `Ipr_desconto` são colunas mortas que
-- não deviam ser portadas — e a diferença aqui é qual risco cada escolha corre:
--
--   * portar coluna morta de CADASTRO custa uma coluna `NOT NULL DEFAULT 0`, que
--     não é lida por ninguém enquanto ninguém a preencher;
--   * NÃO portar o degrau de uma CASCATA torna a cascata irreprodutível no dia em
--     que alguém a preencher — e o defeito aparece como margem errada, não como
--     erro.
--
-- Os quatro descontos são um só mecanismo com quatro degraus; cortar os dois
-- últimos porque hoje estão zerados seria congelar a operação de hoje na forma
-- da tabela. O user pediu os quatro por escrito. **A densidade fica registrada
-- aqui porque ela é o inventário do que a tela precisa esconder** — campo que
-- nunca foi usado em onze anos não merece o mesmo espaço na tela que o IPI.

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml — ProductPriceRule/ProductPriceAction (Apache-2.0)
-- tomado: os ajustes que formam um preço são PARÂMETROS nomeados de uma regra, aplicados em ordem sobre uma base — não colunas de dinheiro espalhadas pelo produto, que dariam N verdades sobre o mesmo número
-- divergido: colunas fixas num perfil por fornecedor em vez de N linhas de ação genérica com `actionTypeId`. A cascata do legado tem ORDEM e BASE fixas por degrau (o 2º desconto incide sobre o resto do 1º; o financeiro sobre líquido+embalagem+IPI), e ação genérica não carrega base — reproduzi-la exigiria uma coluna de ordem e um vocabulário de base, que é a mesma informação com mais lugares para divergir
CREATE TABLE cost_profiles (
  tenant_id             uuid         NOT NULL REFERENCES tenants (id),
  id                    uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- O fornecedor (`Custo.for_codigo`). FK SIMPLES, como `product_suppliers.
  -- supplier_id` e `works.customer_id`: `partners` é do grupo e não tem
  -- `tenant_id` para levar junto. A regra da FK composta vale entre tabelas que
  -- TÊM a coluna, e aqui só um lado tem.
  --
  -- Sem `ON DELETE`: apagar fornecedor que tem perfil de custo é recusado pelo
  -- banco, não convertido em nulo silencioso.
  supplier_id           uuid         NOT NULL REFERENCES partners (id),
  -- `Cus_Nome`. O mesmo fornecedor tem mais de um perfil, e não é duplicata:
  -- "ILUMINAR", "ILUMINAR ESPECIAL" e "ILUMINAR PREÇO 2" convivem no cadastro
  -- real, e são condições comerciais distintas do mesmo fornecedor.
  name                  varchar(70)  NOT NULL,

  -- --- a cascata de descontos do fornecedor ------------------------------
  -- Quatro degraus, e a ORDEM é o que eles significam: o 2º incide sobre o que
  -- sobrou do 1º, o 3º sobre o resto dos dois, o 4º sobre o resto dos três.
  -- 20% + 10% em cascata é 28%, não 30% — somar os quatro daria outro número, e
  -- é o erro que a forma da tabela tem de impedir que alguém cometa.
  --
  -- Todos os percentuais aqui são inteiros com QUATRO casas implícitas
  -- (`10000` = 1%), a escala que `discount_percent` já usa em todo o projeto.
  -- Duas escalas de percentual no mesmo cálculo é como 10% vira dez mil por
  -- cento numa das contas.
  discount1_percent     integer      NOT NULL DEFAULT 0,
  discount2_percent     integer      NOT NULL DEFAULT 0,
  discount3_percent     integer      NOT NULL DEFAULT 0,
  discount4_percent     integer      NOT NULL DEFAULT 0,

  -- --- o que o fornecedor acrescenta à compra ----------------------------
  -- `Cus_IPI` e `Cus_Embalagens`, sobre o líquido da cascata.
  ipi_percent           integer      NOT NULL DEFAULT 0,
  packaging_percent     integer      NOT NULL DEFAULT 0,
  -- `Cus_Financeira` — e a BASE dele não é o líquido: é líquido + embalagem +
  -- IPI. Está literal na proc, e é a diferença entre reproduzir a conta e
  -- inventar uma parecida.
  financial_percent     integer      NOT NULL DEFAULT 0,
  -- `Cus_Frete`, com DUAS bases possíveis — ver `freight_in_purchase`.
  freight_percent       integer      NOT NULL DEFAULT 0,
  -- `Cus_outros`, sobre líquido + embalagem + IPI + financeiro.
  other_percent         integer      NOT NULL DEFAULT 0,

  -- --- o que só existe porque a VENDA existe -----------------------------
  -- Estas quatro incidem sobre a VENDA LÍQUIDA, não sobre a compra, e é por isso
  -- que o custo de um item não é calculável sem saber por quanto ele sai. Não é
  -- detalhe de implementação: é o motivo de `CostSimulationRequest.netSaleCents`
  -- existir e de a resposta zerá-las quando ele não vem.
  simples_percent       integer      NOT NULL DEFAULT 0,
  card_percent          integer      NOT NULL DEFAULT 0,
  fixed_cost_percent    integer      NOT NULL DEFAULT 0,
  cost_discount_percent integer      NOT NULL DEFAULT 0,

  -- --- os créditos da entrada, como DADO ---------------------------------
  -- `Cus_CreditoICMS/PIS/COFINS`: o que a empresa recupera do que pagou na
  -- compra. Abatidos do líquido da cascata, UMA vez.
  --
  -- **A subtração é única, e isso é achado medido contra a fonte.** A
  -- `CalcularProduto` tem dois blocos que subtraem os três créditos, e a memória
  -- do projeto carregou por onze dias a suspeita de que fossem sequenciais. Eles
  -- são os ramos alternativos do `if @Cus_FreteemCompra` — um `if`, um `else`,
  -- nunca os dois. A suspeita está refutada; o registro dela é que precisa ser
  -- riscado, e vai na issue.
  icms_credit_percent   integer      NOT NULL DEFAULT 0,
  pis_credit_percent    integer      NOT NULL DEFAULT 0,
  cofins_credit_percent integer      NOT NULL DEFAULT 0,

  -- `Cus_FreteemCompra`. Muda DUAS coisas de uma vez, e por isso é flag e não
  -- convenção: ligado, o frete incide sobre o líquido puro e soma no valor de
  -- compra; desligado, incide sobre líquido + embalagem + IPI + financeiro e
  -- fica fora da compra, entrando só no custo. O valor do frete é diferente nos
  -- dois modos — não é a mesma conta em dois lugares.
  freight_in_purchase   boolean      NOT NULL DEFAULT false,
  -- `Cus_situacao` (`char(1)`, `A` nos 385) virado booleano. Perfil se
  -- DESATIVA: enquanto ele existir, dá para reler como o preço foi formado.
  active                boolean      NOT NULL DEFAULT true,
  created_at            timestamptz  NOT NULL DEFAULT now(),
  updated_at            timestamptz  NOT NULL DEFAULT now(),

  CONSTRAINT pk_cost_profiles PRIMARY KEY (tenant_id, id),
  -- Único NA EMPRESA e DENTRO do fornecedor, que é o 409 que o contrato promete.
  -- Não é único só por nome: dois fornecedores podem ter "PADRÃO" cada um.
  CONSTRAINT uq_cost_profiles_nome UNIQUE (tenant_id, supplier_id, name),
  -- Um `CHECK` por percentual, e não um só com treze `AND`: o erro do Postgres
  -- nomeia a constraint que reprovou, e treze campos numa constraint só diria
  -- "algum dos treze" para quem está depurando.
  --
  -- O teto é `1000000` = 100%, o mesmo de `ck_services_eletricista` e do
  -- `discount_percent` da `0057`.
  CONSTRAINT ck_cost_profiles_desconto1 CHECK (discount1_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_desconto2 CHECK (discount2_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_desconto3 CHECK (discount3_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_desconto4 CHECK (discount4_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_ipi CHECK (ipi_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_embalagem CHECK (packaging_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_financeiro CHECK (financial_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_frete CHECK (freight_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_outros CHECK (other_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_simples CHECK (simples_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_cartao CHECK (card_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_custo_fixo CHECK (fixed_cost_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_desconto_custo CHECK (cost_discount_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_credito_icms CHECK (icms_credit_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_credito_pis CHECK (pis_credit_percent BETWEEN 0 AND 1000000),
  CONSTRAINT ck_cost_profiles_credito_cofins CHECK (cofins_credit_percent BETWEEN 0 AND 1000000)
);

-- A pergunta que a tela do fornecedor faz: "quais condições eu tenho com ele".
-- É também o parâmetro `supplierId` da listagem. Tenant na frente, como todo
-- índice deste projeto — é ele que serve de índice ao recorte do RLS.
CREATE INDEX ix_cost_profiles_fornecedor ON cost_profiles (tenant_id, supplier_id);

-- Busca por nome ignorando acento, como `ix_services_description` (0075).
-- `sem_acento` é `IMMUTABLE` com `search_path` fixo e nome qualificado: índice
-- cujo significado dependa do caminho de busca responde diferente por sessão.
CREATE INDEX ix_cost_profiles_nome ON cost_profiles (tenant_id, sem_acento(name));

-- SEM `DELETE` no GRANT — perfil se DESATIVA (`active`), como `services`.
--
-- A regra não é local: **o contrato não tem `DELETE` em lugar nenhum** (§9,
-- padrão 8), e `src/data/contrato-bloco2.test.ts`, no repo do front, varre os
-- verbos de todos os caminhos e reprova o primeiro que aparecer. Aqui ela se
-- paga melhor do que na média: enquanto o perfil existir, dá para reler COMO o
-- preço de um item foi formado — apagado, a decomposição de todo orçamento que
-- ele precificou vira número sem procedência.
--
-- **As QUATRO políticas ficam mesmo assim**, e não é excesso. `GRANT` e política
-- respondem perguntas diferentes: o `GRANT` diz que ninguém apaga, a política
-- diria de quem seria a linha se alguém apagasse. No dia em que o `GRANT` mudar,
-- a política já está lá — e a bateria de isolamento cobra as quatro no catálogo
-- do Postgres, para tabela nenhuma nascer com três.
GRANT SELECT, INSERT, UPDATE ON cost_profiles TO cabinet_app;

ALTER TABLE cost_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY cost_profiles_sel ON cost_profiles FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_ins ON cost_profiles FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_upd ON cost_profiles FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_profiles_del ON cost_profiles FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
