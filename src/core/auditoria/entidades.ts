/**
 * Que ENTIDADE cada caminho de mutação mexe.
 *
 * O rastro precisa dizer "o quê", e "o quê" é uma tabela. O caminho HTTP não é a
 * tabela: `POST /api/quotes/{id}/order` mora na família do orçamento e escreve em
 * `orders`; `POST /api/employees/{id}/link` mora na do colaborador e escreve em
 * `employee_company`. Deduzir a tabela do prefixo daria, nesses dois, o nome
 * errado — e nome errado num registro append-only não se corrige depois.
 *
 * A tabela desta lista é o PADRÃO, e o handler pode dizer outra coisa
 * (`auditar(req, { tabela })`) quando souber melhor. O padrão existe para que
 * caminho novo nasça auditado sem ninguém lembrar: esquecer a linha aqui degrada
 * o rastro, nunca o apaga.
 *
 * ## Por que uma lista de prefixos, e não um mapa por operationId
 *
 * Mesmo motivo da matriz de `classificacao.ts`: operação nova num caminho já
 * conhecido nasce com a mesma entidade. `PATCH /api/tasks/{taskId}` chegar
 * amanhã com um `POST /api/tasks/{taskId}/reopen` não deve exigir cadastro.
 *
 * A primeira entrada que casar o PREFIXO vence, então a ordem importa e o mais
 * específico vem antes — `/api/quotes/:id/order` ANTES de `/api/quotes`, senão a
 * conversão viraria rastro em `quotes`.
 *
 * Os prefixos usam a forma do Fastify (`:id`), que é o que `req.routeOptions.url`
 * devolve, e não a do contrato (`{id}`). A guarda (`tests/auditoria.test.ts`)
 * converte uma na outra ao varrer o contrato — é ela que reprova caminho de
 * mutação sem linha aqui, e tabela que não existe no banco.
 */

/** O PREFIXO do caminho (forma do Fastify) e a tabela que ele mexe. */
export type EntradaDeEntidade = readonly [prefixo: string, tabela: string]

