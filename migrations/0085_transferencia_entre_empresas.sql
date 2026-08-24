-- A transferência entre EMPRESAS do grupo, em DOIS TEMPOS.
--
-- A `0042` já transfere entre DEPÓSITOS, e o faz como par ATÔMICO: saída e
-- entrada na mesma transação, sem instante em que a peça não esteja em lugar
-- nenhum. Ela também registrou, no próprio cabeçalho, por que entre EMPRESAS
-- aquela forma não se estende — e a issue #115 §2 mediu o preço de cada
-- alternativa. Esta migração implementa a que o user decidiu em 24/08.
--
-- ## POR QUE DOIS TEMPOS, e não o par atômico da `0042`
--
-- Gravar em duas empresas na MESMA transação exigiria redeclarar o GUC no meio
-- de uma escrita — e `set_config('app.current_tenant', …)` mora num ponto ÚNICO
-- (`src/core/tenancy/contexto.ts`), onde a única função que redeclara é
-- `emCadaEmpresa`, que abre `BEGIN READ ONLY` de propósito. Abrir uma irmã de
-- ESCRITA custaria mais do que o GUC: **a borda conferiu sessão, empresa ativa,
-- vínculo e papel só para a empresa A.** Escrever em B dentro daquela transação
-- usaria uma autorização que ninguém fez.
--
-- Em dois tempos nada disso é preciso. Cada lado commita sob a PRÓPRIA
-- autorização, na PRÓPRIA transação, com o GUC declarado UMA vez — o ponto único
-- fica intacto e `contexto.ts` não muda uma linha.
--
-- **A referência que este repo já usa escolheu o mesmo.** O `InventoryTransfer`
-- do OFBiz separa `sendDate` de `receiveDate`: lá a transferência é um TRÂNSITO,
-- mesmo dentro da mesma instalação. O InvenTree faz o equivalente. A `0042`
-- divergiu deles DENTRO da empresa (onde não há segunda autorização a fazer, e o
-- trânsito só criaria estado para a tela cuidar) e anotou que entre empresas eles
-- voltariam a ser a forma. É o que acontece aqui.
--
-- ## A LINHA É DE UMA EMPRESA SÓ, e é isso que mantém a garantia intacta
--
-- Cada tempo grava UMA linha, na empresa que agiu: a saída é linha de A, a
-- entrada é linha de B. As duas com `tenant_id`, PK composta, FK composta, RLS
-- forçado, 4 políticas, GRANT e entrada em `tabelas.ts` — **o pacote completo,
-- sem exceção nenhuma à regra.** A guarda que descobre tabela por empresa
-- varrendo o catálogo do Postgres enxerga as duas.
--
-- A alternativa medida na issue (uma linha só, tabela do grupo, política
-- `origin_tenant_id = GUC OR destination_tenant_id = GUC`) foi descartada
-- justamente por aí: seria o primeiro predicado do repo que não é
-- `tenant_id = GUC`, e a tabela **não teria coluna `tenant_id`** — logo a
-- varredura não a enxergaria, e a guarda que existe para não deixar tabela
-- escapar passaria por ela em silêncio.
--
-- **O preço que o §2 cobrava do desenho de duas linhas some com o trânsito.** A
-- objeção era "nada no BANCO garante que as duas metades batem; metade órfã vira
-- dado sujo silencioso". Aqui a metade só de um lado é ESTADO LEGÍTIMO — saiu e
-- ainda não chegou. O que seria invariante impossível de manter virou a coluna de
-- estado que a tela lê.
--
-- ## COMO B DESCOBRE O QUE A ENVIOU, já que o RLS o esconde
--
-- Pela leitura que já existe e já é autorizada: `emCadaEmpresa`, `BEGIN READ
-- ONLY`, no ponto único. A caixa de entrada de B é um SELECT nas empresas do
-- grupo filtrando `counterparty_tenant_id = B`. **Nenhuma ESCRITA cruza empresa;
-- só a leitura, e ela é a mesma que `/auth/tenants` já faz desde a `0003`.**
--
-- E a validação lida antes continua verdadeira na hora de gravar, porque **a
-- linha de saída é imutável**: não há `UPDATE` nem `DELETE` no GRANT abaixo. Sem
-- isso haveria janela entre conferir e escrever; com isso, não há o que mudar
-- entre os dois instantes.
--
-- ## O QUE NÃO ENTRA, e por quê
--
-- 1. **Custo, preço, nota.** Decisão do user (❓11 da issue): entre empresas do
--    grupo isto é TRANSFERÊNCIA, não compra — a Via HF e a Vertz não são
--    fornecedor uma da outra, são empresas COMPRADORAS alternativas do mesmo
--    fornecedor externo, que é o que `partner_buying_company` (`0037`) e
--    `purchase_orders.buying_tenant_id` (`0038`) já modelam. Movimento interno
--    não tem parceiro nem documento fiscal. O valor entra com o bloco fiscal, e
--    até lá esta tabela não tem coluna de dinheiro — inventá-la agora fixaria no
--    servidor uma conta que ninguém decidiu.
-- 2. **Cancelar um envio não recebido.** A saída existe e a peça está no
--    documento até B aceitar; se o envio foi engano, B recebe e devolve — que é
--    outra transferência, em sentido contrário, sem código novo. Cancelar
--    exigiria `UPDATE` numa linha que este arquivo faz questão de deixar
--    imutável (ou `GRANT UPDATE (coluna)`, que é a saída limpa). Fica escrito
--    aqui como o inventário do que falta, para quem desenhar a tela decidir.
-- 3. **Rota.** `contracts/openapi-v1.json` não publica caminho de transferência
--    entre empresas — zero paths casando `transfer` de qualquer forma. Rota que
--    não está no contrato não existe, então isto entra como migração + módulo +
--    teste, e a rota espera PR no `cabinet-erp-web`. É o mesmo estado da `0047`
--    (recebimento) e da `0062` (separação).

