/**
 * O MOODBOARD — o mesmo orçamento como PRANCHA DE PROJETO, não como grade.
 *
 * Fase A da issue `cabinet-erp-web#377`. A espec e o mockup aprovados pelo user
 * (sessão Cowork de 2026-08-26) estão em `docs/design/moodboard/` do front:
 * `espec-moodboard.md` e `mockup-moodboard-orcamento.html`. O CSS e a composição
 * daqui saem de lá quase literais — o que mudou está declarado neste comentário,
 * e cada mudança tem motivo medido, não gosto.
 *
 * ## Por que é TEMPLATE e não documento novo
 *
 * A ADR-014 §2 é o achado que governa este arquivo: os 20 formulários
 * `RltOrcPed*` do legado não são 20 documentos, são **um documento com cinco
 * eixos binários** que o Delphi não sabia parametrizar e então clonou. Repetir
 * isso aqui seria a mesma dívida com sintaxe nova. Então: um segundo TEMPLATE ao
 * lado do padrão, os dois consumindo o MESMO `DadosDoImpresso` e o MESMO
 * agrupamento (`agruparPorAmbiente`), e os eixos como parâmetro.
 *
 * ## Os três desvios do mockup, e por que
 *
 * 1. **As fontes não vêm da rede.** O mockup carrega Metropolis (jsDelivr),
 *    Courier Prime e Cutive Mono (Google Fonts). O motor não busca URL nenhuma —
 *    é a regra de SSRF da ADR §4-B, e `setContent` sem rede é o que a garante.
 *    Então cada família vira PILHA: o nome do mockup primeiro (se a máquina que
 *    renderiza tiver a fonte instalada, ela ganha) e um genérico atrás. O que o
 *    desenho pede de verdade é o CONTRASTE — corpo em sem-serifa, todo NÚMERO em
 *    monoespaçada — e a pilha preserva isso em qualquer máquina. Embutir os
 *    arquivos em base64 resolveria a fidelidade e custa dependência nova no
 *    `package.json`, que não é decisão deste trilho.
 * 2. **O rodapé de página sai do `@page` e vai para o `footerTemplate`.** O
 *    mockup escreve `@bottom-left`/`@bottom-right` com `counter(page)`, que é
 *    CSS Paged Media — o Paged.js do mockup implementa, o Chromium NÃO. É
 *    exatamente o "Chrome não renderiza conteúdo em margin box de `@page`" que a
 *    ADR-014 §4-A registra como razão de o render ter vindo para o servidor. O
 *    conteúdo é o mesmo, escrito em `rodapeMoodboard`.
 * 3. **Não há chip de camada de luz.** O mockup mostra `Foco · G9 4W · 2700K` e
 *    a própria espec diz que aqueles vieram derivados À MÃO do nome do produto.
 *    O servidor não tem spec estruturada de catálogo (é decisão aberta da fase
 *    B), e adivinhar potência e temperatura pela descrição seria imprimir dado
 *    inventado num papel que vai assinado para o cliente. O lugar do chip fica
 *    vazio até a fase que traz o dado.
 *
 * ## O que é dado, e o que é branding
 *
 * A paleta e a tipografia são o design system do SITE da Vertz, medidos pela
 * espec no repo `vertz-wp-astro1`. **São branding do TENANT, não do produto
 * Cabinet** — e hoje `tenants` guarda timbre (`0068`), não cor. Enquanto não
 * houver coluna de marca, a paleta fica em `PALETA`, num lugar só, para que o
 * dia em que ela vier do banco seja uma troca e não uma varredura.
 *
 * Texto comercial continua NÃO morando aqui: título vem de
 * `print_settings.quote_title` e as cláusulas de `print_clauses`, como no
 * impresso padrão. Cláusula inventada por servidor sai assinada pelo cliente.
 */

import type { Margem } from './motor.ts'
import {
  agruparPorAmbiente,
  type BlocoDeAmbiente,
  type DadosDoImpresso,
  data,
  escapar,
  type Item,
  moeda,
  quantidade,
} from './orcamento.ts'

