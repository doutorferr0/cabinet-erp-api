/**
 * O ORÇAMENTO impresso — o layout real do Softlux, em HTML.
 *
 * A fonte não é suposição: é `docs/legado/achados-exe-2026-08-11.md` §E (repo do
 * `cabinet-erp-web`), levantado de **5 PDFs reais de 2020 a 2026**, mais os
 * rótulos LITERAIS do `.dfm` de `RltOrcPedCabFornecedorObs.txt` — que é o
 * formulário QuickReport do binário. Onde o legado escreve
 * `Responsável Atendimento:`, aqui escreve igual; onde ele escreve
 * `Insc.Est.\RG:`, idem. Traduzir rótulo de documento impresso é mudar o
 * documento.
 *
 * ## O que é do TEMPLATE e o que é DADO
 *
 * Nada de texto comercial mora aqui. O título vem de `print_settings.quote_title`
 * (`Par_TituloImpOrcamento` do legado) e as cláusulas de `print_clauses`
 * (`Mensagem_Relatorio`, 24 linhas medidas). A `0083` explica por quê, e o
 * resumo é: cláusula comercial é o único dado deste repo que sai ASSINADO pelo
 * cliente, e servidor que inventa cláusula está escrevendo obrigação que ninguém
 * aprovou.
 *
 * ## Cabeçalho e rodapé NÃO estão no corpo
 *
 * Eles vão em `headerTemplate`/`footerTemplate` do Chromium (ver `motor.ts`),
 * porque o `§E` pede o cabeçalho REPETIDO em toda página e `Página :N` no
 * rodapé — conteúdo em margem de página, que o CSS de impressão não posiciona.
 * É a razão nº1 de a D2 ter escolhido o servidor.
 *
 * ## Auto-contido por segurança, não por estilo
 *
 * Sem `<img src>` remoto, sem fonte externa, sem `fetch`. O logo do timbre é
 * CAMINHO no banco (`tenants.logo_url`) e não arquivo, e a ADR-014 §4-B registra
 * que um Chromium buscando URL do cliente transforma esta rota em SSRF. Enquanto
 * a decisão de armazenamento de imagem não existir (§6.3), o timbre sai em
 * texto — o que o `§E` chama de "logo + razão social" sai como razão social.
 */

/** Centavos → `1.234,56`. Dinheiro é `bigint` de centavos; float é veto. */
export function moeda(centavos: number | string | null | undefined): string {
  const n = typeof centavos === 'string' ? Number(centavos) : (centavos ?? 0)
  return (n / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * Quantidade com até 3 casas, sem zeros à toa: `4,9` e não `4,900`.
 *
 * O `§E` registra `4,9 MT` de perfil — fracionária é normal aqui, e imprimir
 * `4,900` faria a conferência no balcão parecer outro número.
 */
export function quantidade(valor: number | string | null | undefined): string {
  const n = typeof valor === 'string' ? Number(valor) : (valor ?? 0)
  return n.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 3 })
}

/** `2026-08-24` ou ISO → `24/08/2026`. Sem hora: o `§E` imprime só a data. */
export function data(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return ''
  const so = iso.slice(0, 10).split('-')
  if (so.length !== 3) return iso
  return `${so[2]}/${so[1]}/${so[0]}`
}

/**
 * Escapa para HTML.
 *
 * Nome de cliente e descrição de peça são texto do usuário indo para dentro de
 * uma página que um browser executa. Sem isto, uma descrição com `<script>`
 * roda no Chromium do servidor — e ali ela teria mais alcance que num browser
 * de visitante.
 */
