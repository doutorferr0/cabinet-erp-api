-- ============================================================================
-- 0058 — as listas de apoio que NÃO cabem em `catalog_lookups`
-- ============================================================================
--
-- `catalog_lookups` (ADR-011, opção B) resolve a lista que é `(código, nome,
-- ordem, ativo)` e nada mais: kind novo é LINHA na constante `KINDS`, nunca
-- tabela nova. É por isso que MARCA, SETOR, CARGO, TIPO_PECA e mais nove moram
-- lá, e é a única porta do sistema que aceita recurso novo sem PR no front.
--
-- O limite dela é o DADO PRÓPRIO. Município tem UF, código do IBGE e faixa de
-- CEP; unidade tem código do SPED e a marca de "é comprimento"; acabamento tem
-- DUAS descrições e a aplicação de cada uma. Empurrar isso para `catalog_lookups`
-- exigiria colunas que 13 dos 16 kinds não usariam, ou um `jsonb` de sobra — e
-- `jsonb` aqui seria o schema deixando de responder qual é a UF do município.
--
-- ## Quais são as cinco, e por que ESTAS
--
-- O universo (o "comparativo-softlux/06-tabelas-lookups.md" citado no pedido)
-- **não existe em nenhum repo desta máquina** — mora na pasta Cowork. A lista
-- abaixo foi remedida na FONTE que o comparativo leu, versionada em
-- `cabinet-erp-web/docs/legado/`: `schema/bdprincipal-{colunas,fks,linhas}.csv`,
-- `exe/sql-do-codigo.sql` e `exe/mapa-telas.md`. O critério do pedido — "as mais
-- referenciadas pelos CADASTROS NÚCLEO" — vira contagem: quantas colunas de
-- `Clientes`, `fornecedor`, `produtos` e `Funcionario` (e suas tabelas-filhas)
-- apontam para a lista.
--
--   Municipio        7 colunas de núcleo, 4 dos 4 cadastros, 181 usos no SQL do exe
--   Acabamento       4 colunas da família de produto, 248 linhas, 125 usos
--   unidades         2 colunas de `produtos`, e `unit` varchar em 8 tabelas daqui
--   Bancos           1 FK declarada + o código solto em `Clientes` e `Funcionario`
--   Centro_de_custo  `Funcionario.Cdc_codigo` + 7 no banco; a ÚNICA por empresa
--
-- **GrupoProduto ficou de fora de propósito, e a medição é que decide.** Ele é a
-- 2ª mais referenciada do dump (11 FKs), mas o único dado próprio dele é
-- `GrupoProduto_ordem` — e `catalog_lookups.sort_order` existe desde a `0001`.
-- Ele já vive lá (`partner_group_minimum.product_group_id` e
-- `purchase_order_items.product_group_id` apontam para `catalog_lookups`), então
-- tabela própria aqui seria migrar duas FKs vivas para ganhar uma coluna que já
-- temos. `Indicacoes` também ficou fora, pelo motivo oposto: 41 colunas com
-- endereço, cônjuge e dados bancários não é lista de apoio, é CADASTRO de pessoa,
-- e exige o pacote de parceiro.
--
-- ## A camada de cada uma — medida, não escolhida por gosto
--
-- Quatro nascem GLOBAIS (organização), como `catalog_lookups`, `employees` e
-- `products`: município e banco são dado público nacional, unidade e acabamento
-- são vocabulário do grupo. Duas empresas da mesma organização que discordassem
-- do código IBGE de Sorocaba teriam um defeito, não uma configuração.
--
-- `cost_centers` é POR EMPRESA, e a evidência é a mesma que decidiu `works` na
-- `0027`: no legado `Centro_de_custo` tem `Emp_codigo` E é o rateio contábil de
-- QUEM PAGA — centro de custo da empresa A não significa nada na B. Por isso ela
-- nasce com o pacote completo: PK composta `(tenant_id, id)`, `ENABLE` + `FORCE
-- ROW LEVEL SECURITY`, as quatro políticas, `GRANT` ao `cabinet_app`, índice com
-- `tenant_id` na frente, entrada em `src/core/tenancy/tabelas.ts` e caso próprio
-- em `tests/isolamento.test.ts`. O piso da prova negativa sobe no MESMO commit.
--
-- ## O que esta migração deliberadamente NÃO faz
--
-- Não mexe em `partners`, `products` nem `employees`. As colunas que ligariam o
-- cadastro a estas listas (`address_city_id`, `unit_id`, ...) só valem quando
-- houver rota que as escreva, e rota vem por PR no `cabinet-erp-web` — coluna
-- nullable que ninguém preenche é dívida pior do que a ausência dela, porque
-- passa a parecer implementada. O que entra aqui é o schema com a estrutura
-- própria; o vínculo entra com a rota, e cada `divergido:` abaixo registra qual.