/**
 * A margem do `@page` do mockup: `16mm 13mm 18mm`.
 *
 * Diferente do impresso padrão, aqui o topo NÃO carrega banda de cabeçalho — o
 * moodboard não repete timbre por página (a capa faz esse papel), e por isso
 * 16mm é margem de respiro e não espaço reservado para conteúdo. A base é maior
 * porque ali mora a faixa do `footerTemplate`.
 */
export const MARGEM_MOODBOARD: Margem = {
  topo: '16mm',
  base: '18mm',
  esquerda: '13mm',
  direita: '13mm',
}

/**
 * Os eixos do documento, na acepção da ADR-014 §2.
 *
 * Só um está implementado nesta fase, e é o que a issue pede: **com/sem valor
 * unitário**. Ele é um eixo de VERDADE do legado (`Ficha` × `FichaResumo`), e no
 * moodboard significa a coluna `Vl. Unit.` da lista consolidada — os cartões do
 * ambiente nunca mostram unitário, mostram o valor do item, como no mockup.
 *
 * O eixo NÃO tem parâmetro no contrato ainda: a operação `PrintQuote` publica só
 * `template` nesta fase. Ele existe como parâmetro de função para que a fase que
 * o publicar ligue um fio, e não reescreva o template.
 *
 * O toggle `valores` do mockup, que esconde TODO preço, é outra coisa: é a
 * versão que o arquiteto circula, e vive na página compartilhável da fase C.
 */
export type EixosDoMoodboard = {
  comValorUnitario: boolean
}

export const EIXOS_PADRAO: EixosDoMoodboard = { comValorUnitario: true }

/** O design system do site da Vertz, medido pela espec. Branding do tenant. */
const PALETA = {
  bg: '#F4F1EA',
  surface: '#E3DDD6',
  card: '#FFFFFF',
  ink: '#2B2B2B',
  inkSoft: '#6B6F73',
  hair: 'rgba(26,26,26,.14)',
  primary: '#FFC107',
} as const

/** O glifo ✦ do site, que a espec lista como padrão aplicado. */
const GLIFO = '✦'

/**
 * Unidades que medem COMPRIMENTO — perfil, fita, arandela por metro linear.
 *
 * Serve para escolher o desenho do placeholder, e a escolha é feita sobre DADO
 * (`quote_items.unit`), não sobre palpite do texto da descrição. Classificar
 * "isto é um spot" lendo o nome do produto seria inventar categoria que o
 * catálogo não tem — e o erro apareceria como um desenho errado ao lado de uma
 * peça certa.
 */
const UNIDADES_LINEARES = new Set(['M', 'MT', 'ML', 'MTS', 'METRO', 'METROS'])

function ehLinear(item: Item): boolean {
  return UNIDADES_LINEARES.has((item.unit ?? '').trim().toUpperCase())
}

function somaDe(itens: Item[]): number {
  return itens.reduce((total, i) => total + Number(i.totalCents), 0)
}

/** O item de MAIOR valor do ambiente — a âncora 2×2 da composição. */
function ancoraDe(itens: Item[]): Item | null {
  if (itens.length < 2) return null
  let maior: Item | null = null
  for (const item of itens) {
    if (maior === null || Number(item.totalCents) > Number(maior.totalCents)) maior = item
  }
  return maior
}

function nomeDoCliente(d: DadosDoImpresso): string {
  return d.cliente?.legal_name ?? d.cliente?.trade_name ?? ''
}

function cidadeDoCliente(d: DadosDoImpresso): string {
  const c = d.cliente
  if (c === null || c === undefined) return ''
  if (c.address_city === null || c.address_city === '') return ''
  return c.address_state === null ? c.address_city : `${c.address_city}/${c.address_state}`
}

/**
 * `0000001` — o número com sete casas, como o legado o imprime.
 *
 * Sem o `Nº` na frente, e é de propósito: o rótulo vem do TÍTULO, que é dado
 * (`print_settings.quote_title`, `PROPOSTA DE PROJETO Nº`). O impresso padrão
 * concatena os dois do mesmo jeito; escrever `Nº` aqui imprimiria dois.
 */