export const ENTIDADES: ReadonlyArray<EntradaDeEntidade> = [
  // --- as travessias: o caminho é de uma família, a escrita é de outra --------
  //
  // As quatro primeiras linhas são a razão de este arquivo existir. Sem elas o
  // rastro da conversão diria `quotes`, e "quem criou este pedido" não teria
  // resposta no log.
  ['/api/quotes/:id/order', 'orders'],
  ['/api/crm/opportunities/:id/quote', 'quotes'],
  ['/api/partners/:id/link', 'partner_tenant'],
  ['/api/employees/:id/link', 'employee_company'],

  // --- as AÇÕES que ficam na própria família ---------------------------------
  //
  // Estas quatro dizem o mesmo que a linha da família diria, e existem assim
  // mesmo. O motivo é a guarda: um caminho de AÇÃO herdando a tabela do pai é
  // indistinguível de um caminho de ação que ESQUECEU a linha — foi assim que
  // `/api/quotes/:id/order` passou verde sem a sua, herdando `quotes` do prefixo
  // e gravando a conversão na tabela errada.
  //
  // Por isso a regra é: caminho com trecho fixo depois do parâmetro declara a
  // sua tabela, mesmo quando a resposta é óbvia. Herdar em silêncio é o que a
  // guarda não sabe distinguir de esquecer.
  // IMPRESSÃO (api#163 fase A). As duas escritas de CONFIGURAÇÃO do impresso.
  // Elas ainda respondem 501 — o motor é a fase B —, e mesmo assim a linha entra
  // agora: a tabela existe (`0083`, `0084`), e o nome dela não é palpite sobre
  // trilho alheio. No dia em que o handler chegar, o rastro já sai certo.
  //
  // `PrintQuote` e `PrintProductLabels` NÃO aparecem aqui: são GET, e este mapa
  // é de mutação. Imprimir precisa deixar rastro (decisão do user, 2026-08-24),
  // mas por um caminho próprio — a borda só audita no `onSend` de escrita, e
  // fazer um GET passar por aqui exigiria a exceção que é da fase B.
  ['/api/print-settings', 'print_settings'],
  ['/api/label-layouts', 'label_layouts'],
  // O TIMBRE (`web#373`). A tabela é `tenants`, e o rastro dela importa mais que
  // o das duas de cima: `tenants` é GLOBAL e não tem RLS, então o `audit_log` é
  // o ÚNICO registro de quem mexeu na razão social e no CNPJ que saem carimbados
  // no papel do cliente. `payload` leva operação e identificadores, nunca
  // conteúdo — a tabela é append-only por `GRANT`.
  ['/api/company-letterhead', 'tenants'],
  // ═══ HERDADAS pelo `sync:contract` da FASE C do G10 (api#163) ═══
  //
  // Dois trilhos alheios, e **só entram as que têm TABELA de verdade** — o que
  // não tem fica em `SEM_HANDLER_E_SEM_TABELA`, na bateria. Nome de tabela
  // inventado grava rastro que aponta para lugar nenhum, e a guarda "toda tabela
  // do mapa existe no banco" reprova — com razão.
  //
  // FINANCEIRO e CAIXA (G7): a fase A já criou as cinco tabelas; falta o
  // handler. Declarar agora é de graça e evita o pior caso — o dia em que o
  // handler chegar e o rastro sair com a tabela marcada por `?`.
  ['/api/financial-titles/:id/cancel', 'financial_titles'],
  ['/api/financial-titles', 'financial_titles'],
  ['/api/financial-installments/:id/settlements', 'financial_settlements'],
  ['/api/financial-settlements/batch', 'financial_settlements'],
  ['/api/cash-movements/:id/reconcile', 'cash_movements'],
  ['/api/cash-movements', 'cash_movements'],
  ['/api/cash-transfers', 'cash_transfers'],
  // MULTIEMPRESA e PLANNER, herdados pelo `sync:contract` desta PR. As duas
  // linhas nomeiam tabela que EXISTE — `tenants` é a raiz do isolamento e
  // `plan_items` é o que o planner já lê. Não é palpite sobre trilho alheio: o
  // que falta nos dois casos é a rota, não o lugar de gravar.
  //
  // `/api/projects/:projectId/plan/items/:itemId` é a primeira escrita do
  // planner, e declara a sua tabela mesmo tendo trecho fixo depois do parâmetro:
  // a guarda não distingue herdar de esquecer.
  ['/api/projects/:projectId/plan/items/:itemId', 'plan_items'],
  ['/api/tenants', 'tenants'],
  // CICLO DE CREDENCIAL (`web#366`): dois caminhos de AÇÃO sobre `employees`,
  // que existe. Linha PRÓPRIA e não herança do pai — o caminho tem trecho fixo
  // depois do parâmetro, e herdar em silêncio é indistinguível de esquecer.
  // Aqui a tabela é a mesma do pai, e a linha existe para DIZER isso.
  ['/api/employees/:id/invite', 'employees'],
  ['/api/employees/:id/reset-password', 'employees'],
  ['/api/quotes/:id/cancel', 'quotes'],
  ['/api/orders/:id/cancel', 'orders'],
  ['/api/activities/:id/done', 'activities'],
  ['/api/crm/opportunities/:id/stage', 'crm_opportunities'],
  // O ciclo do documento, herdado do `sync:contract` desta PR (sem trilho no api
  // ainda). Caminho com trecho FIXO depois do parâmetro declara a sua tabela
  // mesmo quando a resposta é óbvia — herdar do pai em silêncio é o que a guarda
  // não distingue de esquecer.
  //
  // `TransferOrderProfessional` grava em `orders`, e a `0060` mostrou que a
  // escolha se sustenta: a transferência mexe em DUAS tabelas — fecha a vigência
  // em `order_professional_assignments` e move `orders.professional_id`. O
  // rastro diz `orders` porque é o DOCUMENTO que o operador acha que mudou; a
  // trilha é o efeito, e quem a lê parte do pedido.
  ['/api/orders/:id/conclude', 'orders'],
  ['/api/orders/:id/demo-return', 'orders'],
  ['/api/orders/:id/professional', 'orders'],
  ['/api/quotes/:id/revise', 'quotes'],
  // Compras (web#316/api#129). Ainda são 501, mas a guarda varre o contrato e
  // exige desde já a entidade correta de cada ação publicada.
  ['/api/purchase-orders/:id/cancel', 'purchase_orders'],
  ['/api/purchase-orders/:id/reschedule', 'purchase_orders'],
  ['/api/purchase-orders/:id/send', 'purchase_orders'],
  ['/api/purchase-requests/:id/cancel', 'purchase_requests'],
  // O bloco FÍSICO da venda (G4). As três primeiras são atos sobre a LINHA do
  // pedido, e a tabela do rastro é `order_fulfillments` e não `orders`: é lá que
  // o fato entra, e é por ela que alguém procura "quem liberou esta peça". O
  // cache em `order_items.quantity_*` é efeito, como a trilha de indicação é
  // efeito da transferência de profissional.
  //
  // Caminho com trecho FIXO depois do parâmetro declara a sua tabela mesmo
  // quando a resposta é óbvia — herdar do pai em silêncio é o que a guarda não
  // distingue de esquecer, e aqui herdar daria `orders` nas três.
  ['/api/orders/:id/items/:lineNumber/release', 'order_fulfillments'],
  ['/api/orders/:id/items/:lineNumber/pick', 'order_fulfillments'],
  ['/api/deliveries/:id/items', 'order_fulfillments'],
  // Estas duas mexem no ROMANEIO, não no log: fechar e cancelar escrevem em
  // `deliveries`. O `cancel` ainda chama `auditar` no handler para corrigir o
  // VERBO — o padrão derivaria `create` de um POST —, e o `close` não precisa:
  // o verbo derivado já é o certo pelo mesmo motivo errado, então a linha aqui é
  // o que garante a TABELA.
  ['/api/deliveries/:id/close', 'deliveries'],
  // COMISSÕES (web#337), herdadas pelo `sync:contract`. As três são caminho de
  // AÇÃO — trecho fixo depois do parâmetro —, então precisam de linha própria:
  // herdar do pai em silêncio é o que a guarda não distingue de esquecer.
  //
  // **AS TRÊS PASSARAM A NOMEAR A TABELA FILHA NA FASE B DO G8 (api#118)**, e é
  // o convite que o comentário anterior deixou funcionando. Elas apontavam para o
  // PAI (`orders`, `employees`, `partners`) por uma razão que envelheceu: dizia-se
  // que `order_participants` e `commission_tiers` não existiam em `migrations/` —
  // e a `0044` já as tinha criado. O que sustentava a escolha era, então, só o
  // fato de as três responderem 501: nada era gravado, e não havia o que mentir.
  //
  // Com o handler ligado há. `PUT /api/orders/:id/participants` não toca uma
  // linha de `orders`: apaga e regrava `order_participants` (e as faixas
  // congeladas em cascata). Rastro dizendo `orders` mandaria quem audita procurar
  // a mudança no documento, onde nada mudou — e `audit_log` é append-only por
  // `GRANT`, então nome errado ali não se corrige depois.
  ['/api/orders/:id/participants', 'order_participants'],
  ['/api/employees/:id/commission-tiers', 'commission_tiers'],
  ['/api/partners/:id/commission-tiers', 'commission_tiers'],
  ['/api/deliveries/:id/cancel', 'deliveries'],

  // A RT e o FECHAMENTO, da mesma FASE B. `/cancel` tem linha PRÓPRIA mesmo
  // dizendo o que o prefixo da família diria: caminho com trecho fixo depois do
  // parâmetro sem linha é indistinguível de caminho que esqueceu a sua, e foi
  // assim que a conversão do orçamento passou verde gravando na tabela errada.
  ['/api/technical-reserves/:id/cancel', 'technical_reserves'],
  ['/api/technical-reserves', 'technical_reserves'],
  // O fechamento grava DUAS tabelas na mesma transação — o cabeçalho e as linhas.
  // O rastro nomeia o cabeçalho porque é ele que tem o `id` que a resposta
  // devolve, e é por ele que se chega às linhas (`/closings/:id/entries`).
  ['/api/commissions/closings', 'commission_closings'],

  // --- sub-recursos: tabela própria, dentro do caminho do pai ----------------
  ['/api/crm/pipelines/:pipelineId/stages', 'crm_stages'],
  ['/api/partners/:partnerId/contacts', 'partner_contacts'],
  ['/api/products/:productId/variants', 'product_variants'],
  ['/api/variants/:variantId/stock-movements', 'stock_movements'],

  // --- as famílias, uma linha cada -------------------------------------------
  ['/api/activities', 'activities'],
  ['/api/catalog-lookups', 'catalog_lookups'],
  ['/api/crm/lost-reasons', 'crm_lost_reasons'],
  ['/api/crm/opportunities', 'crm_opportunities'],
  ['/api/crm/pipelines', 'crm_pipelines'],
  ['/api/employees', 'employees'],
  ['/api/installment-policy', 'installment_policy'],
  ['/api/deliveries', 'deliveries'],
  ['/api/orders', 'orders'],
  ['/api/payment-terms', 'payment_terms'],
  ['/api/partners', 'partners'],
  ['/api/price-indexes', 'price_indexes'],
  // A tabela de preco por variante (`0082`). A linha e PROPRIA e nao herda de
  // `/api/variants` — e aqui isso e forcado pelo CAMINHO, nao por atencao: o
  // recurso e `/api/table-prices/{variantId}` porque a matriz casa por prefixo
  // (ver `classificacao.ts`), e o efeito colateral bom e que o rastro tambem nao
  // tem como cair na familia errada.
  //
  // O `PUT` deriva `update`, que e o verbo certo: substituir a lista inteira de
  // tabelas de uma variante e uma alteracao, nao N criacoes. O `row_id` sai do
  // `variantId` do caminho — a linha desta tabela nao tem `id` proprio (a PK e o
  // par variante x fornecedor), e o que identifica a mutacao e a variante cuja
  // lista mudou.
  ['/api/table-prices', 'variant_table_prices'],
  // **A linha do `simulate` vem ANTES da familia**, senao ela e inalcancavel.
  //
  // `POST /api/cost-profiles/{id}/simulate` e o caso em que o padrao MENTE, e o
  // aviso fica aqui porque o handler ainda nao existe: ele **nao grava nada** —
  // roda a cascata e devolve custo e lucro decompostos (`CostSimulationDto`). O
  // verbo derivado do metodo seria `create`, e o rastro diria que alguem criou um
  // perfil de custo toda vez que a tela recalculasse uma margem. `audit_log` e
  // append-only por `GRANT`: o que entra ali nao sai.
  //
  // Quem implementar o handler (trilho de CUSTO, web#335) decide entre as duas
  // saidas que o repo ja tem: chamar `auditar(req, ...)` com o verbo certo, ou nao
  // deixar a mutacao commitar rastro nenhum por nao ser mutacao. A tabela aponta
  // para `cost_profiles` porque e sobre ela que a simulacao fala — apontar para
  // lugar nenhum reprovaria a guarda de tabela fantasma.
  ['/api/cost-profiles/:id/simulate', 'cost_profiles'],
  ['/api/cost-profiles', 'cost_profiles'],
  ['/api/products', 'products'],
  ['/api/purchase-orders', 'purchase_orders'],
  ['/api/purchase-requests', 'purchase_requests'],
  ['/api/quotes', 'quotes'],
  ['/api/roles', 'org_roles'],
  // Herdado do `sync:contract` da api#103 (pagamento), não deste trilho: a
  // `web#308` publicou `/api/services` e o handler ainda não existe — as três
  // operações respondem 501, nomeadas em `AINDA_SEM_HANDLER` com dono na issue
  // #101.
  //
  // A linha entra AGORA mesmo assim, e não junto com o handler, porque esta
  // guarda varre o CONTRATO e não o mapa de rotas: caminho de mutação publicado
  // sem entidade reprova aqui, tenha handler ou não. E é o que se quer — a
  // tabela (`services`, da `0034`) já existe, então declarar cedo é barato e
  // deixar para depois é o esquecimento que degrada o rastro em silêncio.
  ['/api/services', 'services'],
  ['/api/stock-locations', 'stock_locations'],
  ['/api/tasks', 'tasks'],
  ['/api/todos', 'todos'],
  ['/api/works', 'works'],

  // --- as três famílias que o `sync:contract` do G13 trouxe ------------------
  //
  // Não são deste trilho: o contrato publicou serviços (web#308) e pagamento
  // (web#307) antes de existir handler aqui, e a guarda cobra linha para todo
  // caminho de MUTAÇÃO de domínio. Sem elas, a primeira escrita implementada
  // gravaria rastro com `?` no lugar do nome da tabela — o improviso que este
  // arquivo marca justamente para não passar por declaração.
  //
  // As tabelas são as que as migrações já criaram (`services`, `0034`) ou as
  // que o trilho vai criar com o nome do recurso. Linha adiantada é barata; o
  // que custa é rastro anônimo em tabela append-only, que não se corrige depois.
]