-- ---------------------------------------------------------------- cities ----

-- fonte: propria — tabela `Municipio` do legado Softlux (`mun_*`, 569 linhas), medida em cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv
-- tomado: nenhum
-- divergido: o legado prende município a `Paises_codigo` e `Regiao_Codigo` (2 e 10 linhas no dump, com a operação de Portugal atrás delas) — aqui a UF é coluna e país/região não entram, porque duas tabelas de uma linha útil cada seriam três JOINs para responder "de que estado é esta cidade"; volta no dia em que existir cadastro fora do Brasil
CREATE TABLE cities (
  id            uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- O código do IBGE é a identidade ESTÁVEL do município, e é o que a nota
  -- fiscal exige (`Mun_CodIBGE`, varchar(10) no legado com 7 dígitos usados).
  -- Único, mas nulável: o dump tem município sem o código preenchido, e recusar
  -- a linha na migração perderia o endereço de um cliente real por causa de um
  -- campo que a operação nunca digitou. Nulos não conflitam entre si no
  -- Postgres, então o único segue valendo para quem TEM código.
  ibge_code     varchar(7)  UNIQUE,
  name          varchar(80) NOT NULL,
  -- `mun_uf`. Duas letras, maiúsculas, e o CHECK é a rede embaixo do 400: "sp"
  -- e "SP" seriam dois estados diferentes no índice único abaixo.
  state         char(2)     NOT NULL,
  -- A faixa de CEP do município (`mun_cep_inicial`/`mun_cep_final`), SEM máscara
  -- — mesma decisão do CNPJ. É o que permite a tela sugerir a cidade a partir do
  -- CEP digitado, que é como o operador cadastra cliente.
  zip_start     varchar(8),
  zip_end       varchar(8),
  active        boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_cities PRIMARY KEY (id),
  CONSTRAINT ck_cities_name_nao_vazio CHECK (length(btrim(name)) > 0),
  CONSTRAINT ck_cities_state CHECK (state ~ '^[A-Z]{2}$'),
  CONSTRAINT ck_cities_ibge_code CHECK (ibge_code ~ '^[0-9]{7}$'),
  CONSTRAINT ck_cities_zip_digitos CHECK (
    (zip_start IS NULL OR zip_start ~ '^[0-9]{8}$') AND
    (zip_end   IS NULL OR zip_end   ~ '^[0-9]{8}$')
  ),
  -- Faixa invertida é erro de digitação que o banco pega: com ela, a busca por
  -- CEP não acha município nenhum e ninguém descobre por quê.
  CONSTRAINT ck_cities_zip_faixa CHECK (zip_start IS NULL OR zip_end IS NULL OR zip_end >= zip_start)
);

-- "Sorocaba, SP" é uma cidade só. `sem_acento` (a função IMMUTABLE da `0004`,
-- com `search_path` fixado) e não `name` cru, pela mesma razão da `0022`: quem
-- cadastra compara com o olho, e "Sao Paulo" ao lado de "São Paulo" é a lista
-- duplicada que o operador não distingue no combo — e é a MESMA normalização da
-- busca `q`, senão procurar acharia o que incluir jurava não existir.
-- Parcial, `WHERE active`: município desativado é histórico e não pode barrar o
-- nome de um ativo.
CREATE UNIQUE INDEX uq_cities_uf_nome ON cities (state, sem_acento(name)) WHERE active;

-- A tela busca pelo CEP digitado, não pelo nome: "que município cobre 18000000".
CREATE INDEX ix_cities_faixa_cep ON cities (zip_start, zip_end) WHERE zip_start IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON cities TO cabinet_app;

-- ----------------------------------------------------------------- banks ----

