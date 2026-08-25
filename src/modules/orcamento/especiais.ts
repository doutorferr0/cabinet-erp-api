/**
 * As EXCEÇÕES da venda — o que o legado guardava em `SisPermissaoEspecial`.
 *
 * O Softlux tinha duas listas de permissão, e só uma delas era RBAC: `SisOpcoes`
 * × `SisPermissao` (287 telas × 5 ações) dizia *onde* a pessoa entra, e
 * `SisPermissaoEspecial` (259 linhas) dizia *o que ela pode furar lá dentro* —
 * mostrar margem, alterar a margem de desconto do cliente, alterar o valor do
 * produto na venda, mexer nos limites, repreçar orçamento antigo. A primeira
 * lista virou `src/core/http/classificacao.ts`, por FAMÍLIA de caminho. Esta é a
 * segunda, e ela não cabe naquela matriz por um motivo estrutural: **a exceção
 * não é do caminho, é do CORPO**. `POST /api/quotes` com 8% de desconto e o
 * mesmo `POST /api/quotes` com 30% são o mesmo caminho, o mesmo método e o mesmo
 * `orcamento:editar` — e são decisões comerciais diferentes.
 *
 * Daí a divisão de trabalho, que é a coisa a entender neste arquivo:
 *
 *   **A borda** (`src/core/http/borda.ts`) responde "esta pessoa escreve nesta
 *   família?" antes do handler, sem olhar o corpo.
 *   **Este arquivo** responde "o que este corpo PEDE além do normal?" — e a
 *   resposta é uma lista, não um booleano, porque uma grade de orçamento pede
 *   várias exceções de uma vez e o operador tem de ver todas.
 *
 * ## Por que o prefixo é `venda:` e não `orcamento:`/`pedidos:`
 *
 * As permissões daqui valem para o DOCUMENTO de venda, orçamento e pedido
 * juntos: quem pode passar do teto ao orçar passa do teto ao vender, e o
 * contrário é uma tela que promete o que a outra recusa. `orcamento:editar` e
 * `pedidos:editar` continuam separadas porque são sobre o caminho — sobre *onde*
 * se escreve, não sobre *o que* se fura.
 *
 * ## O que ficou de fora desta fase, e por que cada uma
 *
 * Das sete exceções do legado, duas entraram. As outras cinco não são
 * esquecimento — são a régua de `permissoes.ts` funcionando ("permissão sem
 * caminho que a exija é fantasia de catálogo"):
 *
 *   **mostrar margem de lucro** — o contrato não tem margem NEM custo. Medido:
 *   zero ocorrências de `margin`/`cost` nos schemas do `openapi-v1.json` (o
 *   único `cost` do arquivo está numa frase de descrição de obra). Um
 *   `venda:ver-margem` hoje seria um checkbox que não esconde campo nenhum, e a
 *   tela mentiria para quem o desmarcasse. Ela nasce junto do campo.
 *   **limites de compra do cliente** — não existe coluna de limite de crédito em
 *   `partners` nem em `partner_tenant`. O legado tinha (300.000 em
 *   `Paramentros`); aqui ainda não há o que limitar.
 *   **atualizar orçamento (repreçamento)** e **alterar quantidade sugerida de
 *   compra** — não há rota. Rota que não está no contrato não existe, e o
 *   contrato é do front.
 *   **quitar/alterar conta pelo módulo de venda** — não há módulo financeiro.
 *
 * ## O fluxo de APROVAÇÃO não está aqui, e é decisão de produto (fase 2)
 *
 * No legado a exceção é concedida de antemão, por pessoa. Aqui também: quem tem
 * a permissão passa e fica o registro; quem não tem leva 403. O pedido/aprovação
 * assíncrono ("chama o gerente, ele libera esta venda") é outra coisa — precisa
 * de estado, de fila e de tela, e está fora desta fase por decisão.
 *
 * ## Por que mora no módulo do ORÇAMENTO, servindo também o pedido
 *
 * Pelo mesmo motivo que `calculo.ts`, e o cabeçalho de `../vendas/rotas.ts` já o
 * escreve: o teto de desconto é o MESMO teto (`Par_LimitDescCli`), e uma segunda
 * cópia divergiria no dia em que ele mudasse num lado só. Aqui o preço da
 * divergência é maior que dois totais diferentes — seriam duas políticas de
 * autorização para a mesma venda, e a mais frouxa ganharia, porque basta orçar
 * pelo caminho que não confere e converter.
 */

