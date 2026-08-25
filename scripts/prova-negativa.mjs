/**
 * A prova negativa: desliga o RLS de propósito e EXIGE que a bateria fique
 * vermelha — e agora exige QUANTO vermelho.
 *
 * Sem isto, "testes de isolamento verdes" não significa nada. O modo de falha é
 * traiçoeiro justamente porque é silencioso: rodando como dono, ou contra um
 * banco sem política, os mesmos testes passam com folga. Foi o item nº1 da lista
 * "o que efetivamente deu trabalho" no repo de referência.
 *
 * Dois modos, um por perna do tripé (ver `migrations/0002_rls_multiempresa.sql`):
 *
 *   rls-off    política fora — `DISABLE ROW LEVEL SECURITY`
 *   sem-force  política presente e inútil — sem `FORCE`, com a app conectando
 *              como DONO do schema. É assim que a armadilha aparece na vida real.
 *
 * POR QUE UM PISO, E NÃO SÓ "SAIU DIFERENTE DE ZERO": exigir apenas que o
 * processo reprove faz UMA asserção quebrada bastar. Se a cobertura desabar de
 * 31 casos para 1 — tabela nova sem caso próprio, `beforeAll` que estoura antes
 * do resto, arquivo renomeado — o script continua saindo 0 e ninguém fica
 * sabendo. A bateria estaria medindo a própria existência, não a própria força.
 *
 * A contagem sai do reporter JSON do vitest, não de texto colorido: formato de
 * saída humana muda de versão para versão, e uma expressão que para de casar
 * conta zero em silêncio — que é exatamente o defeito que este piso existe para
 * pegar.
 *
 * O piso é EXATO, não margem folgada. Cair abaixo reprova por perda de
 * cobertura; passar por cima também reprova, pedindo o número novo no MESMO
 * commit. Aviso que não reprova é o defeito de novo, um andar acima: os números
 * 10 e 17 que a memória guardava ficaram 12 e 14 atrás da realidade justamente
 * porque nada os cobrava.
 *
 * Este script sai 0 quando os DOIS modos reprovam derrubando EXATAMENTE o piso
 * de asserções. Verde aqui = a bateria sabe ficar vermelha, sabe ficar vermelha
 * na largura toda, e o repo sabe qual é essa largura.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * O piso mora aqui, versionado. Números MEDIDOS na branch da `0034`
 * (2026-08-22), depois do rebase na `main` que trouxe a `0033` e a `0035`: com
 * as 28 tabelas por empresa de `src/core/tenancy/tabelas.ts` e as migrações até
 * a `0035`, `tests/isolamento.test.ts` tem 52 casos, `rls-off` derruba 28 e
 * `sem-force` derruba 38.
 *
 * A subida de 25→28 e 35→38 é o SERVIÇO (`0034`): três tabelas por empresa
 * novas, com os três casos de RECORTE que a sabotagem derruba — o preço que não
 * atravessa, o UPDATE que não repreça o serviço da vizinha, e a grade de serviço
 * do documento, que é uma quarta porta para o mesmo orçamento.
 *
 * **A `0075` reescreveu esses casos e NÃO mexeu no piso — medido nos dois modos,
 * antes e depois dela, sobre a `main` de 23/08 (52 e 78).** Ela pôs o cadastro
 * por empresa (`services` ganhou `tenant_id` e RLS; `service_tenant` deixou de
 * existir), então o caso do PREÇO
 * virou o caso do CADASTRO e o do `UPDATE` mudou de tabela — a mesma quantidade
 * de asserções que a sabotagem derruba, em cima de outra tabela. Piso parado com
 * migração no meio é resultado, não descuido: quem trocar a forma de novo tem de
 * medir outra vez, porque só a medição distingue "igual" de "não conferi".
 *
 * **Os casos de FK NÃO entram nesta conta, pela razão de sempre:**
 * `fk_quote_service_items_quote`/`fk_order_service_items_order` e
 * `fk_quote_service_items_service` recusam o cruzamento mesmo com a política
 * desligada, porque integridade referencial ignora RLS.
 *
 * A subida anterior, de 34→35 (só em `sem-force`), foi a origem do movimento
 * (`0035`): a lista de append-only por GRANT ganhou `UPDATE stock_movements SET source_type`
 * — reclassificar a origem de um movimento já gravado é exatamente o que dá
 * vontade de "corrigir depois". `rls-off` NÃO se mexe, e é o esperado: o que
 * recusa ali é privilégio de tabela, não política, então desligar o RLS não
 * abre a porta. Só o modo em que a app conecta como DONO do schema a abre — e é
 * essa a diferença entre proteger o histórico por GRANT e "protegê-lo" por
 * trigger ou política de UPDATE, que quem tem a credencial contorna.
 *
 * As DUAS colunas novas da `0035` (`source_type`/`source_id` no kardex,
 * `quantity_allocated` no saldo) não trazem tabela por empresa nova, então não
 * há caso de RECORTE novo a contar: as três tabelas de estoque já tinham o
 * seu.
 *
 * A subida antes dela, de 23→25 e 32→34, foi a dimensão DEPÓSITO (`stock_locations` e
 * `stock_balances`, `0030`): duas tabelas por empresa novas, com os dois casos
 * de RECORTE que a sabotagem derruba — a árvore mais o saldo que pende dela, e
 * o UPDATE que não alcança o depósito da vizinha.
 *
 * **Os três casos de FK composta da mesma migração NÃO entram nesta conta, e
 * isso é o esperado:** integridade referencial ignora RLS sempre, então
 * `fk_stock_locations_parent`, `fk_stock_balances_location` e
 * `fk_stock_movements_location` continuam recusando o cruzamento mesmo com a
 * política desligada. Eles passam sob sabotagem porque medem outra trava — a
 * mesma razão pela qual os casos de FK do orçamento e do plano nunca entraram.
 *
 * A subida anterior, de 22→23 e 31→32, foi a `works` (obra do cliente, `0027`).
 *
 * A de 28→29 e 38→39 é COMPRAS (`0037`/`0038`), e o tamanho dela diz algo: três
 * casos novos entraram na bateria e só UM subiu o piso. Os outros dois medem a
 * chave composta de três colunas e o índice único de origem — trancas de
 * INTEGRIDADE, que continuam recusando com o RLS desligado, exatamente como os
 * casos de FK do orçamento e do plano. Piso que subisse 3 aqui estaria contando
 * como cobertura de isolamento o que não é.
 *
 * Nas duas vezes foi o CI que cobrou o número novo — o script reprovou com
 * "troque para N em MODOS, neste mesmo commit", que é exatamente o que ele
 * existe para fazer.
 *
 * O piso é o número medido, e a conferência é por IGUALDADE: qualquer caso que
 * pare de reprovar sob sabotagem é perda de cobertura, e perda de cobertura tem
 * de aparecer no CI, não numa revisão. Subiu a cobertura? O CI fica vermelho até
 * o número novo entrar AQUI, no mesmo commit — a mensagem diz qual é.
 *
 * **34 → 36 e 44 → 46 em 2026-08-22 (G13):** a `0037` trouxe
 * `order_professional_assignments`, e com ela dois casos próprios em
 * `isolamento.test.ts` — a trilha do vizinho não é lida, e o `UPDATE` da abacaxi
 * não fecha a vigência da uva. O segundo é o que só tabela com `UPDATE` no
 * GRANT exercita: `USING` da política de UPDATE. Os dois modos subiram DOIS,
 * que é o esperado — casos que reprovam nos dois tipos de sabotagem.
 *
 * Histórico: a memória do projeto guardava 10 (`rls-off`) e 17 (`sem-force`),
 * medidos ANTES da fila de migrações `0016`–`0020` entrar. Os casos novos de
 * pedido, ambiente, item, atividade, movimento de estoque e oportunidade
 * explicam a subida; o modo `sem-force` ainda leva por cima os 9 casos do
 * bloco 4, que só caem quando a app conecta como dono do schema.
 */
