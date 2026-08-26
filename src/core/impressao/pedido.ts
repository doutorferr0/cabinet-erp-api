/**
 * O PEDIDO impresso — o mesmo papel do orçamento, com três diferenças medidas.
 *
 * ## No legado os dois são o MESMO documento, e o nome dos formulários diz isso
 *
 * Não existe relatório de pedido no Softlux. Existe `RltOrcPed*` — **20
 * variantes** cujo prefixo é `Orc`+`Ped` no mesmo formulário: `RltOrcPedFicha`
 * (6 ocorrências), `RltOrcPedCabecalho` (6), `RltOrcPedPersonalisado` (4),
 * `RltOrcPedCabResumo` (4), medidas em `docs/legado/exe/mapa-telas.md` (repo do
 * web). Por isso este arquivo compõe `documento.ts` em vez de desenhar layout
 * novo: desenhar um segundo layout seria começar a fazer os 199 formulários.
 *
 * ## As três diferenças, e a fonte de cada uma
 *
 * 1. **O rótulo do cabeçalho é `Pedido`.** É a única troca no timbre.
 * 2. **Não sai `Validade da Proposta`, nem na faixa nem na assinatura.** Ela é
 *    `expiresAt`, e `expiresAt` é um dos únicos QUATRO campos que
 *    `QuoteDetailDto` tem e `OrderDetailDto` não (com `revision`, `revisionOfId`
 *    e `revisionOfNumber`) — validade e revisão, que é exatamente o que o pedido
 *    não tem. Imprimir "válido até" num documento já aceito descreveria um prazo
 *    que não existe.
 * 3. **Sai a CONDIÇÃO DE PAGAMENTO com as parcelas**, que o orçamento impresso
 *    não traz. **O `§E` não a documenta — e o `§E` levantou o ORÇAMENTO.** Quem
 *    registra que o pedido impresso do legado tem esse bloco é o parâmetro
 *    `Par_ImpOrdPedObsAntesPag`: ele existe para decidir se a observação sai
 *    ANTES do pagamento, o que só faz sentido num papel onde os dois saem.
 *
 * ## O que este arquivo NÃO imprime, e por quê
 *
 * `OrderDetailDto` traz `serviceItems`, `groupDiscounts`, `folderNumber`,
 * `workName` e `status`. Nenhum entra: o `§E` desenha uma grade só, de produtos,
 * e acrescentar bloco que o legado não tem é o oposto de fidelidade — que é o
 * DoD deste trilho. Eles ficam declarados aqui como o inventário do que a
 * comparação lado a lado pode pedir depois.
 *
 * As 12 cláusulas comerciais SAEM no pedido, e isso não é herança preguiçosa: é
 * o mesmo formulário no legado, e o conteúdo delas (garantia, prazo de troca de
 * 10 dias, **guarda de pedido por 40 dias**, horário de retirada) é obrigação que
 * vale depois de a venda fechar, não antes.
 */

import {
  type DadosBase,
  type DocumentoBase,
  data,
  escapar,
  moeda,
  moldura,
  SEM_INDICACAO,
} from './documento.ts'

export type { Ambiente, Cliente, Item, Timbre } from './documento.ts'

/** Uma parcela do plano carimbado no pedido. */
export type Parcela = {
  number: number
  /** `2026-09-10` — `date` do contrato, sem hora. */
  dueDate: string
  amountCents: number | string
}

export type DadosDoPedido = Omit<DadosBase, 'rotulo' | 'documento'> & {
  clausulas: { line_number: number; text: string }[]
  documento: DocumentoBase
  /** `payment_term_name` carimbado no documento — `null` quando não houve. */
  condicao: string | null
  parcelas: Parcela[]
}

/** O rótulo do canto direito do cabeçalho. */
export const ROTULO = 'Pedido'

/**
 * O CSS que só o PEDIDO usa — o bloco de pagamento.
 *
 * Fica aqui e não em `ESTILO` porque o orçamento não tem estas classes, e regra
 * morta num documento é o tipo de coisa que só aparece quando alguém compara o
 * HTML de antes e depois de uma refatoração. Ver o cabeçalho de `ESTILO`.
 */
const ESTILO_DO_PAGAMENTO = `
  .pagamento { margin-top: 4mm; break-inside: avoid; }
  .pagamento .rotulo-bloco { font-weight: bold; margin-bottom: 1mm; }
  .parcelas { width: 70mm; }
  .parcelas th, .parcelas td { border: 1px solid #000; padding: 0.8mm 1.5mm; text-align: left; }
  .parcelas th { background: #f2f2f2; font-size: 7.5pt; }
`