export function escapar(valor: unknown): string {
  if (valor === null || valor === undefined) return ''
  return String(valor)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** CNPJ sem máscara (14, alfanumérico) ou CPF (11) → como o legado imprime. */
export function documento(valor: string | null | undefined): string {
  const cru = (valor ?? '').trim()
  if (cru.length === 14) {
    return `${cru.slice(0, 2)}.${cru.slice(2, 5)}.${cru.slice(5, 8)}/${cru.slice(8, 12)}-${cru.slice(12)}`
  }
  if (cru.length === 11) {
    return `${cru.slice(0, 3)}.${cru.slice(3, 6)}.${cru.slice(6, 9)}-${cru.slice(9)}`
  }
  return cru
}

export type Timbre = {
  legal_name: string | null
  name: string
  cnpj: string | null
  state_registration: string | null
  address_street: string | null
  address_number: string | null
  address_complement: string | null
  address_district: string | null
  address_city: string | null
  address_state: string | null
  address_zip_code: string | null
  phone: string | null
  email: string | null
}

export type Cliente = {
  legal_name: string | null
  trade_name: string | null
  document: string | null
  state_registration: string | null
  email: string | null
  mobile_phone: string | null
  business_phone: string | null
  address_street: string | null
  address_number: string | null
  address_complement: string | null
  address_district: string | null
  address_city: string | null
  address_state: string | null
  address_zip_code: string | null
}

export type Ambiente = { code: string; name: string; order: number }

export type Item = {
  lineNumber: number
  environmentCode: string | null
  description: string
  finish: string | null
  unit: string | null
  quantity: number | string
  unitPriceCents: number | string
  totalCents: number | string
  supplierCode: string | null
  variantId: string | null
}

export type Documento = {
  number: number | string
  series: string | null
  /**
   * O nome da OBRA/projeto (`quotes.project_name`).
   *
   * O impresso padrão não o desenha — o `§E` do legado não tem esse campo no
   * papel. O moodboard abre a capa com ele, e é por isso que o campo é opcional:
   * quem monta os dados decide se tem o que dizer, e template que exige campo
   * que o outro não usa faz os dois andarem juntos sem motivo.
   */
  projectName?: string | null
  issuedAt: string
  expiresAt: string | null
  salespersonName: string | null
  professionalName: string | null
  totalCents: number | string
  environments: Ambiente[]
  items: Item[]
}

export type DadosDoImpresso = {
  titulo: string
  clausulas: { line_number: number; text: string }[]
  timbre: Timbre
  cliente: Cliente | null
  documento: Documento
  /** Data/hora de emissão do PAPEL, não do documento. Vai no rodapé. */
  emitidoEm: string
}

/** `SEM INDICAÇÃO` é o que o legado imprime quando não há arquiteto. */
const SEM_INDICACAO = 'SEM INDICAÇÃO'

/** A validade em texto na folha de assinatura, como o `§E` registra. */
const VALIDADE_EM_TEXTO = '5 dias corridos'

function endereco(o: {
  address_street: string | null
  address_number: string | null
  address_complement: string | null
}): string {
  return [o.address_street, o.address_number, o.address_complement]
    .filter((p) => p !== null && p !== '')
    .join(', ')
}

/**
 * O CABEÇALHO, que o Chromium repete em TODA página.
 *
 * Vai em `headerTemplate`, e por isso é HTML isolado: o Chromium renderiza a
 * banda num documento próprio, sem o CSS do corpo. Estilo inline não é desleixo
 * aqui — é a única coisa que funciona.
 */
export function cabecalho(d: DadosDoImpresso): string {
  const t = d.timbre
  const linhaEndereco = [
    endereco(t),
    t.address_district,
    t.address_city !== null && t.address_state !== null
      ? `${t.address_city}/${t.address_state}`
      : t.address_city,
    t.address_zip_code !== null ? `CEP ${t.address_zip_code}` : null,
  ]
    .filter((p) => p !== null && p !== '')
    .join(' · ')

  const contato = [t.phone, t.email].filter((p) => p !== null && p !== '').join(' · ')

  return `
<div style="width:100%;font-family:Arial,sans-serif;font-size:7pt;color:#000;
            padding:0 8mm;box-sizing:border-box;">
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="vertical-align:top;">
        <div style="font-size:9pt;font-weight:bold;">${escapar(t.legal_name ?? t.name)}</div>
        <div>${escapar(linhaEndereco)}</div>
        <div>CNPJ ${escapar(documento(t.cnpj))} · Insc. Estadual ${escapar(t.state_registration ?? '')}</div>
        <div>${escapar(contato)}</div>
      </td>
      <td style="vertical-align:top;text-align:right;white-space:nowrap;">
        <div style="font-size:11pt;font-weight:bold;">Orçamento</div>
        <div>Nº ${escapar(String(d.documento.number).padStart(7, '0'))}</div>
        <div>Série ${escapar(d.documento.series ?? '')}</div>
        <div>Data: ${escapar(data(d.documento.issuedAt))}</div>
      </td>
    </tr>
  </table>
  <div style="border-bottom:1px solid #000;margin-top:2mm;"></div>
</div>`
}

/** O RODAPÉ: data/hora, a marca do sistema e `Página :N`, como no `§E`. */
export function rodape(d: DadosDoImpresso): string {
  return `
<div style="width:100%;font-family:Arial,sans-serif;font-size:7pt;color:#000;
            padding:0 8mm;box-sizing:border-box;">
  <div style="border-top:1px solid #000;padding-top:1mm;">
    <table style="width:100%;border-collapse:collapse;">
      <tr>
        <td style="text-align:left;">${escapar(d.emitidoEm)}</td>
        <td style="text-align:center;">Sistema Cabinet</td>
        <td style="text-align:right;">Página :<span class="pageNumber"></span> de
          <span class="totalPages"></span></td>
      </tr>
    </table>
  </div>
</div>`
}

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

function blocoDoCliente(c: Cliente | null): string {
  if (c === null) {
    return '<table class="cliente"><tr><td><b>Nome:</b> —</td></tr></table>'
  }
  const cidade =
    c.address_city !== null && c.address_state !== null
      ? `${c.address_city}/${c.address_state}`
      : (c.address_city ?? '')
  const fones = [c.mobile_phone, c.business_phone].filter((p) => p !== null && p !== '').join(' · ')
  return `
<table class="cliente">
  <tr>
    <td colspan="2"><b>Nome:</b> ${escapar(c.legal_name ?? c.trade_name ?? '')}</td>
    <td><b>CNPJ\\CPF:</b> ${escapar(documento(c.document))}</td>
  </tr>
  <tr>
    <td colspan="2"><b>Endereço:</b> ${escapar(endereco(c))}</td>
    <td><b>Fones:</b> ${escapar(fones)}</td>
  </tr>
  <tr>
    <td><b>Bairro:</b> ${escapar(c.address_district ?? '')}</td>
    <td><b>Cidade:</b> ${escapar(cidade)}</td>
    <td><b>Insc.Est.\\RG:</b> ${escapar(c.state_registration ?? '')}</td>
  </tr>
  <tr>
    <td><b>CEP:</b> ${escapar(c.address_zip_code ?? '')}</td>
    <td colspan="2"><b>E-mail:</b> ${escapar(c.email ?? '')}</td>
  </tr>
</table>`
}

/**
 * O CORPO, agrupado e numerado por ambiente, com `Soma` por bloco.
 *
 * A numeração é o CÓDIGO do ambiente e não a ordem — `01) ESTAR`, `03) COZINHA`
 * pulando o 02 é o comportamento correto, e o `§E` registra isso explicitamente.
 * Ordenar por `order` e numerar por `code` é o que reproduz o legado.
 *
 * Item sem ambiente cai num bloco próprio no fim: o legado tem formulário
 * `CabSemAmb` para o documento inteiro sem ambiente, e uma linha órfã sumindo do
 * papel seria pior que um bloco a mais.
 */
/**
 * O número que abre o bloco do ambiente — `01)`, `03)`.
 *
 * **O `§E` diz que a numeração PULA porque é o código do ambiente, não a ordem**
 * (`01) ESTAR`, `03) COZINHA`, sem 02). Isso vale enquanto o código for um
 * número curto, como é no legado.
 *
 * No Cabinet ele nem sempre é: `QuoteEnvironmentDto.code` aceita o id de
 * `catalog_lookups`, e o seed de dev usa uuid. Medido no par local: o rótulo
 * saía `81763470-d187-4fde-8ec0-e418c7acd560) Sala de Estar` — trinta e seis
 * caracteres de identificador técnico num papel que vai para o cliente.
 *
 * Então a regra é: código CURTO e numérico imprime como está, e o resto cai para
 * a ordem em dois dígitos. Não é perda — quando o código é uuid ele não carrega
 * significado nenhum para quem lê, e a ordem pelo menos numera na sequência em
 * que os ambientes aparecem no documento.
 */
export function numeroDoAmbiente(amb: Ambiente, posicao: number): string {
  // A POSIÇÃO, e não `order`: medido no par local, o seed numera a partir de
  // ZERO e o rótulo saía `00) Sala de Estar`. O legado começa em `01`, e um
  // documento que abre em 00 é o tipo de detalhe que quem confere no balcão
  // nota antes de qualquer outra coisa.
  return /^\d{1,3}$/.test(amb.code) ? amb.code.padStart(2, '0') : String(posicao).padStart(2, '0')
}

/**
 * Um bloco do documento: o ambiente com os itens que caíram nele.
 *
 * Mora aqui, e não em cada template, porque a REGRA é uma só. Dois documentos
 * que agrupam por conta própria acabam numerando o mesmo ambiente de dois
 * jeitos — e quem confere o papel ao lado da tela não tem como saber qual dos
 * dois está certo. O moodboard (`moodboard.ts`) consome exatamente isto.
 */
export type BlocoDeAmbiente = {
  /** `01`, `03` — o código quando curto e numérico, senão a posição. Vazio no órfão. */
  numero: string
  nome: string
  /** `01) ESTAR` — o rótulo da faixa do impresso padrão. */
  rotulo: string
  /** Já ordenados por `lineNumber`. */
  itens: Item[]
}

/**
 * Agrupa os itens por ambiente, na ordem do documento, e devolve só os blocos
 * que TÊM item — bloco vazio no papel é linha em branco com título.
 *
 * Item sem ambiente cai num bloco próprio no fim: o legado tem formulário
 * `CabSemAmb` para o documento inteiro sem ambiente, e uma linha órfã sumindo do
 * papel seria pior que um bloco a mais.
 */
export function agruparPorAmbiente(d: DadosDoImpresso): BlocoDeAmbiente[] {
  const porAmbiente = new Map<string, Item[]>()
  for (const item of d.documento.items) {
    const chave = item.environmentCode ?? ''
    const lista = porAmbiente.get(chave)
    if (lista === undefined) porAmbiente.set(chave, [item])
    else lista.push(item)
  }

  const ordenados = [...d.documento.environments].sort((a, b) => a.order - b.order)
  const blocos: BlocoDeAmbiente[] = []
  const emOrdem = (itens: Item[]): Item[] => [...itens].sort((a, b) => a.lineNumber - b.lineNumber)

  ordenados.forEach((amb, i) => {
    const itens = porAmbiente.get(amb.code) ?? []
    porAmbiente.delete(amb.code)
    if (itens.length === 0) return
    const numero = numeroDoAmbiente(amb, i + 1)
    blocos.push({ numero, nome: amb.name, rotulo: `${numero}) ${amb.name}`, itens: emOrdem(itens) })
  })

  // O que sobrou não tem ambiente declarado no documento.
  for (const [chave, itens] of porAmbiente) {
    if (itens.length === 0) continue
    const nome = chave === '' ? 'SEM AMBIENTE' : 'AMBIENTE NÃO DECLARADO'
    blocos.push({ numero: '', nome, rotulo: nome, itens: emOrdem(itens) })
  }

  return blocos
}

function corpo(d: DadosDoImpresso): string {
  return agruparPorAmbiente(d)
    .map((bloco) => {
      const soma = bloco.itens.reduce((total, i) => total + Number(i.totalCents), 0)
      const linhas = bloco.itens
        .map(
          (i) => `
      <tr>
        <td class="cod">${escapar(i.supplierCode ?? '')}</td>
        <td>${escapar(i.description)}</td>
        <td class="cod">${escapar(i.finish ?? '')}</td>
        <td class="cod">${escapar(i.unit ?? '')}</td>
        <td class="num">${escapar(quantidade(i.quantity))}</td>
        <td class="num">${escapar(moeda(i.unitPriceCents))}</td>
        <td class="num">${escapar(moeda(i.totalCents))}</td>
      </tr>`,
        )
        .join('')

      return `
<div class="ambiente">
  <div class="rotulo">${escapar(bloco.rotulo)}</div>
  <table class="grade">
    <thead>
      <tr>
        <th class="cod">Cód. produto</th>
        <th>Descrição</th>
        <th class="cod">Acab.</th>
        <th class="cod">Unid.</th>
        <th class="num">Quant.</th>
        <th class="num">Vl. Unit.</th>
        <th class="num">Vl. Item</th>
      </tr>
    </thead>
    <tbody>${linhas}</tbody>
    <tfoot>
      <tr><td colspan="6" class="soma">Soma</td><td class="num soma">${escapar(moeda(soma))}</td></tr>
    </tfoot>
  </table>
</div>`
    })
    .join('')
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

/** O documento inteiro, pronto para `gerarPdf`. */
export function montarOrcamento(d: DadosDoImpresso): string {
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 8pt; color: #000; margin: 0; }
  .titulo { font-size: 10pt; font-weight: bold; text-align: center; margin: 0 0 2mm; }
  table { width: 100%; border-collapse: collapse; }
  .faixa td, .cliente td { border: 1px solid #000; padding: 1mm 1.5mm; vertical-align: top; }
  .faixa { margin-bottom: 1.5mm; }
  .cliente { margin-bottom: 2.5mm; }
  .ambiente { margin-bottom: 3mm; }
  /* O bloco de um ambiente não se parte entre páginas quando cabe inteiro — é o
     que o CSS de impressão faz bem, e por isso ele fica aqui e não no motor. */
  .ambiente { break-inside: avoid; }
  .rotulo { font-weight: bold; background: #e8e8e8; padding: 1mm 1.5mm; border: 1px solid #000;
            border-bottom: none; }
  .grade th { background: #f2f2f2; border: 1px solid #000; padding: 0.8mm 1.5mm;
              text-align: left; font-size: 7.5pt; }
  .grade td { border: 1px solid #000; padding: 0.8mm 1.5mm; }
  .grade thead { display: table-header-group; }
  .num { text-align: right; white-space: nowrap; }
  .cod { white-space: nowrap; }
  .soma { font-weight: bold; }
  .total-geral { margin-top: 2mm; text-align: right; font-size: 9.5pt; font-weight: bold; }
  .fechamento { page-break-before: always; }
  .titulo-condicoes { font-weight: bold; margin-bottom: 2mm; }
  .clausulas { margin: 0 0 6mm; padding-left: 5mm; }
  .clausulas li { margin-bottom: 1.5mm; text-align: justify; }
  .validade { margin-bottom: 12mm; }
  .assinatura { margin-top: 16mm; text-align: center; }
  .assinatura .linha { border-top: 1px solid #000; width: 80mm; margin: 0 auto 1mm; }
</style></head>
<body>
  <div class="titulo">${escapar(d.titulo)} ${escapar(String(d.documento.number).padStart(7, '0'))}</div>
  ${faixaDeResponsaveis(d)}
  ${blocoDoCliente(d.cliente)}
  ${corpo(d)}
  <div class="total-geral">Total geral: ${escapar(moeda(d.documento.totalCents))}</div>
  ${fechamento(d)}
</body></html>`
}