function numeroDoDocumento(d: DadosDoImpresso): string {
  return String(d.documento.number).padStart(7, '0')
}

function plural(quantos: number, singular: string, plural: string): string {
  return `${quantos} ${quantos === 1 ? singular : plural}`
}

/**
 * A CAPA: manchete entre hairlines (`ed-pagehead` do site) e o bloco label/valor.
 *
 * A manchete é o nome da OBRA quando existe, e o do cliente quando não — que é o
 * que o mockup faz ("Residência Cliente Exemplo"). Nada aqui é inventado: obra é
 * `quotes.project_name` e o resto sai do parceiro e do documento.
 */
function capa(d: DadosDoImpresso, blocos: BlocoDeAmbiente[]): string {
  const cliente = nomeDoCliente(d)
  const obra = d.documento.projectName ?? ''
  const manchete = obra !== '' ? obra : cliente
  const pecas = d.documento.items.length

  const linhaDeApoio = [
    plural(blocos.length, 'ambiente', 'ambientes'),
    plural(pecas, 'peça', 'peças'),
    cidadeDoCliente(d),
  ]
    .filter((p) => p !== '')
    .join(` ${GLIFO} `)

  const meta: string[] = []
  const celula = (rotulo: string, valor: string, classe = ''): void => {
    if (valor === '') return
    meta.push(
      `<div${classe === '' ? '' : ` class="${classe}"`}><dt>${escapar(rotulo)}</dt>` +
        `<dd${classe === 'money' ? ' class="num"' : ''}>${escapar(valor)}</dd></div>`,
    )
  }
  celula('Consultor', d.documento.salespersonName ?? '')
  celula('Arquiteto', d.documento.professionalName ?? '')
  celula('Emissão', data(d.documento.issuedAt))
  celula('Validade', data(d.documento.expiresAt))
  celula('Investimento', `R$ ${moeda(d.documento.totalCents)}`, 'money')

  const timbre = d.timbre.legal_name ?? d.timbre.name

  return `
<header class="capa wrap">
  <div class="kicker">${escapar(timbre)} <b>${GLIFO}</b> ${escapar(d.titulo)} ${escapar(numeroDoDocumento(d))}</div>
  <h1>${escapar(manchete)}</h1>
  ${obra !== '' && cliente !== '' ? `<div class="cliente">${escapar(cliente)}</div>` : ''}
  ${linhaDeApoio === '' ? '' : `<div class="apoio">${escapar(linhaDeApoio)}</div>`}
  <dl class="meta">${meta.join('')}</dl>
</header>`
}

/** O ÍNDICE: `Nº 01` sobre régua, e um cartão por ambiente. */
function indice(blocos: BlocoDeAmbiente[]): string {
  if (blocos.length === 0) return ''
  const cartoes = blocos
    .map(
      (b) => `
    <div class="verbete">
      <div class="n">${escapar(b.numero === '' ? '—' : b.numero)}</div>
      <div class="nm">${escapar(b.nome)}</div>
      <div class="ct">${escapar(plural(b.itens.length, 'peça', 'peças'))}</div>
    </div>`,
    )
    .join('')

  return `
<section class="indice wrap">
  <div class="sec-label" data-num="Nº 01"><h2>Ambientes do projeto</h2></div>
  <div class="indice-grid">${cartoes}</div>
</section>`
}

/**
 * A SEÇÃO de um ambiente: prancha com marca d'água, rótulo lateral e a colagem.
 *
 * A composição não é grade uniforme de propósito — a espec registra que grade
 * uniforme lê como tabela, e o documento já tem uma tabela (a lista
 * consolidada). A âncora é o item de MAIOR valor, ocupando 2×2.
 */
