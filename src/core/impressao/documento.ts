/**
 * O que TODO documento impresso tem em comum — timbre, cliente, grade, moldura.
 *
 * ## Por que este arquivo existe, e por que ele nasce no SEGUNDO documento
 *
 * Até a api#202 havia um documento só, e genérico e específico moravam juntos em
 * `orcamento.ts`. O pedido é o momento em que a separação deixa de ser gosto:
 * ela é a diferença entre um layout e dois, e o custo de não fazê-la é o
 * mecanismo que produziu os **199 formulários** do legado — `RltOrcPed*` sozinho
 * tem 20 variantes do MESMO papel, cada uma com sua cópia do cabeçalho.
 *
 * A régua para o que entra aqui é: **serve a um documento que ainda não existe?**
 * O cabeçalho, o rodapé, o bloco do cliente e a grade por ambiente servem — o
 * romaneio e a ficha de produto vão querer os quatro. A faixa de responsáveis com
 * "Validade da Proposta" e as 12 cláusulas de condições comerciais não servem, e
 * ficam com o orçamento.
 *
 * ## O que NÃO mudou na extração, de propósito
 *
 * Nenhum HTML foi reescrito. Os rótulos continuam LITERAIS do `.dfm` do
 * QuickReport (`Responsável Atendimento:`, `Insc.Est.\RG:`), e o layout continua
 * o do `§E` de `docs/legado/achados-exe-2026-08-11.md`, levantado de 5 PDFs
 * reais de 2020 a 2026. Traduzir ou "melhorar" rótulo de documento impresso é
 * mudar o documento — e a comparação lado a lado com o PDF do Softlux, que é o
 * DoD deste trilho, é feita contra esses rótulos.
 *
 * A única coisa que virou parâmetro foi o **rótulo do documento** no canto
 * direito do cabeçalho (`Orçamento`, `Pedido`). Ele viaja em `DadosBase.rotulo`
 * e não como argumento de `cabecalho()` de propósito: o cabeçalho vai no
 * `headerTemplate` do Chromium e o título vai no corpo, em duas chamadas
 * distintas — argumento separado seria uma chance de o mesmo papel sair
 * `Orçamento` no alto e `Pedido` no meio.
 *
 * ## Auto-contido por segurança, não por estilo
 *
 * Sem `<img src>` remoto, sem fonte externa, sem `fetch`. O logo do timbre é
 * CAMINHO no banco (`tenants.logo_url`) e não arquivo, e a ADR-014 §4-B registra
 * que um Chromium buscando URL do cliente transforma estas rotas em SSRF.
 * Enquanto a decisão de armazenamento de imagem não existir (§6.3), o timbre sai
 * em texto — o que o `§E` chama de "logo + razão social" sai como razão social.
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

/**
 * O cabeçalho de documento que orçamento e pedido têm IGUAL.
 *
 * `expiresAt` não está aqui: validade é do orçamento, e é um dos únicos quatro
 * campos que `QuoteDetailDto` tem e `OrderDetailDto` não (com `revision`,
 * `revisionOfId` e `revisionOfNumber`). Pôr um campo opcional aqui faria o
 * pedido carregar um `null` que só existe para o outro documento.
 */
export type DocumentoBase = {
  number: number | string
  series: string | null
  issuedAt: string
  salespersonName: string | null
  professionalName: string | null
  totalCents: number | string
  environments: Ambiente[]
  items: Item[]
}

export type DadosBase = {
  /**
   * O rótulo no canto direito do cabeçalho: `Orçamento`, `Pedido`.
   *
   * Não confundir com `titulo`, que é a linha central do corpo e vem de
   * `print_settings.quote_title` (`Par_TituloImpOrcamento`) — dado configurável
   * por empresa, não constante de template.
   */
  rotulo: string
  titulo: string
  timbre: Timbre
  cliente: Cliente | null
  documento: DocumentoBase
  /** Data/hora de emissão do PAPEL, não do documento. Vai no rodapé. */
  emitidoEm: string
}

/** `SEM INDICAÇÃO` é o que o legado imprime quando não há arquiteto. */
export const SEM_INDICACAO = 'SEM INDICAÇÃO'

