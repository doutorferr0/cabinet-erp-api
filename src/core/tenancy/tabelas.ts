/**
 * As tabelas que existem POR EMPRESA — a lista do lado da aplicação.
 *
 * A migração tem a sua própria cópia, e isso é deliberado: migração é foto do
 * schema num instante do tempo, e se ela lesse esta lista, mudar a lista amanhã
 * reescreveria o passado. Quem cruza as duas é o teste de isolamento, que pergunta
 * ao catálogo do Postgres quem tem `tenant_id` e cobra que os três conjuntos
 * batam. Tabela nova por empresa que nasça sem RLS reprova ali, não em revisão.
 *
 * **Repare no que NÃO está aqui:** `products` e `product_variants`. Desde a
 * migração `0005` o catálogo é da ORGANIZAÇÃO — o contrato manda, e é a mesma
 * forma de `partners`. Por empresa ficou só o que de fato varia entre elas:
 * preço, estoque e mínimo, em `product_tenant`.
 *
 * **O orçamento trouxe a chave composta de volta.** Até a `0005` nenhuma tabela
 * por empresa referenciava outra — todas apontavam para cadastro global
 * (`employees`, `product_variants`, `partners`, `tenants`) — e a regra da FK
 * composta valia por vacuidade. A `0007` acabou com isso: `quote_environments` e
 * `quote_items` apontam para `quotes`, e o item aponta para o ambiente do mesmo
 * documento, os três levando `tenant_id` na FK. É o que impede o item da empresa
 * A pender do orçamento da empresa B — o RLS não pega isso, porque ele filtra
 * linha e não valida referência. `stock_movements` (0018) segue apontando só
 * para cadastro global.
 */