-- ------------------------------------- a palavra nova no vocabulário --------
--
-- `intercompany`, e ela NÃO podia ser `transfer`.
--
-- `source_id` é polimórfico e sem FK (`0035`), então um movimento `transfer`
-- apontando para uma linha desta tabela passaria no banco sem reclamação
-- nenhuma. O estrago aparece depois: quem estorna procura `source_type =
-- 'transfer'`, lê o id em `stock_transfers` e não acha — ou, pior, acha uma
-- transferência entre depósitos com o mesmo UUID por acidente. Origem que
-- significa duas tabelas é origem que não significa nada, e é exatamente o
-- estado anterior à `0035` com um rótulo por cima.
--
-- **A lista é literal e o CHECK é ponto SERIAL:** quatro migrações já o
-- reescreveram (`0035` criou; `0060` acrescentou `demo`; `0069`, `adjustment` e
-- `requisition`). Um `DROP`+`ADD` que esqueça a palavra de outro trilho a APAGA,
-- e o sintoma só aparece meses depois, quando alguém tentar gravar aquela
-- origem. A lista abaixo foi conferida contra a `0069` no rebase, não de memória.
ALTER TABLE stock_movements DROP CONSTRAINT ck_stock_movements_source_type;
ALTER TABLE stock_movements ADD  CONSTRAINT ck_stock_movements_source_type
  CHECK (source_type IN ('manual', 'sale', 'purchase', 'transfer', 'return',
                         'inventory', 'demo', 'adjustment', 'requisition',
                         'intercompany'));

-- --------------------------------------------- o documento do trânsito ------

-- O número é do GRUPO e não da empresa: uma remessa entre A e B tem UM número,
-- e os dois lados o citam. Sequência global é o que faz isso ser verdade sem
-- coordenação — `stock_transfer_number_seq` (`0042`) já é assim.
CREATE SEQUENCE intercompany_transfer_number_seq AS bigint START 1;

