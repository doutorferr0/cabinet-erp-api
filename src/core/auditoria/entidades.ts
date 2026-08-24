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
  // RECEBIMENTO (web#343). As duas acoes carregam trecho fixo depois do
  // parametro e declaram a tabela mesmo sendo a mesma do pai — herdar em
  // silencio e o que a guarda nao distingue de esquecer. Dono: G3, api#122.
  ['/api/goods-receipts/:id/check', 'goods_receipts'],
  ['/api/goods-receipts/:id/post', 'goods_receipts'],
  // As duas da LINHA do pedido (web#342): liberar o que se vendeu e separar o
  // que foi liberado. O trecho fixo vem depois de DOIS parametros, e sem linha
  // propria herdariam `orders` — o rastro diria que alguem alterou o PEDIDO,
  // quando o que mudou foi a linha do galpao. `order_fulfillments` e append-only
  // por GRANT desde a `0062`. Dono: G4, api#120.
  ['/api/orders/:id/items/:lineNumber/release', 'order_fulfillments'],
  ['/api/orders/:id/items/:lineNumber/pick', 'order_fulfillments'],
  // SEPARACAO E ENTREGA (web#342). As tabelas existem desde a `0062`. As tres
  // primeiras carregam trecho fixo DEPOIS do parametro e por isso precisam de
  // linha propria — sem elas herdariam `/api/deliveries` em silencio, que aqui
  // ate daria a tabela certa, e e exatamente por isso que a guarda nao aceita:
  // 'a mesma do pai' tem de ser decisao escrita. Dono: G4, api#120.
  ['/api/deliveries/:id/items', 'order_fulfillments'],
  ['/api/deliveries/:id/close', 'deliveries'],
  ['/api/deliveries/:id/cancel', 'deliveries'],
  // COMISSAO (web#337). As tabelas EXISTEM desde a `0044`, então estas linhas
  // trazem o nome de verdade em vez de irem para a lista de "sem tabela".
  //
  // **As três primeiras têm de vir AQUI, acima das famílias**, e não junto das
  // outras de comissão: `/api/orders`, `/api/employees` e `/api/partners` já
  // estão declaradas lá embaixo, e a primeira entrada que casa o prefixo vence.
  // Declaradas depois delas, estas seriam linhas MORTAS — e o efeito não seria um
  // teste vermelho: a participação gravaria rastro em `orders`, e o perfil de
  // comissão em `employees`/`partners`, funcionando e mentindo. Dono: G8, api#118.
  ['/api/orders/:id/participants', 'order_participants'],
  ['/api/employees/:id/commission-tiers', 'commission_tiers'],
  ['/api/partners/:id/commission-tiers', 'commission_tiers'],
  ['/api/technical-reserves/:id/cancel', 'technical_reserves'],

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
  ['/api/orders', 'orders'],
  ['/api/payment-terms', 'payment_terms'],
  ['/api/partners', 'partners'],
  ['/api/price-indexes', 'price_indexes'],
  ['/api/deliveries', 'deliveries'],
  ['/api/goods-receipts', 'goods_receipts'],
  // COMISSAO (web#337), as duas famílias próprias — ver o bloco das ações acima.
  ['/api/technical-reserves', 'technical_reserves'],
  ['/api/commissions/closings', 'commission_closings'],
  // Herdada do `sync:contract` que trouxe a `web#335`, não deste trilho: as seis
  // operações de `/api/cost-profiles` respondem 501 e estão nomeadas em
  // `AINDA_SEM_HANDLER`. A linha entra AGORA mesmo assim, pelo mesmo argumento de
  // `/api/services` acima — esta guarda varre o CONTRATO e não o mapa de rotas, e
  // a tabela já existe (`0082`), então declarar cedo é barato e deixar para
  // depois é o esquecimento que degrada o rastro em silêncio.
  // **A linha do `simulate` vem ANTES da família**, senão ela é inalcançável —
  // é a regra do último caso deste arquivo, e a mesma de `classificacao.ts`.
  //
  // `POST /api/cost-profiles/{id}/simulate` é o caso em que o padrão MENTE, e o
  // aviso fica aqui porque o handler ainda não existe: ele **não grava nada** —
  // roda a cascata e devolve custo e lucro decompostos (`CostSimulationDto`). O
  // verbo derivado do método seria `create`, e o rastro diria que alguém criou um
  // perfil de custo toda vez que a tela recalculasse uma margem: `audit_log` é
  // append-only por `GRANT`, então o que entrar ali não sai.
  //
  // Quem implementar o handler (trilho de CUSTO, web#335) decide entre as duas
  // saídas que o repo já tem: chamar `auditar(req, …)` com o verbo certo, ou não
  // deixar a mutação commitar rastro nenhum por não ser mutação. A tabela aponta
  // para `cost_profiles` porque é sobre ela que a simulação fala — apontar para
  // lugar nenhum reprovaria a guarda de tabela fantasma.
  ['/api/cost-profiles/:id/simulate', 'cost_profiles'],
  ['/api/cost-profiles', 'cost_profiles'],
  // A tabela de preço por variante (`0082`). **A linha é PRÓPRIA e não herda de
  // `/api/variants`** — e aqui isso é forçado pelo caminho, não por atenção: o
  // recurso é `/api/table-prices/{variantId}` justamente porque a matriz de
  // permissão casa por prefixo (ver `classificacao.ts`), e o efeito colateral
  // bom é que o rastro também não tem como cair na família errada.
  //
  // O `PUT` deriva `update`, que é o verbo certo: substituir a lista inteira de
  // tabelas de uma variante é uma alteração, não N criações. O `row_id` do
  // rastro é o `variantId` do caminho — a linha desta tabela não tem `id`
  // próprio (PK é o par variante×fornecedor), e o que identifica a mutação é a
  // variante cuja lista mudou.
  ['/api/table-prices', 'variant_table_prices'],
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