export const TABELAS_POR_EMPRESA = [
  'employee_company',
  'product_tenant',
  'partner_tenant',
  'audit_log',
  'quotes',
  'quote_environments',
  'quote_items',
  'tasks',
  'todos',
  'crm_pipelines',
  'crm_stages',
  'crm_lost_reasons',
  'crm_opportunities',
  // O Planner traz a FK composta em DOIS degraus (`plan_phases` → `projects`,
  // `plan_items` → `plan_phases`). É a mesma razão do orçamento: o RLS filtra
  // LINHA e não valida REFERÊNCIA, então sem `tenant_id` na chave estrangeira a
  // barra de uma empresa poderia morar na faixa da outra.
  // O pedido de venda espelha as três do orçamento — ver a `0016` para por que
  // não é uma coluna de tipo em `quotes`.
  'orders',
  'order_environments',
  'order_items',
  'projects',
  'plan_phases',
  'plan_items',
  'activities',
  'stock_movements',
  // O estoque ganhou a dimensão DEPÓSITO na `0030`. `stock_locations` é a
  // PRIMEIRA tabela por empresa que aponta para SI MESMA — a FK composta
  // `(tenant_id, parent_id)` é o que impede a rua de uma empresa de pender do
  // prédio da outra —, e `stock_balances` aponta para ela levando o tenant
  // junto. As duas nascem sem `DELETE` no GRANT: depósito se desativa e saldo
  // anda por delta, então apagar linha não é operação que o runtime precise.
  'stock_locations',
  'stock_balances',
  // A obra do cliente (0027). Por EMPRESA porque o legado a discrimina por
  // `Emp_codigo` e a venda que a referencia é da empresa — decisão medida no
  // dump e escrita no contrato, em `WorkDto.description`. A FK para `partners`
  // é SIMPLES: o cadastro do cliente é da organização e não tem `tenant_id`
  // para levar junto.
  'works',
  // Serviço (0034, corrigido pela 0075), e repare no que MUDOU: `services` está
  // aqui, e `service_tenant` não existe mais. A `0034` modelou o cadastro como
  // `products` — da organização, com o preço por empresa numa tabela à parte —
  // e a web#308 desfez a analogia com dado: `Servicos` do legado tem
  // `Emp_codigo`, e `CreateService` responde 409 "quando `code` já existe **na
  // empresa**". Cadastro compartilhado deixaria a empresa A renomear o serviço
  // que a B lê, que é vazamento pelo lado da ESCRITA — e o RLS não o pega,
  // porque a linha não teria dono.
  //
  // As três levam a chave COMPOSTA: a linha de serviço aponta para
  // `quotes`/`orders` e para `services` com o `tenant_id` junto, que é o que
  // impede a linha de uma empresa de pender do documento ou do cadastro da outra.
  'services',
  'quote_service_items',
  'order_service_items',
  // Pagamento (0048). A CONDIÇÃO é por empresa — ao contrário de `services`, que
  // é da organização —, porque o legado a discrimina por `Emp_codigo` e porque
  // ela governa dinheiro que é da empresa. `installment_policy` é a primeira
  // tabela SINGLETON por empresa do schema: a PK é só `tenant_id`, e é ela que
  // faz o `PUT` do contrato ser substituição sem guarda na aplicação.
  //
  // As parcelas da condição e as dos documentos levam a chave COMPOSTA, que é o
  // que impede o plano de uma empresa de pender do documento da outra.
  'payment_terms',
  'payment_term_installments',
  // O ajuste por GRUPO DE PRODUTO (0080) — `Forma_PagamentoGrupProd`. A FK para
  // `catalog_lookups` é SIMPLES porque aquela tabela é global; a FK para a
  // condição é COMPOSTA, e é ela que impede o ajuste da empresa A de pender da
  // condição da empresa B — coisa que o RLS não pega, porque ele filtra LINHA e
  // integridade referencial ignora política sempre.
  'payment_term_group_adjustments',
  'installment_policy',
  // A SEGUNDA singleton por empresa (`0092`), e ela copia a forma da primeira de
  // propósito — PK só `tenant_id`, mesma razão. **A assimetria é o padrão
  // ausente:** `installment_policy` tem um de fábrica, porque quem não configurou
  // ainda precisa parcelar; a do giro não tem, porque quem não configurou tem
  // `min_stock` DIGITADO À MÃO, e recalcular sobre ele seria apagar trabalho de
  // gente. Aqui, linha ausente é opção — não lacuna.
  //
  // É também a primeira tabela por empresa escrita por um JOB e não por um
  // request (`src/jobs/recalcular-giro.ts`). O recorte não muda por causa disso, e
  // esse é o ponto: o runner conecta com o papel de runtime e passa por
  // `comEmpresa` como qualquer handler.
  'inventory_turnover_policy',
  'quote_installments',
  'order_installments',
  // Participação e comissão (0044). **`commission_tiers` é o percentual da
  // pessoa NESTA empresa** — o cadastro (`employees`, `partners`) é da
  // organização e não leva `tenant_id`, então as FKs para pessoa são SIMPLES,
  // como as de `works` e `service_tenant`. O que é por empresa é quanto ela
  // ganha: a mesma arquiteta pode valer 5% numa praça e 3% na outra.
  //
  // `order_participants` aponta para `orders` com a chave COMPOSTA, e
  // `order_participant_tiers` para o participante com a composta de novo — dois
  // degraus, como o Planner (`plan_phases` → `projects` → `plan_items`). É o que
  // impede a faixa de comissão de uma empresa de pender do documento da outra.
  //
  // `commission_closing_entries` nasce SEM `UPDATE`/`DELETE` no GRANT, como
  // `audit_log`: linha de fechamento é registro de que alguém foi pago, e
  // correção se faz com fechamento novo.
  'commission_tiers',
  'order_participants',
  'order_participant_tiers',
  'technical_reserves',
  'commission_closings',
  'commission_closing_entries',
  // COMPRAS (0037/0038). Quatro tabelas novas e SÓ ESTAS QUATRO são por empresa
  // — repare no que ficou de fora, porque é a decisão desta migração.
  //
  // `partner_buying_company` e `partner_group_minimum` NÃO estão aqui: as duas
  // penduram em `partners`, que é da ORGANIZAÇÃO desde a `0001`, e o cadastro do
  // fornecedor é um só para o grupo. A primeira tem uma coluna que aponta para
  // `tenants` — e ela se chama `buying_tenant_id`, não `tenant_id`, de
  // propósito: a bateria de isolamento descobre tabela por empresa consultando
  // `information_schema.columns` pelo nome EXATO, e um `tenant_id` ali cobraria
  // RLS que esconderia justamente as linhas das outras empresas, que são o
  // HISTÓRICO que se quer ler.
  //
  // As quatro daqui levam a chave COMPOSTA em cada FK, e a de
  // `purchase_order_items` é de TRÊS colunas — ela aponta para a LINHA do
  // pedido, não para o documento. É o que impede a ordem da empresa A de
  // agrupar a linha de pedido da empresa B: o RLS filtra LINHA e não valida
  // REFERÊNCIA, e sem `tenant_id` na FK o agrupamento atravessaria a fronteira
  // com as duas linhas parecendo perfeitamente legítimas de cada lado.
  'purchase_requests',
  'purchase_request_items',
  'purchase_orders',
  'purchase_order_items',
  // A trilha de indicação do pedido (0060). Por empresa porque o documento é —
  // a FK é COMPOSTA para `orders`, que é o que impede a vigência de uma empresa
  // de pender do pedido da outra. Nasce sem `DELETE` no GRANT: vigência errada
  // se corrige abrindo outra, e apagar a linha faria o pedido dizer que sempre
  // foi de quem é hoje.
  'order_professional_assignments',
  // O recebimento de compra (0047). As duas por empresa porque a nota é da
  // empresa que comprou — e a linha leva a chave COMPOSTA para o cabeçalho, como
  // toda linha de documento desde a `0007`. Repare no que está FORA: fornecedor
  // e transportadora são `partners`, da ORGANIZAÇÃO, e por isso a FK deles é
  // simples; o depósito é por empresa, e por isso a dele é composta.
  'goods_receipts',
  'goods_receipt_items',
  // Separação e entrega (0062). `deliveries` pende de `orders` pela chave
  // COMPOSTA, e `order_fulfillments` pende de `order_items` por TRÊS colunas
  // (`tenant_id, order_id, line_number`): o fato físico é da LINHA daquele
  // pedido, e o mesmo produto aparece duas vezes no mesmo documento quando está
  // em dois ambientes.
  //
  // `order_fulfillments` só tem `SELECT, INSERT` no GRANT — append-only como
  // `stock_movements` e `audit_log` —, e mesmo assim carrega as QUATRO políticas:
  // a lista aqui é sobre quem tem `tenant_id`, não sobre quem pode escrever.
  'deliveries',
  'order_fulfillments',
  // Os documentos de estoque (0042). Existem porque o CHECK da `0035` os EXIGE:
  // movimento com `source_type` diferente de `manual` tem de apontar um
  // `source_id`, e até aqui não havia para onde apontar. As quatro levam a FK
  // COMPOSTA — as duas cabeças para `stock_locations` (transferência tem origem
  // E destino, e cada uma poderia cair no galpão da outra empresa), e as duas
  // linhas para o próprio documento.
  //
  // **Transferência entre EMPRESAS não está aqui, e é o ponto todo:** ela não
  // cabe numa tabela por empresa nenhuma — o documento teria de ser visível dos
  // DOIS lados, e o predicado `tenant_id = GUC` só enxerga um. As formas
  // possíveis estão na issue #115, §2, esperando decisão. Repare que a tabela
  // proposta lá na opção (1a) NÃO teria coluna `tenant_id`: ela escaparia da
  // varredura de catálogo que cruza esta lista, e por isso a decisão vem antes
  // da migração, não depois.
  'stock_transfers',
  'stock_transfer_items',
  'inventory_counts',
  'inventory_count_items',
  // LISTAS DE APOIO com estrutura própria (0058). Cinco tabelas entraram e SÓ
  // ESTA é por empresa — repare no que ficou de fora, porque é a decisão da
  // migração.
  //
  // `cities`, `banks`, `units_of_measure` e `finishes` são GLOBAIS, como
  // `catalog_lookups` e `products`: município e banco são dado público nacional,
  // unidade e acabamento são vocabulário do grupo. Duas empresas da mesma
  // organização que discordassem do código IBGE de Sorocaba teriam um defeito,
  // não uma configuração — e RLS ali esconderia a lista de quem precisa dela.
  //
  // `cost_centers` é a exceção pela mesma evidência que decidiu `works` na
  // `0027`: no legado ela tem `Emp_codigo` e é o rateio contábil de QUEM PAGA.
  // Centro de custo da empresa A não significa nada na B.
  'cost_centers',
  // A devolução de venda (0063) — o quarto agregado de documento daqui, depois
  // do orçamento, do pedido e das duas grades de serviço. As três grades
  // apontam para `sales_returns` com a chave COMPOSTA, e o CABEÇALHO aponta
  // para `orders` com ela também: devolução da empresa A pendurada na venda da
  // B é exatamente o que o RLS não pega, porque ele filtra LINHA e não valida
  // REFERÊNCIA.
  //
  // O que NÃO está aqui: crédito do cliente. Ele é RAZÃO e é do Financeiro
  // (G6) — ver o cabeçalho da `0063` para por que o evento fica aqui e o saldo
  // não nasce em duas tabelas.
  'sales_returns',
  'sales_return_items',
  'sales_return_service_items',
  'sales_return_group_rebates',
  // As outras duas saídas de estoque (0069) — ajuste em lote e requisição de
  // consumo interno. Mesma forma dos dois de cima: cabeçalho + linhas, FK
  // composta para `stock_locations` e para o próprio documento, e append-only
  // por GRANT nas QUATRO tabelas (nenhuma delas tem etapa entre nascer e
  // produzir efeito, ao contrário de `inventory_counts`, que recebe UPDATE
  // porque a contagem é preenchida ao longo do caminho).
  'stock_adjustments',
  'stock_adjustment_items',
  'stock_requisitions',
  'stock_requisition_items',
  // O FINANCEIRO (0037/0038), e todas as onze são POR EMPRESA — inclusive os
  // O FINANCEIRO (0070/0071), e todas as onze são POR EMPRESA — inclusive os
  // cadastros de apoio. Plano de contas e centro de custo são a classificação
  // gerencial de CADA empresa, e classificação é de quem classifica: o oposto de
  // `products`/`partners`, onde o cadastro é do grupo porque o dado é o MESMO
  // objeto do mundo. `chart_of_accounts` é a SEGUNDA tabela por empresa que
  // aponta para si mesma (a primeira foi `stock_locations`), e a FK composta
  // `(tenant_id, parent_id)` é o que impede a conta de uma empresa de pender do
  // grupo da outra.
  'document_types',
  'payment_modes',
  'chart_of_accounts',
  // `cost_centers` também não: ela é da `0058` (lookups com estrutura própria),
  // que chegou primeiro pelo mesmo `Centro_de_Custo` do legado. Está declarada
  // lá em cima, com a evidência do `Emp_codigo` que a torna por empresa.
  //
  // `payment_terms` e `payment_term_installments` NÃO entram aqui: elas já são
  // da `0048` (pagamento do documento), que chegou primeiro e serve o
  // `PaymentTermDto` publicado. O financeiro as CONSOME — ver `lerCondicao` em
  // `titulos.ts` —, e tabela consumida não vira linha nova nesta lista: a
  // bateria descobre a tabela no catálogo do Postgres, então a segunda entrada
  // não somaria cobertura, só faria a lista dizer que o dono é outro.
  // Título ──< parcela ──< baixa. Os dois degraus levam `tenant_id` na FK, como
  // orçamento e pedido. `financial_settlements` nasce append-only por GRANT (só
  // SELECT e INSERT), pelo mesmo motivo de `stock_movements` e `audit_log`:
  // baixa é fato consumado, e corrigir é estornar, não reescrever.
  'financial_titles',
  'financial_installments',
  'financial_settlements',
  // A regra fiscal (0073). Por EMPRESA porque a regra depende do REGIME de quem
  // vende (Simples × regular) e da UF de origem, e não só da mercadoria: a
  // mesma peça, com o mesmo NCM, é tributada de um jeito na Vertz e de outro na
  // Via HF. Repare no que NÃO está aqui: `cfop`. O CFOP é lista NACIONAL — a
  // mesma "5102" significa a mesma coisa em toda a federação, e copiá-la por
  // empresa criaria N verdades para um número que tem uma só.
  // A FK para `catalog_lookups` (a operação fiscal) é SIMPLES pelo mesmo motivo
  // de `service_tenant` → `services`: não há `tenant_id` do outro lado para
  // levar junto.
  'tax_rules',
  // TESOURARIA (0065). Cinco por empresa, e `bank_branches` fica de fora pela
  // mesma razão de `banks` acima: a agência 1234 do Bradesco é a mesma para todo
  // mundo, e o que é da empresa é a CONTA que ela mantém lá.
  //
  // As cinco levam a chave COMPOSTA em cada FK entre elas, e `cash_movements`
  // carrega QUATRO: conta, caixa, transferência e centro de custo. A do centro
  // de custo é a que a conferência contra a `main` acrescentou — a PR #126
  // apontava `catalog_lookups` (kind `CENTRO_CUSTO`) porque `cost_centers`
  // (`0058`) não existia quando ela foi escrita, e uma FK simples ali deixaria o
  // movimento da empresa A se classificar no centro de custo da B. O RLS não
  // pega isso: ele filtra LINHA, não valida REFERÊNCIA.
  //
  // `chart_account_id` fica com FK SIMPLES para `catalog_lookups`, e **não é
  // porque `chart_of_accounts` não exista** — ela existe, na `0070`. Migração
  // roda por NÚMERO, e a `0065` roda antes da `0070`: referenciá-la daqui é erro
  // de execução, não escolha de modelagem. Sai numa migração posterior à `0070`.
  //
  // `cash_transfers` e `treasury_closings` nascem sem `UPDATE`/`DELETE` no
  // GRANT, como `commission_closing_entries`: transferência errada se estorna e
  // período fechado se reabre com linha nova. As quatro políticas continuam lá —
  // a lista aqui é sobre quem tem `tenant_id`, não sobre quem pode escrever.
  'bank_accounts',
  'cash_registers',
  'cash_transfers',
  'treasury_closings',
  'cash_movements',
  // PREÇO (0082, G9). As três penduram no FORNECEDOR, que é
  // `partners` — cadastro da ORGANIZAÇÃO —, então as FKs para ele são SIMPLES,
  // como as de `commission_tiers`. O que é por empresa é o PREÇO: o mesmo
  // fornecedor rende margens diferentes em duas empresas do grupo, e é essa
  // diferença que justifica a tabela existir.
  //
  // `variant_table_prices` é a segunda tabela por empresa com PK sem `id`
  // próprio — a primeira é `product_tenant`, e pela mesma razão: a linha não tem
  // identidade fora do par que a nomeia, e o contrato não publica `id` nela
  // porque o `PUT` substitui a lista inteira.
  //
  // Ela é também a única das três com `DELETE` no GRANT. "O fornecedor que não
  // veio no corpo deixa de ter tabela" só se cumpre apagando a linha; índice e
  // perfil se desativam, porque o orçamento emitido guarda o preço que saiu deles
  // e a linha apagada deixaria o histórico sem explicação.
  //
  // **`price_indexes` → `cost_profiles` é a FK COMPOSTA deste bloco**, e é a
  // única relação entre tabelas por empresa aqui: sem `tenant_id` nas duas
  // pontas, o índice da empresa A poderia apontar para o perfil da B — o RLS
  // filtra LINHA e não valida REFERÊNCIA. Ela é NULÁVEL de propósito (fornecedor
  // sem cascata nem crédito é caso real), e com nulo a constraint não é cobrada,
  // como o `environment_code` de `quote_items`.
  //
  // **`cost_profiles` entra sem as ROTAS dela**, que seguem em 501 com a
  // `web#335` como dona: este trilho é a metade VENDA. A tabela vem junto porque
  // o índice aponta para ela, e porque duplicar os sete campos de dedução daria
  // duas autoridades divergindo em silêncio — ver o cabeçalho da `0082`.
  'cost_profiles',
  'price_indexes',
  'variant_table_prices',
  // IMPRESSÃO (0083, 0084). As três guardam o que sai no PAPEL, e é a primeira
  // vez que dado deste repo atravessa a porta da rua num documento assinado.
  //
  // `print_settings` é singleton por empresa, como `installment_policy`.
  // `print_clauses` são as cláusulas comerciais, e a `0083` explica por que
  // empresa sem linha lê um MARCADOR DE PENDÊNCIA em vez de texto plausível.
  // `label_layouts` guarda medida de papel — e nasceu com metade do que o
  // desenho previa, porque o editor de posicionamento do legado tem zero linhas.
  'print_settings',
  'print_clauses',
  'label_layouts',
] as const

export type TabelaPorEmpresa = (typeof TABELAS_POR_EMPRESA)[number]