function secaoDeAmbiente(bloco: BlocoDeAmbiente, posicao: number, total: number): string {
  const ancora = ancoraDe(bloco.itens)
  const acabamentos = [...new Set(bloco.itens.map((i) => (i.finish ?? '').trim()))]
    .filter((a) => a !== '')
    .join(` ${GLIFO} `)

  const cartoes = bloco.itens
    .map((item) => {
      const heroi = item === ancora ? ' heroi' : ''
      const glifo = ehLinear(item) ? '#i-linear' : '#i-peca'
      const medida = [quantidade(item.quantity), item.unit ?? ''].filter((p) => p !== '').join(' ')
      return `
    <div class="card${heroi}">
      <div class="thumb">
        <svg viewBox="0 0 100 100" fill="none" stroke-width="4"><use href="${glifo}"/></svg>
        <span class="ph">imagem ilustrativa</span>
      </div>
      <div class="card-b">
        <span class="cod">${escapar(item.supplierCode ?? '')}</span>
        <span class="nome">${escapar(item.description)}</span>
        <div class="qtd-row">
          <span class="qtd">${escapar(medida)}</span>
          <span class="preco">R$ ${escapar(moeda(item.totalCents))}</span>
        </div>
      </div>
    </div>`
    })
    .join('')

  const numero = bloco.numero === '' ? '—' : bloco.numero
  const marca = `${numero}.${String(total).padStart(2, '0')}`

  return `
<section class="ambiente wrap">
  <span class="amb-marca">${escapar(marca)}</span>
  <span class="lateral">Ambiente ${escapar(String(posicao))} de ${escapar(String(total))}</span>
  <div class="amb-head">
    <span class="amb-num">${escapar(numero)}</span>
    <h2>${escapar(bloco.nome)}</h2>
    <div class="soma">
      <div class="lbl">soma do ambiente</div>
      <div class="val">R$ ${escapar(moeda(somaDe(bloco.itens)))}</div>
    </div>
  </div>
  ${acabamentos === '' ? '' : `<div class="amb-sub">Acabamento: <b>${escapar(acabamentos)}</b></div>`}
  <div class="cards">${cartoes}</div>
</section>`
}

/**
 * A LISTA CONSOLIDADA: o documento inteiro numa tabela, ambiente a ambiente.
 *
 * É a peça que o cliente leva para conferir e o instalador para comprar — e a
 * única parte do moodboard que se parece com o impresso padrão, de propósito.
 *
 * **Desconto só aparece quando existe.** O total do documento pode diferir da
 * soma dos itens; a diferença é dado (desconto de cabeçalho), e imprimir uma
 * linha `Desconto R$ 0,00` fixa seria enfeite dizendo que houve negociação.
 */
function listaConsolidada(
  d: DadosDoImpresso,
  blocos: BlocoDeAmbiente[],
  eixos: EixosDoMoodboard,
): string {
  const colunas = eixos.comValorUnitario ? 5 : 4
  const subtotal = somaDe(d.documento.items)
  const total = Number(d.documento.totalCents)
  const diferenca = subtotal - total

  const linhas = blocos
    .map((b) => {
      const itens = b.itens
        .map(
          (i) => `
      <tr>
        <td class="cod">${escapar(i.supplierCode ?? '')}</td>
        <td>${escapar(i.description)}</td>
        <td class="r">${escapar([quantidade(i.quantity), i.unit ?? ''].filter((p) => p !== '').join(' '))}</td>
        ${eixos.comValorUnitario ? `<td class="r">${escapar(moeda(i.unitPriceCents))}</td>` : ''}
        <td class="r">${escapar(moeda(i.totalCents))}</td>
      </tr>`,
        )
        .join('')
      const rotulo = b.numero === '' ? b.nome : `${b.numero} ${GLIFO} ${b.nome}`
      return `
      <tr class="amb-row">
        <td colspan="${colunas - 1}">${escapar(rotulo)}</td>
        <td class="r">R$ ${escapar(moeda(somaDe(b.itens)))}</td>
      </tr>${itens}`
    })
    .join('')

  return `
<section class="lista wrap">
  <div class="sec-label" data-num="Nº 02"><h2>Lista de compras ${GLIFO} consolidada</h2></div>
  <table>
    <thead>
      <tr>
        <th>Cód.</th>
        <th>Descrição</th>
        <th class="r">Qtd.</th>
        ${eixos.comValorUnitario ? '<th class="r">Vl. Unit.</th>' : ''}
        <th class="r">Vl. Item</th>
      </tr>
    </thead>
    <tbody>${linhas}</tbody>
  </table>
  <div class="totais">
    <div><span>Subtotal</span><span>R$ ${escapar(moeda(subtotal))}</span></div>
    ${diferenca === 0 ? '' : `<div><span>${diferenca > 0 ? 'Desconto' : 'Acréscimo'}</span><span>R$ ${escapar(moeda(Math.abs(diferenca)))}</span></div>`}
    <div class="tt"><span>Total</span><span>R$ ${escapar(moeda(total))}</span></div>
  </div>
</section>`
}