import type { FastifyRequest } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { type Permissao, type Poder, poderPermite } from '../../core/auth/permissoes.ts'
import { proibido, TIPO } from '../../core/http/problema.ts'
import { DESCONTO_TOTAL, TETO_DE_DESCONTO } from './calculo.ts'

/**
 * Uma linha do documento, na forma mínima que a decisão precisa.
 *
 * Estrutural de propósito: `quotes` e `orders` têm tipos de corpo próprios (e
 * devem ter — o pedido não tem `expiresAt`), e um tipo compartilhado obrigaria
 * os dois módulos a conversar por herança para responder a mesma pergunta.
 */
export type LinhaDaVenda = {
  variantId?: string | null
  unitPriceCents?: number
  discountPercent?: number
}

export type VendaParaConferir = {
  /** Desconto do DOCUMENTO, na escala de 4 casas do contrato. */
  discountPercent: number
  itens: readonly LinhaDaVenda[]
  /**
   * As linhas de `groupDiscounts`, quando o modo é `group`. Opcional só porque a
   * maioria dos documentos não usa o modo — **ausente é lista vazia, nunca
   * "não confere"**: o dia em que um chamador esquecer de passá-la, o teto tem
   * de continuar valendo para o que ele passou.
   */
  groupDiscounts?: readonly { discountPercent?: number }[]
}

/**
 * Uma exceção PEDIDA pelo corpo — dita, ainda não julgada.
 *
 * Existe separada do julgamento porque ela serve a dois consumidores: o 403 (que
 * precisa do `campo` para apontar a linha na tela) e a auditoria (que precisa do
 * `pedido` e do `limite` para que o registro signifique alguma coisa daqui a um
 * ano). "Fulano furou o teto" sem os números é uma frase, não um registro.
 */
export type Override = {
  permissao: Permissao
  /** Caminho no CORPO — mesmo vocabulário do `fields[]` do 400 (`items.3.unitPriceCents`). */
  campo: string
  /** O que o corpo pediu, já em texto: centavos ou percentual com 4 casas. */
  pedido: string
  /** O que valeria sem a exceção. */
  limite: string
}

/** Percentual da escala do contrato (4 casas implícitas) em texto legível. */
function comoPercentual(valor: bigint): string {
  return `${Number(valor) / 10_000}%`
}