-- fonte: OFBiz applications/datamodel/entitydef/product-entitymodel.xml —
--   InventoryTransfer (Apache-2.0)
-- tomado: `sendDate` e `receiveDate` como fatos SEPARADOS — a transferência é um
--   trânsito em dois tempos, e cada tempo é um fato com a sua própria data
-- divergido: o OFBiz guarda os dois tempos numa LINHA só, porque lá não há
--   isolamento por empresa a respeitar; aqui cada tempo é a linha de QUEM AGIU,
--   com o seu próprio `tenant_id`, e o que os liga é `shipment_id`. Também não
--   há `statusId`: o estado é derivado da existência da linha de entrada, e não
--   uma coluna que alguém tem de lembrar de atualizar do outro lado do RLS
CREATE TABLE intercompany_transfers (
  -- A empresa DONA da linha, que o RLS recorta. Na saída é quem envia; na
  -- entrada, quem recebe.
  tenant_id              uuid         NOT NULL REFERENCES tenants (id),
  id                     uuid         NOT NULL DEFAULT gen_random_uuid(),
  -- Compartilhado pelos dois lados da mesma remessa: a linha de entrada copia o
  -- número da saída que a originou, em vez de tirar outro da sequência.
  number                 bigint       NOT NULL,
  -- `out` = saída (o `sendDate` do OFBiz) · `in` = entrada (o `receiveDate`).
  -- Vocabulário FECHADO, em inglês, como todo tipo deste schema.
  direction              varchar(3)   NOT NULL,
  -- **A OUTRA empresa, e ela NÃO é `tenant_id`** — o mesmo desenho e o mesmo
  -- nome-que-é-decisão de `purchase_orders.buying_tenant_id` (`0038`).
  -- `tenant_id` é a dona da linha; esta coluna é o ALVO da relação. A bateria de
  -- isolamento varre `information_schema.columns` por nome EXATO `tenant_id`,
  -- então uma coluna-alvo não cobra RLS e não escapa da guarda: são as duas
  -- coisas ao mesmo tempo, e é isso que se quer.
  counterparty_tenant_id uuid         NOT NULL REFERENCES tenants (id),
  -- O depósito DESTA empresa: de onde saiu (na saída) ou onde entrou (na
  -- entrada). O depósito do outro lado não aparece aqui, e não é omissão — ele é
  -- de outra empresa, e uma FK para ele seria exatamente o cruzamento que a
  -- FK composta abaixo existe para impedir.
  location_id            uuid         NOT NULL,
  -- **O elo entre os dois tempos: o `id` da linha de SAÍDA, na empresa de
  -- origem.** Nulo na saída (ela é a primeira), obrigatório na entrada.
  --
  -- SEM FK, e pelo mesmo motivo de `stock_movements.source_id` (`0035`): a linha
  -- referida é de OUTRA empresa, e uma FK composta cruzando empresa é
  -- precisamente o que a regra da casa proíbe. Integridade referencial ignora
  -- política SEMPRE — uma FK aqui seria um canal que enxerga o que o RLS
  -- esconde, e o erro de violação já contaria que a linha existe.
  --
  -- Quem garante a coerência é a aplicação, e ela consegue: a linha de saída é
  -- IMUTÁVEL (ver o GRANT), então o que foi lido na validação continua verdadeiro
  -- na hora de gravar.
  shipment_id            uuid,
  reason                 varchar(160) NOT NULL,
  -- Nulável como no kardex: movimento de sistema (ETL, rotina) não tem operador.
  employee_id            uuid         REFERENCES employees (id),
  -- `sendDate` na saída, `receiveDate` na entrada. **São dois instantes
  -- diferentes de propósito** — é o trânsito inteiro num campo, e a diferença
  -- entre eles é quanto tempo a peça passou na estrada.
  occurred_at            timestamptz  NOT NULL DEFAULT now(),
  created_at             timestamptz  NOT NULL DEFAULT now(),
  -- Sem `updated_at`: remessa lançada é passado, como o kardex que ela gera.
  -- Quem garante é o GRANT lá embaixo, não este comentário.
  CONSTRAINT pk_intercompany_transfers PRIMARY KEY (tenant_id, id),
  -- Composta: depósito é tabela POR EMPRESA, e o RLS filtra LINHA sem validar
  -- REFERÊNCIA. Sem `tenant_id` na chave, a remessa da empresa A poderia apontar
  -- para o galpão da empresa B.
  CONSTRAINT fk_intercompany_transfers_local
    FOREIGN KEY (tenant_id, location_id) REFERENCES stock_locations (tenant_id, id),
  CONSTRAINT ck_intercompany_transfers_direcao
    CHECK (direction IN ('out', 'in')),
  -- Transferir para si mesma é a transferência entre DEPÓSITOS, que já tem
  -- documento próprio desde a `0042`. Deixar passar aqui daria dois caminhos
  -- para o mesmo fato, e o relatório que somasse os dois contaria em dobro.
  CONSTRAINT ck_intercompany_transfers_empresas_distintas
    CHECK (counterparty_tenant_id <> tenant_id),
  -- **A mesma forma de `ck_stock_movements_origem_completa` (`0035`), e pela
  -- mesma razão:** o par incoerente não é representável. Saída com
  -- `shipment_id` seria uma remessa que responde a outra remessa sem ser
  -- entrada; entrada sem ele seria peça chegando de lugar nenhum — e é
  -- exatamente por aí que a linha órfã entraria.
  CONSTRAINT ck_intercompany_transfers_elo
    CHECK ((direction = 'in') = (shipment_id IS NOT NULL))
);

