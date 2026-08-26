-- O mínimo de estoque deixa de ser palpite digitado e passa a sair do GIRO.
--
-- `product_tenant.min_stock` existe desde a `0001` e é lido em dois lugares que
-- o operador vê todo dia — o cartão "estoque crítico" do dashboard e o relatório
-- de estoque, os dois comparando `stock_qty < min_stock`. **Quem o escreve é
-- gente, uma variante de cada vez, e quem o RECALCULA não existe.** Um mínimo
-- digitado em 2024 governa o alerta de 2026.
--
-- A conta é a que o trilho G12 pede, e ela tem dois parâmetros:
--
--     consumo diário = saída de venda nos últimos `lookback_days` / `lookback_days`
--     min_stock      = consumo diário × `coverage_days`, nunca abaixo de `min_floor`
--
-- ## POR QUE OS PARÂMETROS SÃO DA EMPRESA, e não constantes no código
--
-- 90 dias de janela e 30 de cobertura são o ponto de partida do prompt, não uma
-- lei: a loja que compra do fornecedor com 45 dias de prazo precisa cobrir 45, e
-- a que vende sazonal não pode medir a temporada inteira numa janela de 90. Como
-- constante, a primeira empresa que precisasse de outro número mudaria o de
-- todas — que é literalmente o argumento que a `0048` já escreveu ao pôr
-- `installment_policy` por empresa contrariando o legado (lá `Paramentros` tem
-- UMA linha, sem `Emp_codigo`).
--
-- A outra saída medida na issue #115 §4 era pendurar os dois em `product_tenant`.
-- Não: ali eles deixariam de ser da empresa e passariam a ser do PRODUTO, e a
-- pergunta "qual a janela desta empresa?" viraria uma varredura de catálogo com
-- N respostas possíveis.
--
-- ## A FORMA É A DA `0048`, com UMA assimetria deliberada
--
-- `PRIMARY KEY (tenant_id)` sozinho: SINGLETON por empresa. É o que faz o `PUT`
-- ser substituição e não criação de uma segunda linha, e o que impede duas
-- políticas concorrentes sem guarda na aplicação.
--
-- **A assimetria: empresa SEM linha não participa do recálculo, e não lê um
-- padrão.** `installment_policy` tem `POLITICA_PADRAO` porque quem não configurou
-- ainda assim precisa parcelar; aqui é o contrário — quem não configurou tem
-- `min_stock` DIGITADO À MÃO, e rodar sobre ele com um padrão de fábrica
-- sobrescreveria em silêncio o trabalho de alguém. **Ausência de linha é opção,
-- não lacuna**, e é o único jeito de a chegada deste job não ser destrutiva para
-- quem já usa o campo.
--
-- Quem LIGA a política aceita a outra ponta disso: a partir dali `min_stock` é
-- campo DERIVADO, e o valor digitado à mão será substituído na próxima rodada.
-- Não há terceiro modo, e um "só aumenta, nunca diminui" seria pior — o mínimo
-- do item que parou de vender nunca cairia, e o alerta ficaria vermelho para
-- sempre num item que ninguém quer mais.
--
-- ## O QUE NÃO ENTRA, e por quê
--
-- 1. **Origem configurável do consumo.** A conta olha `source_type = 'sale'` e
--    mais nada. `requisition` (consumo interno) e `demo` (empréstimo que VOLTA)
--    também tiram peça do galpão, e há defesa para incluir a primeira — mas
--    "quais origens contam como giro" é decisão de negócio que ninguém tomou, e
--    fixá-la como coluna agora seria oferecer um botão sem saber o que ele liga.
--    Está escrito aqui como o inventário do que falta.
-- 2. **Máximo, ponto de pedido, lote econômico.** O legado não os tem e o
--    contrato não os publica. Mínimo por giro é o que foi pedido.
-- 3. **Rota.** O contrato não publica caminho de política de giro nem de consulta
--    de giro — zero paths casando `turnover`. Rota que não está no contrato não
--    existe: isto entra como migração + módulo + job, e a tela espera PR no
--    `cabinet-erp-web`. **Quem escreve a linha hoje é a migração de semeadura ou o
--    `psql`**, e é por isso que a ausência de padrão de fábrica (acima) importa
--    tanto: enquanto não há rota, ligar a política é ato deliberado de quem tem
--    acesso ao banco — não um efeito colateral de a tabela existir.
--
-- ## O RUNNER EXISTE, e é o que separa esta migração da leitura da `api#115` §4
--
-- A issue mediu DUAS faltas travando o item 8: esta tabela e a fila. A fila entrou
-- na `0091` (`pg-boss`, schema próprio), então o recálculo não nasce como rotina
-- manual esperando alguém lembrar — ele é job agendado, com a periodicidade
-- escrita em `src/jobs/catalogo.ts`. `last_run_at` deixa de ser consolo e
-- vira conferência: a distância entre ele e `now()` diz se o agendador está vivo.

