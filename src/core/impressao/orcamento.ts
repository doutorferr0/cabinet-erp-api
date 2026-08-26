/**
 * O ORÇAMENTO impresso — o que só ele tem.
 *
 * A fonte não é suposição: é `docs/legado/achados-exe-2026-08-11.md` §E (repo do
 * `cabinet-erp-web`), levantado de **5 PDFs reais de 2020 a 2026**, mais os
 * rótulos LITERAIS do `.dfm` de `RltOrcPedCabFornecedorObs.txt` — que é o
 * formulário QuickReport do binário. Onde o legado escreve
 * `Responsável Atendimento:`, aqui escreve igual; onde ele escreve
 * `Insc.Est.\RG:`, idem. Traduzir rótulo de documento impresso é mudar o
 * documento.
 *
 * ## O que sobrou aqui depois de o pedido entrar
 *
 * Timbre, bloco do cliente, grade por ambiente, moldura e formatadores mudaram
 * para `documento.ts` — servem a qualquer documento, e o pedido é a prova. O que
 * ficou é o que só o orçamento tem, e são três coisas:
 *
 * - a **faixa de responsáveis com `Validade da Proposta`** — `expiresAt` é um dos
 *   únicos quatro campos que `QuoteDetailDto` tem e `OrderDetailDto` não;
 * - o **`5 dias corridos`** da folha de assinatura;
 * - o **fechamento com as 12 cláusulas**, que o pedido também imprime mas SEM a
 *   linha de validade — por isso ele monta o seu, em vez de reusar este.
 *
 * ## O que é do TEMPLATE e o que é DADO
 *
 * Nada de texto comercial mora aqui. O título vem de `print_settings.quote_title`
 * (`Par_TituloImpOrcamento` do legado) e as cláusulas de `print_clauses`
 * (`Mensagem_Relatorio`, 24 linhas medidas). A `0083` explica por quê, e o
 * resumo é: cláusula comercial é o único dado deste repo que sai ASSINADO pelo
 * cliente, e servidor que inventa cláusula está escrevendo obrigação que ninguém
 * aprovou.
 */

import {
  type DadosBase,
  type DocumentoBase,
  data,
  escapar,
  moldura,
  SEM_INDICACAO,
} from './documento.ts'

export type { Ambiente, Cliente, Item, Timbre } from './documento.ts'

/** O cabeçalho do orçamento: o comum, mais a validade que só ele tem. */
export type Documento = DocumentoBase & { expiresAt: string | null }

export type DadosDoImpresso = Omit<DadosBase, 'rotulo' | 'documento'> & {
  clausulas: { line_number: number; text: string }[]
  documento: Documento
}

/** O rótulo do canto direito do cabeçalho, como o `§E` o imprime. */
export const ROTULO = 'Orçamento'

/** A validade em texto na folha de assinatura, como o `§E` registra. */
const VALIDADE_EM_TEXTO = '5 dias corridos'

function faixaDeResponsaveis(d: DadosDoImpresso): string {
  return `
<table class="faixa">
  <tr>
    <td><b>Responsável Atendimento:</b> ${escapar(d.documento.salespersonName ?? '')}</td>
    <td><b>Arquiteto\\Responsável:</b> ${escapar(d.documento.professionalName ?? SEM_INDICACAO)}</td>
    <td><b>Validade da Proposta:</b> ${escapar(data(d.documento.expiresAt))}</td>
  </tr>
</table>`
}

/**
 * A última página: as cláusulas comerciais e a linha de assinatura.
 *
 * `page-break-before: always` porque o `§E` diz "página final" — e porque
 * cláusula que começa no pé de uma página e termina na outra é o tipo de coisa
 * que só se descobre no papel.
 */
function fechamento(d: DadosDoImpresso): string {
  const clausulas = [...d.clausulas]
    .sort((a, b) => a.line_number - b.line_number)
    .map((c) => `<li>${escapar(c.text)}</li>`)
    .join('')

  const nome = d.cliente?.legal_name ?? d.cliente?.trade_name ?? ''

  return `
<div class="fechamento">
  <div class="titulo-condicoes">CONDIÇÕES COMERCIAIS</div>
  <ol class="clausulas">${clausulas}</ol>
  <div class="validade">Validade da proposta: ${escapar(VALIDADE_EM_TEXTO)}</div>
  <div class="assinatura">
    <div class="linha"></div>
    <div>${escapar(nome)}</div>
  </div>
</div>`
}

/**
 * Os dados do orçamento na forma que `documento.ts` entende.
 *
 * É o que `cabecalho()` e `rodape()` recebem no handler: o rótulo entra AQUI e
 * não como argumento daquelas funções, para que o mesmo papel não possa sair
 * `Orçamento` no alto e outra coisa no meio.
 */
export function baseDoOrcamento(d: DadosDoImpresso): DadosBase {
  return { ...d, rotulo: ROTULO }
}

/** O documento inteiro, pronto para `gerarPdf`. */
export function montarOrcamento(d: DadosDoImpresso): string {
  return moldura(baseDoOrcamento(d), {
    faixa: faixaDeResponsaveis(d),
    fechamento: fechamento(d),
  })
}