/**
 * As CONDIÇÕES: as cláusulas do `print_clauses` e a linha de assinatura.
 *
 * O mockup fecha com o botão "Aprovar proposta" — que é aceite online, fase C,
 * e não existe em papel. Enquanto ele não existir, o PDF precisa de onde
 * assinar: proposta sem via assinada não vira pedido em lugar nenhum.
 */
function condicoes(d: DadosDoImpresso): string {
  const clausulas = [...d.clausulas]
    .sort((a, b) => a.line_number - b.line_number)
    .map((c) => `<li>${escapar(c.text)}</li>`)
    .join('')

  return `
<section class="condicoes wrap">
  <div class="sec-label" data-num="Nº 03"><h2>Condições comerciais</h2></div>
  <ol class="clausulas">${clausulas}</ol>
  <div class="assinatura">
    <div class="linha"></div>
    <div>${escapar(nomeDoCliente(d))}</div>
  </div>
</section>`
}

/** O RODAPÉ do documento: o timbre, que aqui não repete por página. */
function rodapeDoCorpo(d: DadosDoImpresso): string {
  const t = d.timbre
  const endereco = [t.address_street, t.address_number, t.address_complement]
    .filter((p) => p !== null && p !== '')
    .join(', ')
  const cidade =
    t.address_city !== null && t.address_state !== null
      ? `${t.address_city}/${t.address_state}`
      : (t.address_city ?? '')
  const contato = [t.phone, t.email].filter((p) => p !== null && p !== '').join(` ${GLIFO} `)

  return `
<footer class="rodape wrap">
  <div>
    <h3>${escapar(t.legal_name ?? t.name)}</h3>
    <p>${escapar([endereco, t.address_district, cidade].filter((p) => p !== '').join(` ${GLIFO} `))}</p>
    <p>${escapar(contato)}</p>
  </div>
  <div>
    <h3>Proposta</h3>
    <p>Nº ${escapar(numeroDoDocumento(d))}${d.documento.series === null ? '' : ` ${GLIFO} série ${escapar(d.documento.series)}`}</p>
    <p>Emitida em ${escapar(data(d.documento.issuedAt))}${d.documento.expiresAt === null ? '' : ` ${GLIFO} válida até ${escapar(data(d.documento.expiresAt))}`}</p>
    <p>Imagens ilustrativas — a foto do catálogo entra na versão final.</p>
  </div>
</footer>`
}

/**
 * A faixa de rodapé de PÁGINA, para o `footerTemplate` do Chromium.
 *
 * É o `@bottom-left`/`@bottom-right` do mockup, escrito onde o Chromium
 * enxerga. HTML isolado, com estilo inline: o Chromium renderiza a banda num
 * documento próprio, sem o CSS do corpo.
 */
export function rodapeMoodboard(d: DadosDoImpresso): string {
  const timbre = d.timbre.legal_name ?? d.timbre.name
  return `
<div style="width:100%;font-family:'Courier Prime',ui-monospace,monospace;font-size:7pt;
            color:${PALETA.inkSoft};padding:0 13mm;box-sizing:border-box;">
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="text-align:left;letter-spacing:.12em;">${escapar(timbre.toUpperCase())} ${GLIFO} ${escapar(d.titulo.toUpperCase())} ${escapar(numeroDoDocumento(d))}</td>
      <td style="text-align:right;color:${PALETA.ink};">
        <span class="pageNumber"></span> / <span class="totalPages"></span>
      </td>
    </tr>
  </table>
</div>`
}