/**
 * A tabela do caminho, e se ela foi DECLARADA ou improvisada.
 *
 * Caminho sem linha na lista não pode derrubar a mutação — `table_name` é
 * `NOT NULL` e um `null` aqui viraria 500 numa escrita que o operador já viu
 * funcionar. Mas também não pode passar por declaração: o improviso sai marcado
 * com `?` na frente, que é ilegível como nome de tabela de propósito. Quem ler o
 * log vê que faltou linha; quem roda o CI reprova antes, na guarda.
 */
export function entidadeDoCaminho(url: string): { tabela: string; declarada: boolean } {
  const casada = ENTIDADES.find(([prefixo]) => url.startsWith(prefixo))
  if (casada) return { tabela: casada[1], declarada: true }
  return { tabela: `?${ultimoTrechoFixo(url)}`.slice(0, 63), declarada: false }
}

/**
 * O que sobra do caminho depois do prefixo que casou. `null` se não casou nada.
 *
 * Existe para a GUARDA, e é ela quem dá sentido a isto: um resto que contém
 * trecho FIXO (`/:id/cancel`, e não `/:id`) é um caminho de ação herdando a
 * tabela do pai — que pode estar certo e pode ser a linha que faltou. A guarda
 * não sabe qual dos dois é, e é por isso que exige a linha explícita.
 */
export function restoDepoisDoPrefixo(url: string): string | null {
  const casada = ENTIDADES.find(([prefixo]) => url.startsWith(prefixo))
  return casada ? url.slice(casada[0].length) : null
}

/** O último trecho do caminho que não é parâmetro — o nome mais próximo de um recurso. */
function ultimoTrechoFixo(url: string): string {
  const fixos = url.split('/').filter((t) => t !== '' && !t.startsWith(':'))
  return fixos.at(-1) ?? 'desconhecido'
}