// Re-medido em 24/08/2026, com a `0082` (G9, metade VENDA): 62 → 68 e 88 → 94.
// **Cinco casos novos, CINCO pontos em CADA modo — e a simetria é que diz o que
// eles são.** Os cinco de `price_indexes`/`variant_table_prices` medem RECORTE,
// não chave estrangeira: as duas tabelas apontam para `partners` e
// `product_variants`, que são cadastro da ORGANIZAÇÃO e portanto têm FK SIMPLES
// — não há chave composta para recusar nada com o RLS desligado. Quem tranca é
// só a política, então os cinco caem nos dois modos.
//
// A `cost_profiles` entrou depois, no mesmo trilho, e acrescentou UM por modo com
// DOIS casos novos — e a assimetria é a de sempre: o de RECORTE (o perfil da uva
// não aparece para a abacaxi) cai nos dois modos, e o de FK COMPOSTA (o índice da
// abacaxi apontando para o perfil da uva) não cai em nenhum, porque quem o recusa
// é a chave estrangeira e ela não depende de RLS. Somar os dois modos e conferir
// o total teria acertado por sorte.
//
// O caso do DELETE merece nota: ele é o único do repo que mede a política de
// DELETE de uma tabela que tem `DELETE` no GRANT por necessidade (o `PUT`
// substitui a lista inteira de tabelas de preço). Com o RLS desligado, o
// `DELETE` da abacaxi apaga a linha da uva e o `rowCount` deixa de ser zero —
// que é exatamente a reprovação que se quer ver.
const MODOS = [
  // Medido em 22/08/2026, com a `0048` (pagamento) e a fundação de compras:
  // 28 → 35 e 38 → 45.
  //
  // **E RE-MEDIDO no mesmo dia, no rebase do G13: 34 → 36 e 44 → 46.** Os dois
  // casos novos são da `0037` (`order_professional_assignments`), e o número
  // saiu de `pnpm test:prova-negativa` DEPOIS do rebase — não da soma. Somar
  // 30+6 daria 36 por coincidência aritmética, e o piso teria acertado sem
  // ninguém ter medido. O piso é serial: quem rebaseia, re-mede.
  //
  // As cinco tabelas por empresa do bloco de pagamento (`payment_terms`,
  // `payment_term_installments`, `installment_policy`, `quote_installments`,
  // `order_installments`) trouxeram **seis asserções novas em cada modo** — os
  // seis casos de `isolamento.test.ts` mais o plano semeado em todo documento de
  // teste, que faz o recorte do orçamento ser conferido também pela porta das
  // parcelas.
  //
  // Re-medido em 22/08/2026, com a `0044` (participação e comissão): 34 → 36 e
  // 44 → 46. **Cinco casos novos, DOIS pontos de piso, e a diferença é o que a
  // sabotagem sabe fazer:** os três casos de FK COMPOSTA (participante no pedido
  // alheio · faixa no participante alheio · linha no fechamento alheio) seguem
  // reprovando com o RLS desligado, porque quem os recusa é a chave estrangeira,
  // não a política. Sobem o piso só os dois que dependem do recorte — a leitura
  // das quatro tabelas de dinheiro de pessoa e o UPDATE no perfil da vizinha.
  //
  // Compras acrescenta mais UMA reprovação por modo. Os outros dois casos novos
  // medem FK composta e índice único, que continuam recusando mesmo sem RLS e
  // portanto não contam como cobertura de isolamento.
  //
  // Re-medido em 23/08/2026, com a `0047` (recebimento de compra): 37 → 38 e
  // 47 → 48. **Três casos novos, UM ponto de piso**, e a diferença é a de
  // sempre: sobe o piso só o que depende do RECORTE — a leitura do cabeçalho e
  // da grade conferida da vizinha. Os outros dois (recebimento apontando
  // depósito alheio · linha conferida pendurada em recebimento alheio) medem FK
  // COMPOSTA, e a chave estrangeira recusa com o RLS desligado do mesmo jeito.
  //
  // Re-medido em 23/08/2026, com a `0062` (separação e entrega): 38 → 40 e
  // 48 → 52. **Seis casos novos, e a subida é 2 e 4** — a assimetria diz de que
  // tipo é cada tranca, e é por isso que somar os dois modos e conferir o total
  // acertaria por sorte:
  //
  //   · os DOIS de recorte (romaneio e fato físico da vizinha na leitura; o
  //     UPDATE que fecharia o romaneio alheio) caem nos dois modos — é política;
  //   · os DOIS de FK composta (romaneio pendurado em pedido alheio · fato
  //     físico pendurado em item alheio) caem só em `sem-force`, porque quem os
  //     recusa é a chave estrangeira, e ela não depende de RLS;
  //   · as DUAS linhas append-only de `order_fulfillments` não somam em modo
  //     nenhum: quem as recusa é o `GRANT`, que nenhuma das duas sabotagens
  //     desliga. Contá-las como cobertura de isolamento seria contar errado.
  //
  // O `39`/`51` medido antes, em `p1/g4-entrega-rebase-0062`, era contra a `main`
  // `cc7ccd0` — sem a `b8b6306` (G3), que mexeu em `prova-negativa.mjs` e trouxe
  // tabela por empresa. A diferença de UM por modo entre as duas medições é
  // exatamente o G3, e ela foi MEDIDA aqui, não recomposta por soma.
  //
  // Re-medido MAIS UMA VEZ no mesmo dia, com a `0060` (ciclo do documento de
  // venda), depois do merge da `main` com a entrega: 40 → 42 e 52 → 54. **Dois
  // casos novos, DOIS pontos em cada modo**, e desta vez os dois contam — a
  // trilha de indicação entra com a LEITURA da vizinha e com o `UPDATE` que
  // fecharia a vigência dela, e os dois dependem do RECORTE, que é o que a
  // sabotagem desliga. Tabela com `UPDATE` no GRANT é o que exercita o `USING`
  // da política de UPDATE, eixo que as append-only (`audit_log`, fechamento de
  // comissão, `order_fulfillments`) não alcançam.
  //
  // Este par saiu de execução DEPOIS do merge, e não da soma do que cada trilho
  // media sozinho — pelo mesmo motivo que o bloco acima explica.
  //
  // Re-medido em 23/08/2026, com a `0042` (documentos de estoque), sobre a
  // `0060` acima: 42 → 43 e 54 → 61.
  //
  // **A ASSIMETRIA é o que este par diz**, e ela separa as duas travas que a
  // bateria mede: `rls-off` sobe UM — o caso de recorte dos quatro documentos, o
  // único que a política desligada deixa vazar —, enquanto `sem-force` sobe
  // SETE, porque leva junto os seis comandos novos de append-only por GRANT
  // (`stock_transfers` e `stock_transfer_items` inteiros, mais o DELETE das duas
  // de contagem) e o caso de catálogo, que passa a cobrar `FORCE` em quatro
  // tabelas a mais. Privilégio reprova onde a app conecta como DONO; política
  // reprova onde ela é desligada. Nunca no mesmo lugar.
  //
  // **Este par foi medido QUATRO vezes, em quatro bases diferentes, e o número
  // acima é o da última:** 28/38 → 29/45, 38/48 → 39/55, 40/52 → 41/59 e
  // 42/54 → 43/61. O DELTA foi +1/+7 nas quatro — o esperado, porque ele depende
  // das tabelas DESTA migração e não da base.
  //
  // **E mesmo com o delta estável o número foi MEDIDO de novo a cada rebase.**
  // Delta que se repete é motivo para conferir, nunca para transportar: no dia
  // em que a base trouxer tabela que interaja com estas quatro, a soma acerta na
  // véspera e erra calada no dia seguinte — e o erro entra como piso, que é o
  // lugar onde ninguém mais olha.
  // Re-medido MAIS UMA VEZ, com a `0058` (listas de apoio com estrutura própria)
  // sobre a `main` que já tinha a `0060`: 42 → 45 e 54 → 57. **Entraram CINCO
  // casos e só TRÊS sobem o piso**, e a diferença é o que a sabotagem sabe
  // fazer: sobem os que dependem do recorte de `cost_centers` (leitura + UPDATE ·
  // DELETE · INSERT em nome da outra empresa). Os outros dois continuam verdes
  // com o RLS desligado, por motivos OPOSTOS — "o mesmo nome nas duas empresas"
  // é recusado pelo índice único, que não é política; e "as outras quatro listas
  // são compartilhadas" mede a AUSÊNCIA de recorte em `cities`, `banks`,
  // `units_of_measure` e `finishes`, que desligar o RLS não muda. Esse último é o
  // caso que reprova quem lhes der `tenant_id` amanhã por simetria.
  //
  // **Medido de novo a CADA rebase, nunca somado:** esta branch já mediu 40/50
  // contra a `main` de antes da `0047`, 41/51 contra a de antes da `0062` e
  // 43/55 contra a de antes da `0060`. O delta próprio é sempre +3 por modo, e
  // ainda assim o número final muda toda vez — é o que "o piso é serial"
  // significa na prática.
  //
  // Medido de novo com a `0058` sobre a `main` que já tinha a `0042`
  // (documentos de estoque): 44 → 46 e 62 → 64. **Cinco casos novos, DOIS pontos
  // por modo aqui** — e a diferença entre este par e o +3 das medições
  // anteriores desta mesma branch é a prova de que o piso é SERIAL: os casos são
  // os mesmos, o que mudou foi o vizinho. Sobem os que dependem do recorte de
  // `cost_centers`; não sobem "o mesmo nome nas duas empresas" (índice único,
  // não política) nem "as outras quatro listas são compartilhadas" (mede a
  // AUSÊNCIA de recorte em `cities`, `banks`, `units_of_measure` e `finishes`).
  //
  // Esta branch mediu 40/50, 41/51, 43/55, 45/57 e agora 46/64, sempre com o
  // MESMO diff. Somar o próprio delta ao número do vizinho acertaria por sorte.

  //
  // Re-medido em 23/08/2026, com a `0069` (ajuste em lote e requisição de
  // consumo interno), sobre a base que já tinha a `0058`: **medido QUATRO vezes
  // enquanto a branch esperava merge — 44/70, 47/73 e 48/74 —, porque a `main`
  // andou entre cada tentativa. O número que vale é sempre o da última base.**
  //
  // **+1 e +9 sobre a base, e a assimetria é ainda mais larga que a da `0042`**
  // — porque as quatro tabelas novas são TODAS append-only, e append-only é
  // privilégio, não política. `rls-off` sobe UM: o único caso de recorte (as
  // quatro invisíveis para a vizinha). `sem-force` sobe NOVE: os OITO comandos
  // novos de append-only por GRANT (`UPDATE` e `DELETE` de cada uma das quatro)
  // mais o caso de catálogo, que passa a cobrar `FORCE` em quatro tabelas a
  // mais.
  //
  // Ler isto ao contrário é o erro que o piso existe para pegar: quem visse
  // "+9 no sem-force" e concluísse "a cobertura de isolamento subiu 9" estaria
  // contando GRANT como política. O que protege as quatro do vazamento entre
  // empresas é UM caso; o resto protege o histórico de ser reescrito, que é
  // outra coisa e cai noutro modo.
  //
  // Re-medido em 23/08/2026, com a `0070`/`0071` (financeiro): 48 → 52 e
  // 74 → 78. **Sete casos novos, QUATRO pontos em cada modo**, e a subida igual
  // nos dois diz de que tipo são: título, parcela, baixa e os cadastros de apoio
  // são tabela por empresa COM política, e política cai nas duas sabotagens.
  // Onde a subida sai desigual é quando entram FKs compostas ou `GRANT`
  // append-only, que recusam sem RLS nenhum.
  //
  // **Três tabelas que este trilho trazia não entram na conta, porque não são
  // dele:** `payment_terms` e `payment_term_installments` já eram da `0048`, e
  // `cost_centers` da `0058`. O financeiro as consome.
  //
  // **O +4/+4 se repetiu em QUATRO medições desta mesma branch** (40/52, 46/64,
  // 47/65 e agora 48/74 como ponto de partida), com o mesmo diff e `main`s
  // diferentes — a fila mergeou seis PRs enquanto esta esperava. Isso continua
  // não autorizando somar: o número aqui saiu de execução contra ESTA `main`.
  //
  // Re-medido em 23/08/2026, com a `0072`/`0073` (fiscal): 52 → 54 e 78 → 80.
  // **Três casos novos, DOIS pontos por modo**, e o que NÃO subiu é a parte
  // interessante: `cfop` é tabela NACIONAL, sem `tenant_id` e sem política, e o
  // caso que a cobre prova justamente que as duas empresas veem a MESMA "5102".
  // Ausência de recorte não vira cobertura de isolamento — "consertar" o número
  // para cima aqui seria contar como trava o que é desenho.
  //
  // Quem sobe são os dois de `tax_rules`: a mesma peça, com o mesmo NCM, sai a
  // 18% numa empresa e 12% na outra, e uma linha vazando ali não daria erro em
  // lugar nenhum — daria imposto errado num documento plausível.
  // Re-medido em 23/08/2026, com a `0065` (tesouraria), sobre a `main` `e89d163`
  // — a que já tem o FINANCEIRO da `0070`/`0071`: 52 → 55 e 78 → 81. **Cinco
  // casos novos e TRÊS sobem o piso, nos dois modos.**
  //
  // A repartição é a de sempre, e vale registrá-la porque ela se repete a cada
  // migração por empresa:
  //
  //   · sobem os TRÊS de RECORTE — o extrato da vizinha na leitura, o `INSERT` de
  //     conta em nome da outra empresa (`WITH CHECK`) e o `UPDATE` da conciliação
  //     que alcançaria o movimento alheio (`USING`). Os três dependem da política,
  //     que é o que as duas sabotagens desligam;
  //   · NÃO sobem os DOIS de FK COMPOSTA (movimento classificado no centro de
  //     custo da vizinha · perna pendurada na transferência dela). A chave
  //     estrangeira recusa com o RLS desligado do mesmo jeito — ela não é
  //     política, e contá-la como cobertura de isolamento seria contar errado.
  //
  // **A simetria +3/+3 é o resultado esperado AQUI, e não contradiz a assimetria
  // da `0042`:** nenhum dos cinco casos exercita append-only por GRANT, que é o
  // eixo em que `sem-force` sobe sozinho. `cash_transfers` e `treasury_closings`
  // são append-only, mas os casos que as tocam entram pela porta de
  // `cash_movements` — quem as recusaria é o `GRANT`, que nenhuma sabotagem
  // desliga.
  //
  // **Medido QUATRO vezes, em quatro bases, e o número acima é o da quarta** — o
  // MESMO diff, quatro `main`s diferentes, porque a fila mergeou seis PRs
  // enquanto esta esperava:
  //
  //   `d9c2879` (antes da devolução)           46 → 49 e 64 → 67
  //   `497b5d5` (com a `0063`)                 47 → 50 e 65 → 68
  //   `e89d163` (com o financeiro `0070`/`71`) 52 → 55 e 78 → 81
  //   `8030810` (com o fiscal `tax_rules`)     54 → 57 e 80 → 83
  //
  // O delta foi +3/+3 nas quatro, e isso NÃO autoriza somar na próxima: o delta
  // que confere hoje vira piso errado no dia em que a base trouxer tabela que
  // interaja com estas cinco — e o erro entra como piso, que é o lugar onde
  // ninguém mais olha. O piso é serial: quem rebaseia, re-mede.
  // Re-medido em 23/08/2026, contra a `main` na `0057` (cc7ccd0): 37 → 38 e
  // 47 → 48, de 70 casos. O gatilho NÃO foi migração nova — foi a auditoria das
  // 42 tabelas de `src/core/tenancy/tabelas.ts` contra os nomes citados em
  // `tests/isolamento.test.ts`, que achou `order_installments` como a ÚNICA sem
  // caso próprio. Ela nasceu na `0048` junto com `quote_installments`, mas só o
  // orçamento teve o plano semeado no helper; o pedido, não. A varredura de
  // catálogo cobria a tabela — RLS, FORCE, 4 políticas — e por isso a lacuna
  // atravessou nove migrações verde: **varredura confere POLÍTICA, não confere
  // RECORTE.** O piso por igualdade também não a via, porque piso mede o que a
  // bateria tem, não o que ela deveria ter.
  //
  // Dois casos novos, UM ponto de piso em cada modo, pela razão de sempre: o
  // recorte do plano do pedido cai sob sabotagem, e a FK composta
  // (`fk_order_installments_order`) segue recusando com o RLS desligado, porque
  // integridade referencial ignora política.
  //
  // **Re-medido em 23/08/2026 no rebase sobre a `main` `024aed8`** — a que já
  // tem a tesouraria (`0065`) e o fiscal (`0072`/`0073`), com o piso em 57/83:
  // **57 → 58 e 83 → 84, de 118 casos.** O delta próprio continua +1/+1, e o
  // número saiu de `pnpm test:prova-negativa` contra ESTA base, não da soma do
  // delta com o piso do vizinho. É a regra do arquivo aplicada a ele mesmo: o
  // piso é serial, quem rebaseia re-mede — e o delta que confere hoje é motivo
  // para conferir, nunca para transportar.
  //
  // Re-medido em 24/08/2026, com a `0080` (o ajuste da condição de pagamento por
  // GRUPO DE PRODUTO), sobre a `main` `74b9c74`: **58 → 62 e 84 → 88, de 123
  // casos.**
  //
  // **Cinco casos novos, QUATRO pontos em cada modo, e o que NÃO sobe é o que
  // ensina.** Sobem os quatro eixos da política — leitura, INSERT em nome da
  // outra empresa, UPDATE que zeraria o desconto alheio e DELETE que o apagaria.
  // O quinto (`ajuste da abacaxi não pende da condição da uva`) mede a FK
  // COMPOSTA `fk_payment_term_group_adjustments_term`, e ela continua recusando
  // com o RLS desligado nos DOIS modos: integridade referencial ignora política
  // sempre. Contá-lo como cobertura de isolamento seria contar errado — é a
  // mesma leitura que a `0044`, a `0047` e a `0062` já fizeram aqui.
  //
  // **`DELETE` tem eixo próprio nesta tabela porque ela TEM `DELETE` no `GRANT`**,
  // ao contrário de `payment_terms`: o `PUT` integral apaga e regrava os ajustes.
  // A porta está aberta de propósito, e o que a fecha para o vizinho é só a
  // política — que é exatamente o que a sabotagem desliga.
  //
  // O par saiu de `pnpm test:prova-negativa` contra ESTA base, não da soma.
  // Re-medido em 24/08/2026, com os quatro casos de `cost_profiles` da api#187
  // (perfil de custo, metade CUSTO do G9): 68 → 71 e 94 → 98.
  //
  // **A TABELA é da `0082` (api#189, metade VENDA) — os CASOS são daqui.** Foi a
  // outra metade do mesmo trilho que criou `cost_profiles`, porque o índice
  // precisava da FK composta para ela, e declarou por escrito que a tabela
  // entrava "sem as ROTAS dela". Este PR traz as rotas e, com elas, os quatro
  // eixos que faltavam medir.
  //
  // **+3 num modo e +4 no outro, e a assimetria tem causa nomeada.** Três são
  // eixos de POLÍTICA e sobem nos dois: leitura (`USING` do SELECT) · gravar em
  // nome da outra (`WITH CHECK` do INSERT) · editar o desconto alheio (`USING` do
  // UPDATE). O quarto mede `GRANT`: `cost_profiles` não concede `DELETE` — perfil
  // se DESATIVA, e o contrato não publica `DELETE` em caminho nenhum (§9, padrão
  // 8). Sob `rls-off` ele fica VERDE, porque desligar política não devolve
  // privilégio que nunca foi concedido; sob `sem-force` ele cai, porque ali a
  // aplicação conecta como dono do schema e o dono apaga.
  //
  // O delta +3/+4 se manteve em TRÊS bases diferentes desta mesma PR (58/84,
  // 62/88 e agora 68/94) enquanto a `main` andava por baixo. O delta é estável; a
  // soma, não — quem tivesse somado ao número velho escreveria 65/92 e deixaria o
  // CI vermelho sem explicação. O piso é serial: quem rebaseia, re-mede.
  //
  // Re-medido em 24/08/2026, com a `0083` (mensagens de impressão) e a `0084`
  // (layout de etiqueta), do G10: 71 → 76 e 98 → 103. **Cinco casos novos, CINCO
  // pontos em CADA modo — e é a primeira vez que a subida é simétrica.**
  //
  // A assimetria dos blocos acima vinha de FK composta e de `GRANT`: tranca que
  // não é política não cai com a política desligada, e por isso só somava em um
  // dos modos, ou em nenhum. Aqui as três tabelas são FOLHA — nenhuma aponta
  // para outra tabela por empresa —, então não há FK composta para segurar nada
  // quando o RLS sai. As cinco asserções dependem só do recorte, e as duas
  // sabotagens as derrubam igualmente.
  //
  // **A simetria não é boa notícia, é o retrato do que está exposto**: sem RLS,
  // as cláusulas comerciais da vizinha e o título do impresso dela são leitura
  // livre, e não há segunda tranca atrás da política. É o que faz esta ser a
  // pior das três famílias para afrouxar — o conteúdo destas tabelas sai em
  // papel que vai para a mão de um cliente.
  //
  // O par foi medido DUAS vezes, contra bases diferentes: 62 → 67 e 88 → 93
  // sobre a `5b2d560`, e 71 → 76 e 98 → 103 depois do rebase sobre a `dd7e66a`
  // (comissões e compras). **O DELTA foi 5 e 5 nas duas** — o que é a prova de
  // que o número saiu de execução, e não de soma: piso é serial, e a segunda
  // medição é a que vale.
  { modo: 'rls-off', piso: 76 },
  { modo: 'sem-force', piso: 103 },
]