/**
 * Os dois desenhos de placeholder, embutidos como `<defs>` no próprio documento.
 *
 * São os do mockup, reduzidos a DOIS porque só duas categorias saem de dado:
 * peça (`PC`, `UN`) e linear (`MT`). Ficam até a fase B trazer foto de catálogo,
 * e continuam sem `src` remoto — o motor não busca URL.
 */
function glifosDePlaceholder(): string {
  return `
<svg width="0" height="0" style="position:absolute">
  <defs>
    <g id="i-peca" fill="none" stroke-width="3" stroke-linecap="round">
      <circle cx="50" cy="40" r="18"/>
      <path d="M43 58 v8 h14 v-8"/><line x1="45" y1="72" x2="55" y2="72"/>
      <line x1="47" y1="78" x2="53" y2="78"/>
    </g>
    <g id="i-linear" fill="none" stroke-width="3" stroke-linecap="round">
      <rect x="14" y="40" width="72" height="16" rx="3"/>
      <line x1="22" y1="63" x2="30" y2="70"/><line x1="40" y1="63" x2="48" y2="70"/>
      <line x1="58" y1="63" x2="66" y2="70"/><line x1="74" y1="63" x2="82" y2="70"/>
    </g>
  </defs>
</svg>`
}

/** O CSS do mockup, adaptado para o papel. Os nomes de classe são os de lá. */
function estilo(): string {
  return `
  :root{
    --bg:${PALETA.bg}; --surface:${PALETA.surface}; --card:${PALETA.card};
    --ink:${PALETA.ink}; --ink-soft:${PALETA.inkSoft}; --hair:${PALETA.hair};
    --primary:${PALETA.primary};
    --body:'Metropolis','Helvetica Neue',Helvetica,Arial,sans-serif;
    --display:'Courier Prime','DejaVu Sans Mono','Courier New',ui-monospace,monospace;
    --mono:'Cutive Mono','DejaVu Sans Mono','Courier New',ui-monospace,monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--bg);color:var(--ink);font-family:var(--body);line-height:1.55;
       -webkit-print-color-adjust:exact;print-color-adjust:exact}
  .wrap{width:100%;padding:0 2px}

  /* capa: pagehead editorial (manchete entre hairlines) */
  .capa{padding:18px 2px 0}
  .kicker{font-family:var(--display);font-size:9px;font-weight:700;letter-spacing:.14em;
          text-transform:uppercase;color:var(--ink-soft);margin-bottom:14px}
  .kicker b{color:var(--primary)}
  .capa h1{font-family:var(--body);font-weight:400;text-transform:uppercase;font-size:46px;
           line-height:.98;letter-spacing:-.03em;border-top:1px solid var(--hair);
           border-bottom:1px solid var(--hair);padding:14px 0 18px}
  .capa .cliente{font-family:var(--mono);font-size:12px;letter-spacing:.2em;text-transform:uppercase;
                 color:var(--ink);margin-top:14px}
  .capa .apoio{font-family:var(--mono);font-size:11px;letter-spacing:.18em;text-transform:uppercase;
               color:var(--ink-soft);margin-top:6px}
  .meta{display:flex;margin-top:28px;border-top:1px solid var(--hair)}
  .meta div{flex:1;padding:14px 14px 14px 0;border-right:1px solid var(--hair)}
  .meta div:last-child{border-right:0;text-align:right;padding-right:0}
  .meta dt{font-size:8px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;
           color:var(--ink-soft);margin-bottom:5px}
  .meta dd{font-size:11px}
  .meta dd.num{font-family:var(--mono);font-size:15px}

  /* rótulo de seção: ed-rule + ed-num */
  .sec-label{display:block;border-top:1px solid var(--hair);padding-top:12px;margin-bottom:22px}
  .sec-label::before{content:attr(data-num);display:block;font-family:var(--mono);font-size:13px;
                     color:var(--ink-soft);margin-bottom:6px}
  .sec-label h2{font-size:9.5px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;
                color:var(--ink-soft)}

  .indice{padding:38px 2px 30px}
  /* Hairline por BORDA, e não por gap sobre fundo: a última linha do índice
     quase nunca fecha (6 ambientes em 5 colunas), e o fundo do container pintava
     a sobra de cinza — no papel isso lê como falha de impressão, não como grade. */
  .indice-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));
               border-top:1px solid var(--hair);border-left:1px solid var(--hair)}
  .indice .verbete{padding:14px 12px;border-right:1px solid var(--hair);
                   border-bottom:1px solid var(--hair)}
  .indice .n{font-family:var(--mono);font-size:17px;color:var(--ink-soft)}
  .indice .nm{font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;margin-top:5px}
  .indice .ct{font-family:var(--mono);font-size:10px;color:var(--ink-soft);margin-top:3px}

  /* ambiente: prancha */
  .ambiente{padding:34px 2px 34px 20px;border-top:1px solid var(--hair);position:relative}
  .amb-marca{position:absolute;top:28px;right:0;font-family:var(--mono);font-size:96px;line-height:1;
             color:var(--ink);opacity:.08;z-index:0}
  .lateral{position:absolute;left:0;top:52px;writing-mode:vertical-rl;transform:rotate(180deg);
           font-family:var(--display);font-size:8px;font-weight:700;letter-spacing:.22em;
           text-transform:uppercase;color:var(--ink-soft);opacity:.7}
  .amb-head,.cards,.amb-sub{position:relative;z-index:1}
  .amb-head{display:flex;align-items:baseline;gap:14px;margin-bottom:5px}
  .amb-num{font-family:var(--mono);font-size:13px;color:var(--ink-soft)}
  .amb-head h2{font-family:var(--body);font-weight:400;text-transform:uppercase;font-size:28px;
               letter-spacing:-.02em}
  .amb-head .soma{margin-left:auto;text-align:right}
  .amb-head .soma .lbl{font-size:7.5px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;
                       color:var(--ink-soft)}
  .amb-head .soma .val{font-family:var(--mono);font-size:17px}
  .amb-sub{font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-soft);
           margin-bottom:14px;border-bottom:1px solid var(--hair);padding-bottom:8px}
  .amb-sub b{color:var(--ink);font-weight:600}

  /* cards: colagem com âncora */
  .cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));
         grid-auto-flow:dense;gap:10px}
  .card{background:var(--card);border:1px solid var(--surface);display:flex;flex-direction:column}
  .card.heroi{grid-column:span 2;grid-row:span 2}
  /* No herói quem cresce é a IMAGEM. Sem travar o miolo, os dois disputavam o
     espaço da célula 2x2 e sobrava um vão branco entre a descrição e o preço. */
  .card.heroi .thumb{aspect-ratio:auto;flex:1;min-height:190px}
  .card.heroi .card-b{flex:none}
  .card.heroi .nome{font-size:13px}
  .card.heroi .preco{font-size:16px}
  .thumb{aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;
         border-bottom:1px solid var(--surface);position:relative;background:#F8F6F1}
  /* O brilho âmbar do mockup fica SÓ na âncora, e a razão é medida: o Chromium
     rasteriza um gradiente por cartão, e o mesmo documento saiu com 1.273 KB
     contra 121 KB sem eles — dez vezes o arquivo de uma proposta que vai por
     e-mail, e a fase B ainda vai somar foto de catálogo. Na âncora o brilho faz
     o trabalho que o desenho pede (é a peça em destaque); repetido em 29
     miniaturas ele vira custo sem leitura. */
  .card.heroi .thumb{background:radial-gradient(105% 105% at 50% 112%,
                     rgba(255,193,7,.22) 0%, rgba(255,193,7,.05) 45%,
                     rgba(244,241,234,0) 78%), #F8F6F1}
  .thumb svg{width:56%;height:56%;stroke:var(--ink);opacity:.8}
  .thumb .ph{position:absolute;bottom:6px;right:8px;font-family:var(--mono);font-size:7px;
             letter-spacing:.1em;text-transform:uppercase;color:var(--ink-soft);opacity:.6}
  .card-b{padding:10px 11px 12px;display:flex;flex-direction:column;gap:5px;flex:1}
  .cod{font-family:var(--mono);font-size:9px;letter-spacing:.06em;color:var(--ink-soft);
       text-transform:uppercase}
  .nome{font-size:10.5px;line-height:1.4;flex:1}
  .qtd-row{display:flex;justify-content:space-between;align-items:baseline;
           border-top:1px solid var(--hair);padding-top:7px;margin-top:3px}
  .qtd{font-family:var(--mono);font-size:9.5px;color:var(--ink-soft)}
  .preco{font-family:var(--mono);font-size:12.5px}

  /* lista consolidada */
  .lista{padding:34px 2px}
  table{width:100%;border-collapse:collapse;font-size:10px}
  thead th{font-family:var(--display);font-size:8px;font-weight:700;letter-spacing:.12em;
           text-transform:uppercase;color:var(--ink-soft);text-align:left;padding:8px 8px;
           border-top:1px solid var(--ink);border-bottom:1px solid var(--hair)}
  thead{display:table-header-group}
  tbody td{padding:7px 8px;border-bottom:1px solid var(--hair);vertical-align:top}
  tbody tr.amb-row td{font-family:var(--mono);font-size:11px;letter-spacing:.04em;
                      text-transform:uppercase;background:var(--surface)}
  td.r,th.r{text-align:right;font-variant-numeric:tabular-nums;font-family:var(--mono);
            white-space:nowrap}
  .totais{margin-top:20px;margin-left:auto;max-width:300px}
  .totais div{display:flex;justify-content:space-between;padding:7px 4px;
              border-bottom:1px solid var(--hair);font-size:11px}
  .totais .tt{border-bottom:0;border-top:1px solid var(--ink);margin-top:4px;padding-top:12px}
  .totais .tt span:first-child{font-size:9px;font-weight:600;letter-spacing:.2em;
                               text-transform:uppercase}
  .totais .tt span:last-child{font-family:var(--mono);font-size:20px}

  .condicoes{padding:34px 2px}
  .clausulas{margin:0 0 10mm;padding-left:5mm;font-size:10px}
  .clausulas li{margin-bottom:2mm;text-align:justify}
  .assinatura{margin-top:14mm;text-align:center;font-size:11px}
  .assinatura .linha{border-top:1px solid var(--ink);width:80mm;margin:0 auto 1mm}

  .rodape{border-top:1px solid var(--hair);padding:26px 2px 0;font-size:9.5px;
          color:var(--ink-soft);display:grid;grid-template-columns:1fr 1fr;gap:24px}
  .rodape h3{font-family:var(--display);font-size:8px;font-weight:700;letter-spacing:.2em;
             text-transform:uppercase;color:var(--ink);margin-bottom:8px}
  .rodape p{margin-bottom:4px}

  /* paginação: o resto do @page do mockup mora no motor (margem) e no footerTemplate */
  .capa{break-after:page}
  .ambiente,.lista{break-before:page}
  .card,.amb-head,.sec-label,.totais,.assinatura{break-inside:avoid}`
}

/** O documento inteiro, pronto para `gerarPdf`. */
export function montarMoodboard(
  d: DadosDoImpresso,
  eixos: EixosDoMoodboard = EIXOS_PADRAO,
): string {
  const blocos = agruparPorAmbiente(d)
  const secoes = blocos.map((b, i) => secaoDeAmbiente(b, i + 1, blocos.length)).join('')

  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><style>${estilo()}
</style></head>
<body>
${glifosDePlaceholder()}
${capa(d, blocos)}
${indice(blocos)}
${secoes}
${listaConsolidada(d, blocos, eixos)}
${condicoes(d)}
${rodapeDoCorpo(d)}
</body></html>`
}