-- **Uma remessa é recebida UMA vez, e o índice é GLOBAL de propósito.**
--
-- Com `tenant_id` na frente, cada empresa poderia gravar a sua própria entrada
-- para o mesmo `shipment_id`, e a peça enviada uma vez entraria em duas —
-- criando estoque do nada, que é o defeito mais caro que esta tabela pode ter.
-- Global, o banco garante o que a aplicação já confere: quem recebeu, recebeu.
--
-- `uq_stock_transfers_number` (`0042`) já é global pelo mesmo tipo de razão.
CREATE UNIQUE INDEX uq_intercompany_transfers_recebida
  ON intercompany_transfers (shipment_id) WHERE shipment_id IS NOT NULL;

-- A caixa de ENTRADA: "o que me mandaram e eu ainda não recebi". A consulta roda
-- sob `emCadaEmpresa`, uma empresa de cada vez, e é `counterparty_tenant_id` que
-- ela filtra — daí a coluna estar na frente.
CREATE INDEX ix_intercompany_transfers_contraparte
  ON intercompany_transfers (counterparty_tenant_id, direction, occurred_at);
CREATE INDEX ix_intercompany_transfers_local
  ON intercompany_transfers (tenant_id, location_id);

-- fonte: propria — cabeçalho + linhas, o mesmo formato de `stock_transfer_items`
--   (`0042`) e de `order_items` (`0016`)
-- tomado: nenhum
-- divergido: nenhum
CREATE TABLE intercompany_transfer_items (
  tenant_id   uuid          NOT NULL REFERENCES tenants (id),
  transfer_id uuid          NOT NULL,
  line_number integer       NOT NULL,
  variant_id  uuid          NOT NULL REFERENCES product_variants (id),
  -- Positiva sempre: o sinal está no LADO (`direction`), não no número — a mesma
  -- decisão de `stock_transfer_items`. Linha zero move nada de lugar nenhum, e
  -- negativa seria transferir ao contrário sem dizer.
  quantity    numeric(18,3) NOT NULL,
  CONSTRAINT pk_intercompany_transfer_items PRIMARY KEY (tenant_id, transfer_id, line_number),
  CONSTRAINT fk_intercompany_transfer_items_transfer
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES intercompany_transfers (tenant_id, id),
  CONSTRAINT ck_intercompany_transfer_items_quantidade CHECK (quantity > 0)
);

-- **Sem UPDATE e sem DELETE nas duas, e é garantia e não esquecimento.** É o que
-- faz a validação lida em `emCadaEmpresa` continuar verdadeira quando a escrita
-- acontece na outra empresa, instantes depois: não há o que mudar entre os dois
-- momentos. Errou a remessa? A correção é outra remessa, no sentido contrário —
-- a mesma forma do kardex, que anda por delta e nunca reescreve o passado.
GRANT SELECT, INSERT ON intercompany_transfers      TO cabinet_app;
GRANT SELECT, INSERT ON intercompany_transfer_items TO cabinet_app;
GRANT USAGE ON SEQUENCE intercompany_transfer_number_seq TO cabinet_app;

ALTER TABLE intercompany_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE intercompany_transfers FORCE ROW LEVEL SECURITY;
ALTER TABLE intercompany_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE intercompany_transfer_items FORCE ROW LEVEL SECURITY;

-- As 4 políticas em cada, mesmo sem `UPDATE`/`DELETE` no GRANT: o GRANT é quem
-- fecha a porta hoje, a política é quem a mantém fechada se alguém a abrir
-- amanhã. Duas guardas para a mesma coisa é o padrão da casa desde a `0002`.
CREATE POLICY intercompany_transfers_sel ON intercompany_transfers FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfers_ins ON intercompany_transfers FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfers_upd ON intercompany_transfers FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfers_del ON intercompany_transfers FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

CREATE POLICY intercompany_transfer_items_sel ON intercompany_transfer_items FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfer_items_ins ON intercompany_transfer_items FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfer_items_upd ON intercompany_transfer_items FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY intercompany_transfer_items_del ON intercompany_transfer_items FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