/**
 * O que este corpo pede além do normal.
 *
 * `precoDeTabela` chega pronto (ver `precosDeTabela`) porque a decisão é pura: o
 * mesmo corpo com o mesmo mapa dá sempre a mesma lista, e é isso que permite
 * testar as combinações sem subir banco.
 *
 * **Item sem `variantId`, ou com variante sem preço nesta empresa, NÃO pede
 * exceção de valor.** Não é brecha: item digitado à mão é caso real e previsto
 * pelo contrato (`variant_id` é nulável em `quote_items` justamente por isso), e
 * não existe "alterar o valor" de uma linha que nunca teve valor de tabela.
 * Exigir permissão ali transformaria "vendo um serviço avulso" em "furei o
 * preço", e o registro de auditoria viraria ruído — que é como auditoria morre.
 *
 * **Dívida declarada, e ela tem data:** a `0034` (main de 2026-08-22) criou
 * `quote_service_items`/`order_service_items` e `service_tenant.price_cents` — o
 * preço de tabela do SERVIÇO por empresa. Elas ainda não têm rota (o contrato não
 * declara `serviceItems`), então nenhum handler grava linha de serviço e não há o
 * que conferir hoje. No dia em que a rota entrar, `venda:alterar-valor` precisa
 * olhar `service_tenant` do mesmo jeito que olha `product_tenant`: sem isso a
 * exceção fica com meia cobertura, e meia cobertura em autorização é a metade
 * frouxa ganhando — vende-se pelo lado que não confere.
 *
 * **A segunda dívida é do DESCONTO, é maior, e já andou METADE.** A `web#306`
 * (main do front, 2026-08-22) publicou o TERCEIRO modo de `Ven_TipoDesc`:
 * `group`, com `groupDiscounts[]` no documento — e é o modo mais usado da
 * operação no legado (`VendaDesconto` tem 300.337 linhas para 37.707 vendas, ~8
 * grupos por documento).
 *
 * **A dívida está QUITADA, e as duas metades venceram.** A primeira foi o
 * `sync:contract` trazendo `groupDiscounts` para `QuoteWriteRequest` e
 * `OrderWriteRequest`. A segunda foi a `0091` (api#212): os dois módulos
 * pararam de responder 501 e passaram a GRAVAR desconto por grupo — e o teto
 * passou a ser conferido linha a linha em `groupDiscounts` aqui em
 * `overridesDaVenda`, junto do cabeçalho e das linhas.
 *
 * A ordem importava, e é por isso que a nota antiga existia: sem esta volta, o
 * desconto por grupo seria a porta LARGA da exceção — o percentual inteiro vai
 * para o grupo, cabeçalho e linhas ficam em zero, e a autorização nunca é
 * chamada. Não é caso de canto: `VendaDesconto` tem 300.337 linhas para 37.707
 * vendas no legado, então é por aí que a operação de fato passa.
 *
 * **E isso não depende de alguém ler este parágrafo.**
 * `tests/excecoes-do-legado.test.ts` amarra as duas pontas: agora que os módulos
 * gravam, ele exige que `overridesDaVenda` devolva override de
 * `venda:desconto-acima-do-teto` apontando `groupDiscounts.<n>.discountPercent`.
 */
export function overridesDaVenda(
  venda: VendaParaConferir,
  precoDeTabela: ReadonlyMap<string, bigint>,
): Override[] {
  const pedidos: Override[] = []

  const geral = BigInt(venda.discountPercent ?? 0)
  if (geral > TETO_DE_DESCONTO && geral <= DESCONTO_TOTAL) {
    pedidos.push({
      permissao: 'venda:desconto-acima-do-teto',
      campo: 'discountPercent',
      pedido: comoPercentual(geral),
      limite: comoPercentual(TETO_DE_DESCONTO),
    })
  }

  // **O TETO vale no grupo também, e é o caminho mais trafegado dos três.** Sem
  // esta volta, o desconto por grupo seria a porta larga: cabeçalho em zero,
  // linhas em zero, o percentual inteiro no grupo — e a autorização nunca
  // chamada. `VendaDesconto` tem 300.337 linhas no legado; furar o teto por aqui
  // seria furar por onde a operação de fato passa.
  venda.groupDiscounts?.forEach((grupo, i) => {
    const desconto = BigInt(grupo.discountPercent ?? 0)
    if (desconto <= TETO_DE_DESCONTO || desconto > DESCONTO_TOTAL) return
    pedidos.push({
      permissao: 'venda:desconto-acima-do-teto',
      campo: `groupDiscounts.${i}.discountPercent`,
      pedido: comoPercentual(desconto),
      limite: comoPercentual(TETO_DE_DESCONTO),
    })
  })

  venda.itens.forEach((item, i) => {
    const desconto = BigInt(item.discountPercent ?? 0)
    if (desconto > TETO_DE_DESCONTO && desconto <= DESCONTO_TOTAL) {
      pedidos.push({
        permissao: 'venda:desconto-acima-do-teto',
        campo: `items.${i}.discountPercent`,
        pedido: comoPercentual(desconto),
        limite: comoPercentual(TETO_DE_DESCONTO),
      })
    }

    const variante = item.variantId
    if (!variante) return
    const tabela = precoDeTabela.get(variante)
    if (tabela === undefined) return
    const pedido = BigInt(item.unitPriceCents ?? 0)
    if (pedido === tabela) return
    pedidos.push({
      permissao: 'venda:alterar-valor',
      campo: `items.${i}.unitPriceCents`,
      pedido: `${pedido} centavos`,
      limite: `${tabela} centavos (preço de tabela desta empresa)`,
    })
  })

  return pedidos
}