-- fonte: propria — legado Softlux: `Produto_Empresa.Pro_EstoqueMinimo`, o campo
--   que esta política passa a alimentar, hoje digitado na tela de produto
-- tomado: o mínimo é POR EMPRESA (o legado já o guarda em `Produto_Empresa` e não
--   em `Produto`), então a regra que o calcula também tem de ser
-- divergido: no legado o mínimo é só um número digitado — não há política, não há
--   janela e não há quem recalcule. A política é acréscimo deste produto, e a
--   forma dela (singleton por empresa) é copiada de `installment_policy` (`0048`),
--   não do legado, onde o equivalente mora num `Paramentros` de 284 colunas SEM
--   PK que a nota "dívidas do legado — não replicar" condena
CREATE TABLE inventory_turnover_policy (
  tenant_id      uuid          NOT NULL REFERENCES tenants (id),
  -- A JANELA medida, em dias. 90 é o ponto de partida do trilho.
  lookback_days  integer       NOT NULL,
  -- Quantos dias de venda o mínimo deve cobrir. 30 é o ponto de partida.
  coverage_days  integer       NOT NULL,
  -- Piso: o mínimo calculado nunca cai abaixo dele. Zero é o padrão e significa
  -- "item que não vendeu na janela fica com mínimo zero", que é a leitura
  -- honesta do giro. Quem não quer o alerta sumindo de item novo põe piso.
  min_floor      numeric(18,3) NOT NULL DEFAULT 0,
  -- Desligar sem APAGAR a linha: a empresa que suspende o recálculo por uma
  -- temporada não perde a janela e a cobertura que ajustou. Apagar e recriar
  -- seria a mesma coisa com perda de dado no meio.
  enabled        boolean       NOT NULL DEFAULT true,
  -- **Estado de execução numa tabela de config, e é decisão.** É a única coluna
  -- que responde "o job rodou?" sem uma tabela de histórico inteira — e a
  -- pergunta que se faz quando o mínimo parece velho é exatamente essa. Uma
  -- tabela própria para uma linha por empresa custaria mais do que informa.
  last_run_at    timestamptz,
  created_at     timestamptz   NOT NULL DEFAULT now(),
  updated_at     timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT pk_inventory_turnover_policy PRIMARY KEY (tenant_id),
  -- Janela de zero dias dividiria por zero; janela negativa não é intervalo.
  CONSTRAINT ck_inventory_turnover_policy_janela CHECK (lookback_days >= 1),
  -- Cobertura zero zeraria todo mínimo, o que é o mesmo que desligar a política
  -- — e para isso existe `enabled`, que diz o que quer dizer.
  CONSTRAINT ck_inventory_turnover_policy_cobertura CHECK (coverage_days >= 1),
  CONSTRAINT ck_inventory_turnover_policy_piso CHECK (min_floor >= 0)
);

-- Sem DELETE: desligar é `enabled = false` (ver a coluna). Apagar a linha é o
-- que faz a empresa VOLTAR ao mínimo digitado à mão, e essa é uma decisão de
-- tela, não de rotina — quando o contrato publicar a rota, ela decide se o
-- caminho existe.
GRANT SELECT, INSERT, UPDATE ON inventory_turnover_policy TO cabinet_app;

ALTER TABLE inventory_turnover_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_turnover_policy FORCE ROW LEVEL SECURITY;

CREATE POLICY inventory_turnover_policy_sel ON inventory_turnover_policy FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_turnover_policy_ins ON inventory_turnover_policy FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_turnover_policy_upd ON inventory_turnover_policy FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY inventory_turnover_policy_del ON inventory_turnover_policy FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- O índice que a conta do giro pede: ela varre `stock_movements` da empresa por
-- JANELA e por origem, somando o que saiu de cada variante. Sem `occurred_at` na
-- chave, medir 90 dias de uma tabela que guarda anos é ler a tabela inteira.
CREATE INDEX ix_stock_movements_giro
  ON stock_movements (tenant_id, source_type, occurred_at, variant_id);