-- fonte: propria — tabela `Bancos` do legado Softlux (`Ban_*`, 149 linhas), medida em cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv
-- tomado: nenhum
-- divergido: no legado o banco é FK só em `fornecedor.ban_codigo` — `Clientes.Cli_banco` e `Funcionario.fun_banco` guardam o MESMO código como varchar(5) solto, sem chave; aqui a lista nasce com identidade própria e o vínculo dos cadastros entra com a rota que os escreve
CREATE TABLE banks (
  id          uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- O código de compensação (COMPE: `001`, `341`, `237`). `varchar(8)` e SEM
  -- `CHECK` de dígitos, e isso é medido: o dump tem operação em Portugal
  -- (`For_NIB`, `For_Iban`, `For_BicSwift`, `RltReciboPortugal`), onde o banco
  -- não tem COMPE. Travar em três dígitos recusaria linha real na migração.
  code        varchar(8)  NOT NULL,
  name        varchar(80) NOT NULL,
  website     varchar(120),
  phone       varchar(20),
  active      boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_banks PRIMARY KEY (id),
  CONSTRAINT uq_banks_code UNIQUE (code),
  CONSTRAINT ck_banks_code_nao_vazio CHECK (length(btrim(code)) > 0),
  CONSTRAINT ck_banks_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON banks TO cabinet_app;

-- ------------------------------------------------------- units_of_measure ----

-- fonte: propria — tabela `unidades` do legado Softlux (`uni_*`, 7 linhas, referenciada por `produtos.Pro_unidade` e `produtos.Pro_UnidadeEntrada`)
-- tomado: nenhum
-- divergido: OFBiz modela conversão entre unidades (`UomConversion`) e o Cabinet não — aqui unidade é rótulo com dois atributos, e `unit varchar` nas linhas de orçamento, pedido e ordem CONTINUA texto congelado no documento, que é o que impede o histórico mudar quando a lista muda
CREATE TABLE units_of_measure (
  id          uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- `uni_codigo` é o que `produtos.Pro_unidade` guarda (nvarchar(10) dos dois
  -- lados): `UN`, `PC`, `M`, `M2`. Aqui ele é o código de negócio de verdade —
  -- não o sequencial que `catalog_lookups.code` reserva para o legado.
  code        varchar(10) NOT NULL,
  name        varchar(50) NOT NULL,
  -- `uni_comprimento`. É a marca que separa "metro linear" de "peça", e é ela
  -- que decide se o móvel sob medida multiplica dimensão ou conta unidade.
  is_length   boolean     NOT NULL DEFAULT false,
  -- `uni_CodigoSped` (nvarchar(4)): a unidade como o SPED a conhece. Fica aqui
  -- porque é atributo da unidade, não da nota — e é o que faria a lista virar
  -- coluna de sobra em `catalog_lookups`.
  sped_code   varchar(6),
  active      boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_units_of_measure PRIMARY KEY (id),
  CONSTRAINT uq_units_of_measure_code UNIQUE (code),
  CONSTRAINT ck_units_of_measure_code_nao_vazio CHECK (length(btrim(code)) > 0),
  CONSTRAINT ck_units_of_measure_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON units_of_measure TO cabinet_app;

-- -------------------------------------------------------------- finishes ----

-- fonte: propria — tabela `Acabamento` do legado Softlux (`CodAcabamento`, 248 linhas, 125 usos no SQL do exe e presente no `FrmProduto`, a tela de 817 controles)
-- tomado: nenhum
-- divergido: o legado guarda a aplicação em `acab_tipo`/`acab_tipo2` varchar(1) (letra) — aqui ela é palavra do domínio com `CHECK`, porque letra sem legenda é dado que só o exe sabia ler; o vocabulário vem dos rótulos do próprio `FrmAcabamentos` (Interno · Externo · Externo e Interno), e a tradução da letra é trabalho do ETL, não do schema
CREATE TABLE finishes (
  id                     uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- `CodAcabamento` é a PK do legado e o que a ordem de compra imprime para o
  -- fornecedor — código de negócio, digitado pelo operador.
  code                   varchar(20) NOT NULL,
  -- As DUAS descrições (`DescAcabamento`, `DescAcabamento2`) são o par que o
  -- `FrmAcabamentos` mostra como "Acabamento 1" e "Acabamento 2": a peça tem um
  -- acabamento por fora e outro por dentro. É exatamente o que não cabe em
  -- `catalog_lookups`, onde `name` é um só.
  name                   varchar(70) NOT NULL,
  name_secondary         varchar(35),
  -- Onde cada um se aplica. Nulável porque o dump tem linha antiga sem a marca.
  application            varchar(20),
  application_secondary  varchar(20),
  active                 boolean     NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_finishes PRIMARY KEY (id),
  CONSTRAINT uq_finishes_code UNIQUE (code),
  CONSTRAINT ck_finishes_code_nao_vazio CHECK (length(btrim(code)) > 0),
  CONSTRAINT ck_finishes_name_nao_vazio CHECK (length(btrim(name)) > 0),
  CONSTRAINT ck_finishes_application CHECK (application IS NULL OR application IN ('internal', 'external', 'both')),
  CONSTRAINT ck_finishes_application_secondary CHECK (application_secondary IS NULL OR application_secondary IN ('internal', 'external', 'both')),
  -- Acabamento 2 sem descrição não tem aplicação: a marca sozinha seria um
  -- atributo pendurado em nada, e é assim que a tela deixaria de saber se a peça
  -- tem um acabamento ou dois.
  CONSTRAINT ck_finishes_secundario_completo CHECK (application_secondary IS NULL OR name_secondary IS NOT NULL)
);

-- Mesma regra da `0022`: nome duplicado é a lista que o operador não consegue
-- distinguir no combo, e histórico (inativo) não barra nome novo.
CREATE UNIQUE INDEX uq_finishes_nome ON finishes (sem_acento(name)) WHERE active;

GRANT SELECT, INSERT, UPDATE, DELETE ON finishes TO cabinet_app;

-- ---------------------------------------------------------- cost_centers ----
-- A única POR EMPRESA das cinco — o pacote completo abaixo.

-- fonte: propria — tabela `Centro_de_custo` do legado Softlux (`Cdc_*`, com `Emp_codigo`), no `FrmFuncionario` (Cadastro de Colaboradores) e nas telas de conta a pagar/receber
-- tomado: nenhum
-- divergido: o legado numera o centro de custo com `Cdc_codigo` int sequencial e o Cabinet não porta sequencial de banco — a identidade é uuid, e o que o operador digita é `nickname` (`Cdc_apelido`), o apelido curto que já existia para caber na grade
CREATE TABLE cost_centers (
  tenant_id   uuid         NOT NULL REFERENCES tenants (id),
  id          uuid         NOT NULL DEFAULT gen_random_uuid(),
  name        varchar(60)  NOT NULL,
  -- `Cdc_apelido` (varchar(15)): o rótulo curto que aparece na grade do
  -- financeiro, onde a descrição inteira não cabe.
  nickname    varchar(15),
  -- `Cdc_obs` era `text` no legado e continua livre: é onde o contador escreve
  -- o critério de rateio, que não tem forma.
  notes       text,
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_cost_centers PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_cost_centers_name_nao_vazio CHECK (length(btrim(name)) > 0)
);

-- Único DENTRO da empresa, e é o `tenant_id` na frente que faz as duas coisas:
-- deixa "Administrativo" existir em cada empresa e impede duas na mesma. Sem ele
-- o índice seria uma fronteira a menos — e um único global aqui recusaria à
-- empresa B o nome que a A cadastrou primeiro, vazando a existência do dado
-- alheio pela mensagem de erro.
CREATE UNIQUE INDEX uq_cost_centers_nome ON cost_centers (tenant_id, sem_acento(name)) WHERE active;

-- ------------------------------------------------------------ RLS + grants ---

GRANT SELECT, INSERT, UPDATE, DELETE ON cost_centers TO cabinet_app;

ALTER TABLE cost_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE cost_centers FORCE ROW LEVEL SECURITY;

-- As mesmas quatro políticas sobre o mesmo predicado das migrações 0002, 0004,
-- 0007, 0009, 0020 e 0027, repetidas e não fatoradas: migração é foto do schema
-- num instante do tempo, e uma função compartilhada faria as anteriores mudarem
-- de significado quando esta mudasse.
--
-- Negar por OMISSÃO é o ponto do `NULLIF`: sem `app.current_tenant` declarado o
-- predicado compara com NULL, nenhuma linha casa, e a resposta é vazia — nunca
-- "todas". O cast vem depois do NULLIF porque GUC vazio não é uuid.
CREATE POLICY cost_centers_sel ON cost_centers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_centers_ins ON cost_centers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_centers_upd ON cost_centers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY cost_centers_del ON cost_centers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