/**
 * A faixa de responsáveis do pedido: as duas primeiras células do `§E`.
 *
 * A terceira, `Validade da Proposta`, não existe aqui — e a célula não vira
 * branco: ela some, e as duas restantes ocupam a largura. Faixa com um campo
 * vazio ensina quem confere no balcão a procurar um dado que o documento não tem.
 */
function faixaDeResponsaveis(d: DadosDoPedido): string {
  return `
<table class="faixa">
  <tr>
    <td><b>Responsável Atendimento:</b> ${escapar(d.documento.salespersonName ?? '')}</td>
    <td><b>Arquiteto\\Responsável:</b> ${escapar(d.documento.professionalName ?? SEM_INDICACAO)}</td>
  </tr>
</table>`
}

/**
 * A CONDIÇÃO DE PAGAMENTO, logo depois do total geral.
 *
 * **Sem condição carimbada o bloco NÃO sai** — nem como "à vista", nem como
 * traço. `paymentTermName` é `null` em documento anterior à publicação do bloco
 * de pagamento, e o `installmentPolicy` do contrato já registra por que carimbo
 * que nunca foi feito não se inventa com o vigente de hoje: seria reescrever a
 * regra sob a qual o documento foi assinado. Aqui isso vale em dobro, porque o
 * papel sai assinado.
 *
 * O total das parcelas é somado e impresso. Ele DEVERIA bater com o total geral,
 * e imprimi-lo é o que faz a divergência aparecer no balcão em vez de sumir —
 * não é conferência do servidor, é a conferência de quem recebe o papel.
 */
function pagamento(d: DadosDoPedido): string {
  if (d.condicao === null && d.parcelas.length === 0) return ''

  const linhas = [...d.parcelas]
    .sort((a, b) => a.number - b.number)
    .map(
      (p) => `
      <tr>
        <td>${escapar(p.number)}</td>
        <td>${escapar(data(p.dueDate))}</td>
        <td class="num">${escapar(moeda(p.amountCents))}</td>
      </tr>`,
    )
    .join('')

  const soma = d.parcelas.reduce((total, p) => total + Number(p.amountCents), 0)

  const grade =
    d.parcelas.length === 0
      ? ''
      : `
  <table class="parcelas">
    <thead>
      <tr><th>Parcela</th><th>Vencimento</th><th class="num">Valor</th></tr>
    </thead>
    <tbody>${linhas}</tbody>
    <tfoot>
      <tr><td colspan="2" class="soma">Total</td><td class="num soma">${escapar(moeda(soma))}</td></tr>
    </tfoot>
  </table>`

  const condicao =
    d.condicao === null ? '' : `<div><b>Condição de pagamento:</b> ${escapar(d.condicao)}</div>`

  return `
<div class="pagamento">
  <div class="rotulo-bloco">PAGAMENTO</div>
  ${condicao}
  ${grade}
</div>`
}

/**
 * A última página: as cláusulas comerciais e a assinatura, SEM a validade.
 *
 * Não reusa o fechamento do orçamento por causa de uma linha só — e é uma linha
 * que muda o sentido do papel. Passar um `mostrarValidade: boolean` para lá daria
 * na mesma em tamanho e deixaria o orçamento carregando um parâmetro que só o
 * pedido usa.
 */
function fechamento(d: DadosDoPedido): string {
  const clausulas = [...d.clausulas]
    .sort((a, b) => a.line_number - b.line_number)
    .map((c) => `<li>${escapar(c.text)}</li>`)
    .join('')

  const nome = d.cliente?.legal_name ?? d.cliente?.trade_name ?? ''

  return `
<div class="fechamento">
  <div class="titulo-condicoes">CONDIÇÕES COMERCIAIS</div>
  <ol class="clausulas">${clausulas}</ol>
  <div class="assinatura">
    <div class="linha"></div>
    <div>${escapar(nome)}</div>
  </div>
</div>`
}

/**
 * Os dados do pedido na forma que `documento.ts` entende.
 *
 * É o que `cabecalho()` e `rodape()` recebem no handler: o rótulo entra AQUI e
 * não como argumento daquelas funções, para que o mesmo papel não possa sair
 * `Pedido` no alto e `Orçamento` no meio.
 */
export function baseDoPedido(d: DadosDoPedido): DadosBase {
  return { ...d, rotulo: ROTULO }
}

/** O documento inteiro, pronto para `gerarPdf`. */
export function montarPedido(d: DadosDoPedido): string {
  return moldura(baseDoPedido(d), {
    faixa: faixaDeResponsaveis(d),
    estiloExtra: ESTILO_DO_PAGAMENTO,
    aposOTotal: pagamento(d),
    fechamento: fechamento(d),
  })
}