/**
 * Dos pedidos, os que este poder NÃO cobre.
 *
 * Devolve todos e não o primeiro: a grade pede várias exceções de uma vez, e o
 * operador que recebe uma por requisição corrige, reenvia e descobre a seguinte
 * — o mesmo motivo pelo qual o 400 de validação junta tudo em `fields[]`.
 */
export function overridesSemPoder(overrides: readonly Override[], poder: Poder): Override[] {
  return overrides.filter((o) => !poderPermite(poder, o.permissao))
}

/**
 * A porta que os dois handlers de venda usam: confere e, se faltar poder,
 * **recusa com 403** — devolvendo os overrides USADOS, para auditar depois.
 *
 * ## Por que 403, e não o 400 que este teto dava antes
 *
 * Até aqui, desconto acima de 10% era `fields[]` com "o desconto ao cliente vai
 * até 10%" — 400 para todo mundo, inclusive o dono da empresa. Isso descrevia o
 * mundo em que a exceção não existia. Com ela existindo, o motivo da recusa
 * deixou de ser o VALOR e passou a ser QUEM pediu: o mesmo corpo, byte por byte,
 * grava para um papel e não grava para outro. Isso é 403 por definição, e a
 * diferença é acionável na tela — 400 diz "corrija o número", 403 diz "peça
 * autorização", e é o segundo que leva ao fluxo de aprovação da fase 2.
 *
 * A URN é a que já existe (`urn:cabinet:erro:papel-insuficiente`), e não uma
 * nova: URN nova é mudança de contrato, e contrato entra por PR no front. O
 * discriminador que a tela precisa — "foi por permissão" — ela já tem.
 *
 * ## A ORDEM: 400 primeiro, 403 depois
 *
 * Quem chama já passou por `conferir()`, que lança 400 com todos os problemas de
 * corpo juntos. Só corpo VÁLIDO chega aqui. Inverter isso mandaria "peça
 * autorização" para quem digitou 130% de desconto, e a pessoa iria pedir.
 *
 * ## Sem poder resolvido, ninguém passa
 *
 * `poder` é `null` fora do domínio e sem empresa ativa — casos em que a borda já
 * respondeu antes (401/409) e o handler de escrita não roda. Se um deles chegar
 * aqui mesmo assim, a resposta é recusar: exceção comercial concedida por
 * ausência de dado é o modo de falha que este arquivo inteiro existe para não
 * ter.
 */
export async function conferirEspeciais(
  cliente: PoolClient,
  poder: Poder | null,
  venda: VendaParaConferir,
): Promise<Override[]> {
  const precos = await precosDeTabela(cliente, variantesCitadas(venda))
  const pedidos = overridesDaVenda(venda, precos)
  if (pedidos.length === 0) return []

  const semPoder = poder === null ? [...pedidos] : overridesSemPoder(pedidos, poder)
  if (semPoder.length > 0) {
    throw proibido(recusa(poder?.papel ?? 'sem papel', semPoder), TIPO.papelInsuficiente)
  }
  return pedidos
}

/**
 * A frase do 403, e ela nomeia TODAS as exceções recusadas.
 *
 * Uma por requisição faria o operador tirar o desconto da linha 1, reenviar, e
 * descobrir a linha 4 — o mesmo laço que o `fields[]` do 400 evita. E nomeia o
 * papel que a pessoa TEM, não o que falta: "você é Vendedor" diz a quem pedir;
 * "é preciso ter `venda:alterar-valor`" conta a política de acesso do servidor a
 * quem acabou de ser barrado por ela.
 */
function recusa(papel: string, semPoder: readonly Override[]): string {
  const itens = semPoder
    .map((o) => `\`${o.campo}\` pede ${o.pedido}, o limite é ${o.limite} (\`${o.permissao}\`)`)
    .join('; ')
  return `O papel \`${papel}\` não pode autorizar esta venda: ${itens}.`
}