const ARQUIVO_DE_TESTE = 'tests/isolamento.test.ts'
const pasta = mkdtempSync(join(tmpdir(), 'prova-negativa-'))
const resultados = []

try {
  for (const { modo, piso } of MODOS) {
    console.log(`\n\x1b[1m━━ sabotagem: ${modo} (piso: ${piso}) ━━\x1b[0m`)
    const relatorio = join(pasta, `${modo}.json`)
    spawnSync(
      'node',
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        ARQUIVO_DE_TESTE,
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${relatorio}`,
      ],
      { stdio: 'inherit', env: { ...process.env, CABINET_SABOTAGEM: modo } },
    )
    resultados.push({ modo, piso, ...lerRelatorio(relatorio) })
  }
} finally {
  rmSync(pasta, { recursive: true, force: true })
}

/**
 * Lê a contagem do relatório JSON.
 *
 * Relatório ausente ou ilegível NÃO é "zero falhas": é o vitest tendo morrido
 * antes de coletar (Docker fora do ar, import quebrado, arquivo renomeado). Sem
 * este ramo, o modo sairia com falhas=0 e a mensagem culparia a cobertura por um
 * defeito de ambiente.
 */
function lerRelatorio(caminho) {
  let relatorio
  try {
    relatorio = JSON.parse(readFileSync(caminho, 'utf8'))
  } catch (erro) {
    return { falhas: 0, total: 0, quebrou: `relatório JSON ilegível: ${erro.message}` }
  }
  const casos = (relatorio.testResults ?? []).flatMap((a) => a.assertionResults ?? [])
  const falhas = casos.filter((c) => c.status === 'failed').length
  return { falhas, total: casos.length, quebrou: null }
}

console.log(`\n\x1b[1m━━ prova negativa ━━\x1b[0m`)
console.log('  modo       | falhas | piso')
console.log('  -----------+--------+-----')
for (const { modo, falhas, piso, quebrou } of resultados) {
  const marca = !quebrou && falhas === piso ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'
  console.log(
    `${marca} ${modo.padEnd(10)} | ${String(falhas).padStart(6)} | ${String(piso).padStart(4)}`,
  )
}

const reprovados = resultados.filter((r) => r.quebrou || r.falhas !== r.piso)

for (const { modo, falhas, piso, total, quebrou } of reprovados) {
  if (quebrou) {
    console.error(
      `\n\x1b[31m✗ ${modo}: a bateria não chegou a rodar — ${quebrou}\x1b[0m\n` +
        '  Isto não é perda de cobertura, é o ambiente: confira o Docker e o caminho ' +
        `de ${ARQUIVO_DE_TESTE}.`,
    )
    continue
  }
  if (falhas < piso) {
    console.error(
      `\n\x1b[31m✗ ${modo}: ${falhas} asserções caíram, o piso é ${piso} ` +
        `(de ${total} casos).\x1b[0m\n` +
        '  A bateria ficou vermelha, mas mais estreita do que era. Ou um caso deixou de ' +
        'exercitar o isolamento,\n  ou a sabotagem parou de alcançar tabela que ela alcançava. ' +
        'Abaixar o piso para caber é apagar a medida.',
    )
    continue
  }
  console.error(
    `\n\x1b[31m✗ ${modo}: ${falhas} asserções caíram, acima do piso de ${piso} ` +
      `(de ${total} casos).\x1b[0m\n` +
      `  A cobertura subiu e o piso ficou para trás: troque para ${falhas} em MODOS, neste ` +
      'mesmo commit.\n  Piso velho deixa passar de graça a perda do que acabou de ser ganho — ' +
      'foi assim que 10 e 17 sobreviveram\n  a cinco migrações valendo 22 e 31.',
  )
}

if (reprovados.length > 0) {
  console.error(
    '\nEnquanto a prova negativa não medir o quanto, os testes verdes do caminho normal ' +
      'não provam isolamento nenhum.',
  )
}
process.exit(reprovados.length > 0 ? 1 : 0)