export function endereco(o: {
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
export function cabecalho(d: DadosBase): string {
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
        <div style="font-size:11pt;font-weight:bold;">${escapar(d.rotulo)}</div>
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
export function rodape(d: DadosBase): string {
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

export function blocoDoCliente(c: Cliente | null): string {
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
function numeroDoAmbiente(amb: Ambiente, posicao: number): string {
  // A POSIÇÃO, e não `order`: medido no par local, o seed numera a partir de
  // ZERO e o rótulo saía `00) Sala de Estar`. O legado começa em `01`, e um
  // documento que abre em 00 é o tipo de detalhe que quem confere no balcão
  // nota antes de qualquer outra coisa.
  return /^\d{1,3}$/.test(amb.code) ? amb.code.padStart(2, '0') : String(posicao).padStart(2, '0')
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
export function corpo(d: DadosBase): string {
  const porAmbiente = new Map<string, Item[]>()
  for (const item of d.documento.items) {
    const chave = item.environmentCode ?? ''
    const lista = porAmbiente.get(chave)
    if (lista === undefined) porAmbiente.set(chave, [item])
    else lista.push(item)
  }

  const ordenados = [...d.documento.environments].sort((a, b) => a.order - b.order)
  const blocos: string[] = []

  const desenhar = (rotulo: string, itens: Item[]): void => {
    if (itens.length === 0) return
    const soma = itens.reduce((total, i) => total + Number(i.totalCents), 0)
    const linhas = itens
      .sort((a, b) => a.lineNumber - b.lineNumber)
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

    blocos.push(`
<div class="ambiente">
  <div class="rotulo">${escapar(rotulo)}</div>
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
</div>`)
  }

  ordenados.forEach((amb, i) => {
    desenhar(`${numeroDoAmbiente(amb, i + 1)}) ${amb.name}`, porAmbiente.get(amb.code) ?? [])
    porAmbiente.delete(amb.code)
  })
  // O que sobrou não tem ambiente declarado no documento.
  for (const [chave, itens] of porAmbiente) {
    desenhar(chave === '' ? 'SEM AMBIENTE' : 'AMBIENTE NÃO DECLARADO', itens)
  }

  return blocos.join('')
}

/**
 * O CSS COMUM aos dois documentos.
 *
 * Uma folha só para o que os dois usam, e não uma cópia por documento: a
 * fidelidade ao `§E` está aqui dentro (corpo 8pt, grade com borda 1px, `Soma` em
 * negrito), e duas cópias divergiriam na primeira vez que alguém acertasse a
 * margem de um dos dois.
 *
 * **O que só UM documento usa entra por `estiloExtra` da moldura, e isso foi
 * MEDIDO.** As regras de `.pagamento`/`.parcelas` moravam aqui, e o efeito era o
 * orçamento carregar cinco regras que ele nunca aplica. Não quebrava nada — mas
 * uma comparação do HTML antes e depois da extração acusava a diferença, e a
 * garantia que vale a pena poder afirmar é a forte: **o orçamento sai byte a
 * byte igual ao que saía antes de `documento.ts` existir.** Regra morta no
 * documento errado é barata de evitar e cara de explicar depois.
 */
export const ESTILO = `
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
`

/**
 * A MOLDURA: a página inteira, com os pedaços que variam recebidos prontos.
 *
 * Cabeçalho e rodapé NÃO entram aqui — eles vão em `headerTemplate`/
 * `footerTemplate` do Chromium (ver `motor.ts`), porque o `§E` pede o cabeçalho
 * REPETIDO em toda página e `Página :N` no rodapé. Conteúdo em margem de página
 * é o que o CSS de impressão não posiciona, e é a razão nº1 de a D2 ter
 * escolhido o servidor em vez do browser.
 */
export function moldura(
  d: DadosBase,
  partes: {
    faixa: string
    /** CSS que só ESTE documento usa. Ver o cabeçalho de `ESTILO`. */
    estiloExtra?: string
    /** Bloco entre o total geral e o fechamento. Ausente NÃO deixa linha vazia. */
    aposOTotal?: string
    fechamento: string
  },
): string {
  // `filter` e não interpolação direta: um `${x ?? ''}` numa linha própria deixa
  // a linha em BRANCO quando o bloco não existe, e foi assim que a extração
  // mudou o HTML do orçamento sem mudar nada visível. Aqui a diferença entre
  // "não tem bloco" e "tem bloco vazio" some do arquivo, e não só da tela.
  const miolo = [
    partes.faixa,
    blocoDoCliente(d.cliente),
    corpo(d),
    `<div class="total-geral">Total geral: ${escapar(moeda(d.documento.totalCents))}</div>`,
    partes.aposOTotal,
    partes.fechamento,
  ]
    .filter((p): p is string => p !== undefined && p !== '')
    .join('\n  ')

  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><style>${ESTILO}${partes.estiloExtra ?? ''}</style></head>
<body>
  <div class="titulo">${escapar(d.titulo)} ${escapar(String(d.documento.number).padStart(7, '0'))}</div>
  ${miolo}
</body></html>`
}