/**
 * O preço de tabela das variantes citadas, NESTA empresa.
 *
 * `product_tenant` é a tabela de preço por empresa — a mesma variante custa uma
 * coisa na A e outra na B, e é por isso que a comparação não pode sair de
 * `product_variants`, que é da organização. A consulta vai pela transação já
 * recortada pelo RLS: variante que existe no grupo mas não tem preço aqui volta
 * ausente do mapa, e ausente significa "não há tabela a furar".
 *
 * `price_cents` é nulável de propósito na `0001` (produto sem preço definido), e
 * um `NULL` cai fora do mapa pelo mesmo caminho — sem `WHERE price_cents IS NOT
 * NULL` a linha viraria `0` no `BigInt` e todo item passaria a "furar o preço".
 *
 * Uma consulta por documento, não uma por linha: a grade tem dezenas de itens, e
 * N+1 aqui é N+1 dentro da transação do request.
 */
export async function precosDeTabela(
  cliente: PoolClient,
  variantIds: readonly string[],
): Promise<Map<string, bigint>> {
  const alvos = [...new Set(variantIds)]
  if (alvos.length === 0) return new Map()
  const { rows } = await cliente.query<{ variant_id: string; price_cents: string }>(
    `SELECT variant_id, price_cents
       FROM product_tenant
      WHERE variant_id = ANY($1::uuid[]) AND price_cents IS NOT NULL`,
    [alvos],
  )
  return new Map(rows.map((r) => [r.variant_id, BigInt(r.price_cents)]))
}

/** As variantes que o corpo cita — o argumento de `precosDeTabela`. */
export function variantesCitadas(venda: VendaParaConferir): string[] {
  return venda.itens.map((i) => i.variantId).filter((v): v is string => typeof v === 'string')
}

/**
 * **UMA linha de auditoria por exceção USADA**, e não uma por documento.
 *
 * Não escreve no banco: DECLARA. O `INSERT` é um só, no `onSend` da borda
 * (`src/core/auditoria/registro.ts`), dentro da mesma transação da escrita — o
 * ponto único que a api#107 estabeleceu. Handler nenhum, e este arquivo
 * tampouco, emite SQL de auditoria; `tests/arquitetura.test.ts` cobra isso.
 *
 * **Uma linha por exceção, e não uma por documento**, porque auditoria se
 * consulta por pergunta ("quem passou do teto no mês passado?"): um registro por
 * documento obrigaria quem pergunta a abrir o `detalhe` de todo documento salvo
 * para descobrir se há exceção dentro. Assim a pergunta vira
 * `WHERE action = 'override'`.
 *
 * **A primeira declaração é a da própria escrita, e ela não é redundante.**
 * `gravarRastros` usa o rastro derivado do caminho SÓ quando o handler não
 * declarou nada (`req.rastros ?? [{}]`): declarar apenas os overrides faria a
 * linha `create`/`update` do documento DESAPARECER, e a auditoria passaria a ter
 * menos rastro justamente na venda excepcional — o contrário do que se quer.
 * Então aqui saem 1 + N: a escrita, e uma por exceção dizendo por que ela foi
 * permitida. Esse "por quê" é o que nenhum padrão derivado sabe — o teto não é
 * coluna, e nenhum `NEW`/`OLD` de trigger o conteria.
 *
 * `acao` é `varchar(20)`: cabe `override` e não cabe o nome da permissão junto.
 * Por isso a permissão viaja no `detalhe`, ao lado do número pedido e do limite
 * — sem eles o registro diz que alguém furou o teto e não diz de quanto, que é a
 * única coisa que se quer saber depois. Identificadores e números, nunca
 * conteúdo de campo do cliente: a tabela é append-only por `GRANT`, e o que
 * entra ali não sai mais.
 */
export function auditarOverrides(
  req: FastifyRequest,
  linhaId: string,
  overrides: readonly Override[],
): void {
  if (overrides.length === 0) return
  // A escrita em si, com o mesmo `linhaId`: ver o parágrafo acima.
  auditar(req, { linhaId })
  for (const override of overrides) {
    auditar(req, {
      acao: 'override',
      linhaId,
      detalhe: {
        permission: override.permissao,
        field: override.campo,
        requested: override.pedido,
        limit: override.limite,
      },
    })
  }
}
