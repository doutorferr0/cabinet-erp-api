/**
 * As rotas de IMPRESSÃO — fase B do G10 (issue #163).
 *
 * `PrintQuote` é a primeira operação do contrato a devolver `application/pdf`.
 * A decisão que a trouxe está na ADR-014, respondida pelo user em 2026-08-24, e
 * o layout que ela reproduz é o `§E` de `achados-exe-2026-08-11` — 5 PDFs reais
 * do Softlux, de 2020 a 2026.
 *
 * ## `orcamento:imprimir` é permissão FINA, e o motivo não é arrumação
 *
 * O `CLAUDE.md` fixa que **leitura não é filtrada por papel**: quem tem vínculo
 * lê tudo da empresa, e é para isso que `viewer` existe. Imprimir seria a
 * primeira exceção — e por isso ela não entra na MATRIZ.
 *
 * A matriz (`src/core/http/classificacao.ts`) governa ESCRITA, por FAMÍLIA de
 * caminho: pôr `orcamento:imprimir` lá fecharia `/api/quotes` inteiro para quem
 * não a tem, que é o contrário do que ela significa. É a mesma razão que pôs
 * `venda:desconto-acima-do-teto` em `PERMISSOES_FINAS` — mesmo caminho, mesmo
 * método, e o que muda é o ATO, não o recurso.
 *
 * Então a conferência mora aqui, no handler, com `req.poder` que a borda já
 * resolveu dentro da transação recortada. `tests/permissoes-especiais.test.ts`
 * gera um caso HTTP a partir de `PERMISSOES_FINAS` e cobra 403 para cada uma:
 * declarar não basta, tem de haver cenário medindo a recusa.
 *
 * **Por que imprimir é ato e não leitura.** O legado responde: `SisPermissao`
 * tem cinco ações e `Consultar` e `Imprimir` são DUAS delas, separadas, em 875
 * linhas de permissão real. Ver na tela é olhar; imprimir é produzir o papel que
 * sai da empresa e vai assinado para a mão do cliente.
 *
 * ## O rastro
 *
 * `GET` não passa pelo `onSend` de mutação da borda, então o rastro é emitido
 * aqui, com `auditar(...)` explícito — o mesmo mecanismo que
 * `POST /quotes/{id}/cancel` usa quando o padrão mentiria. Decisão do user
 * (ADR §6.2): "quem imprimiu a via do cliente, e quando" é pergunta de negócio
 * num ERP onde `Imprimir` é ação de primeira classe.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { type Permissao, type Poder, poderPermite } from '../../core/auth/permissoes.ts'
import { naoEncontrado, proibido, semEmpresaAtiva } from '../../core/http/problema.ts'
import { cabecalho, rodape, type Timbre } from '../../core/impressao/documento.ts'
import { gerarPdf } from '../../core/impressao/motor.ts'
import {
  baseDoOrcamento,
  type DadosDoImpresso,
  montarOrcamento,
} from '../../core/impressao/orcamento.ts'
import { baseDoPedido, type DadosDoPedido, montarPedido } from '../../core/impressao/pedido.ts'
import { ambientesDe, itensDe, porId } from '../orcamento/consulta.ts'
import { planoDe } from '../pagamento/documento.ts'
import {
  ambientesDe as ambientesDoPedido,
  itensDe as itensDoPedido,
  porId as pedidoPorId,
} from '../vendas/consulta.ts'
import {
  clienteDoDocumento,
  configuracaoDoImpresso,
  gravarTimbre,
  timbreDaEmpresa,
} from './consulta.ts'

/**
 * A margem do topo é MAIOR que a das laterais, e não é estética.
 *
 * O cabeçalho do Chromium é desenhado DENTRO da margem superior: se ela for
 * menor que a banda, o cabeçalho some ou invade o corpo. 26mm é o que cabe as
 * quatro linhas do timbre do `§E` com folga — e é o número que muda se alguém
 * acrescentar uma quinta.
 */
const MARGEM = { topo: '26mm', base: '14mm', esquerda: '8mm', direita: '8mm' }

/** `24/08/2026 22:41` — a data/hora do PAPEL, que o rodapé do `§E` imprime. */
function agoraEmTexto(): string {
  const d = new Date()
  const dois = (n: number): string => String(n).padStart(2, '0')
  return (
    `${dois(d.getDate())}/${dois(d.getMonth() + 1)}/${d.getFullYear()} ` +
    `${dois(d.getHours())}:${dois(d.getMinutes())}`
  )
}

/**
 * O TIMBRE da empresa ativa, ou 404 — e a guarda que estava MORTA.
 *
 * A #202 conferia `timbre === null`, e essa condição **nunca é verdadeira**:
 * `timbreDaEmpresa` faz `SELECT ... FROM tenants WHERE id = $1` com o id da
 * SESSÃO, e a linha da empresa ativa sempre existe. As treze colunas é que vêm
 * nulas — a `0068` as criou anuláveis, e até a `web#373` não havia rota nenhuma
 * que as escrevesse. O resultado medido: empresa sem timbre imprimia, com o
 * cabeçalho caído no nome FANTASIA (`legal_name ?? name`) e sem endereço, CNPJ,
 * Inscrição Estadual nem contato — exatamente o documento que o comentário
 * daquela função dizia estar impedindo.
 *
 * A condição correta é sobre o CONTEÚDO, e o campo é `legal_name`: o `§E` põe a
 * razão social no alto de TODA página, e é o único elemento do cabeçalho cuja
 * ausência não tem substituto plausível. CNPJ e IE em branco saem tortos; razão
 * social em branco sai como se o papel não fosse de ninguém.
 *
 * **Isto só pôde ser endurecido agora**: o 404 antes seria beco sem saída, porque
 * não havia como cadastrar o timbre. Com `UpdateCompanyLetterhead` publicada, a
 * recusa aponta para a tela que a resolve — que é a diferença entre uma guarda e
 * uma parede.
 */
async function timbreObrigatorio(cliente: PoolClient, empresa: string): Promise<Timbre> {
  const timbre = await timbreDaEmpresa(cliente, empresa)
  if (timbre === null || (timbre.legal_name ?? '').trim() === '') {
    throw naoEncontrado('A empresa ativa não tem timbre cadastrado.')
  }
  return timbre
}

/**
 * A permissão de AÇÃO, conferida antes de qualquer consulta de negócio.
 *
 * Quem não pode imprimir não deve nem fazer o servidor montar o documento — e
 * `req.poder` já foi resolvido pela borda dentro da transação recortada, que é o
 * único lugar onde o papel é confiável.
 */
function exigirImpressao(
  poder: Poder | null | undefined,
  permissao: Permissao,
  oQue: string,
): void {
  const p = poder ?? null
  if (p === null || !poderPermite(p, permissao)) {
    throw proibido(
      `O papel do vínculo não alcança a impressão de ${oQue}.`,
      'urn:cabinet:erro:papel-insuficiente',
    )
  }
}

/** `PartnerAddress` do contrato, reusado pelo timbre. */
type EnderecoDoCorpo = {
  zipCode: string | null
  street: string | null
  number: string | null
  complement: string | null
  district: string | null
  city: string | null
  state: string | null
}

/**
 * O timbre como `CompanyLetterheadDto`.
 *
 * **O endereço sai como objeto ou como `null`, e não como sete nulos.** O
 * contrato reusa `PartnerAddress`, cuja description já diz que endereço PARCIAL
 * é o caso normal — então "vazio" aqui é *nenhuma* das sete partes preenchida, e
 * não "faltou o CEP". Sete nulos dentro de um objeto fariam a tela desenhar um
 * bloco de endereço que não existe.
 *
 * `logoUrl` não sai: o contrato não a publica, e o render se recusa a lê-la
 * (SSRF, ADR §4-B). O serializador do Fastify apagaria o campo em silêncio de
 * qualquer forma — omiti-lo aqui é dizer a mesma coisa onde ela se lê.
 */
function dtoDoTimbre(t: Timbre): Record<string, unknown> {
  const partes = {
    zipCode: t.address_zip_code,
    street: t.address_street,
    number: t.address_number,
    complement: t.address_complement,
    district: t.address_district,
    city: t.address_city,
    state: t.address_state,
  }
  const temEndereco = Object.values(partes).some((p) => p !== null && p !== '')
  return {
    name: t.name,
    cnpj: t.cnpj,
    legalName: t.legal_name,
    stateRegistration: t.state_registration,
    address: temEndereco ? partes : null,
    phone: t.phone,
    email: t.email,
  }
}

export function rotasDeImpressao(): Record<string, RouteHandlerMethod> {
  return {
    PrintQuote: async (req, reply) => {
      const { id } = req.params as { id: string }

      // Sem empresa ativa é 409, e aqui o contrato declara — ao contrário de
      // `GetQuote`, que responde 404. A diferença é deliberada e está escrita na
      // descrição da operação: documento impresso é papel timbrado de UMA
      // empresa, e sem ela não há cabeçalho. Um PDF sem timbre é pior que erro.
      if (req.db === undefined || req.empresaAtiva === null) throw semEmpresaAtiva()
      const cliente = req.db as PoolClient

      exigirImpressao(req.poder, 'orcamento:imprimir', 'orçamento')

      const documento = await porId(cliente, id)
      if (documento === undefined) throw naoEncontrado('Orçamento não encontrado.')

      const [ambientes, itens, timbre, parceiro, config] = await Promise.all([
        ambientesDe(cliente, id),
        itensDe(cliente, id),
        timbreObrigatorio(cliente, req.empresaAtiva),
        clienteDoDocumento(cliente, documento.customer_id),
        configuracaoDoImpresso(cliente),
      ])

      const dados: DadosDoImpresso = {
        titulo: config.titulo,
        clausulas: config.clausulas,
        timbre,
        cliente: parceiro,
        documento: {
          number: documento.number,
          series: documento.series,
          issuedAt: documento.issued_at ?? '',
          expiresAt: documento.expires_at,
          salespersonName: documento.salesperson_name,
          professionalName: documento.professional_name,
          totalCents: documento.total_cents,
          environments: ambientes.map((a) => ({
            code: a.code,
            name: a.name,
            order: a.sort_order,
          })),
          items: itens.map((i) => ({
            lineNumber: i.line_number,
            environmentCode: i.environment_code,
            description: i.description,
            finish: i.finish,
            unit: i.unit,
            quantity: i.quantity,
            unitPriceCents: i.unit_price_cents,
            totalCents: i.total_cents,
            supplierCode: i.supplier_code,
            variantId: i.variant_id,
          })),
        },
        emitidoEm: agoraEmTexto(),
      }

      const paraOTimbre = baseDoOrcamento(dados)
      const pdf = await gerarPdf({
        html: montarOrcamento(dados),
        cabecalho: cabecalho(paraOTimbre),
        rodape: rodape(paraOTimbre),
        margem: MARGEM,
      })

      // O rastro, explícito: `GET` não passa pelo `onSend` de mutação. O verbo é
      // `print` e não `read` — o `audit_log` precisa distinguir quem OLHOU de
      // quem levou o papel embora.
      auditar(req, { tabela: 'quotes', linhaId: id, acao: 'print' })

      return reply
        .type('application/pdf')
        .header('content-disposition', `inline; filename="orcamento-${documento.number}.pdf"`)
        .send(pdf)
    },

    /**
     * O PEDIDO impresso — o mesmo papel, com o cabeçalho e o fechamento trocados.
     *
     * A simetria com `PrintQuote` é deliberada e não é preguiça: no legado
     * orçamento e pedido são o MESMO formulário (`RltOrcPed*`, 20 variantes), e
     * `OrderDetailDto` cobre todo o corpo que o orçamento imprime. O que este
     * handler faz de diferente cabe em três linhas — outra permissão, outro
     * conjunto de consultas, e o plano de pagamento — e é por isso que
     * `documento.ts` existe.
     *
     * **As cláusulas saem de `print_clauses` com `document = 'QUOTE'`**, via o
     * mesmo `configuracaoDoImpresso`. A `0083` só tem esse valor, e inventar um
     * `'ORDER'` aqui criaria uma segunda lista vazia que toda empresa teria de
     * preencher de novo para imprimir o mesmo texto — a `UpdatePrintSettings`
     * grava um conjunto só. Quando o produto quiser cláusulas distintas por
     * documento, isso é coluna e rota, não um literal solto num handler.
     */
    PrintOrder: async (req, reply) => {
      const { id } = req.params as { id: string }

      if (req.db === undefined || req.empresaAtiva === null) throw semEmpresaAtiva()
      const cliente = req.db as PoolClient

      exigirImpressao(req.poder, 'pedidos:imprimir', 'pedido')

      const documento = await pedidoPorId(cliente, id)
      if (documento === undefined) throw naoEncontrado('Pedido não encontrado.')

      const [ambientes, itens, timbre, parceiro, config, parcelas] = await Promise.all([
        ambientesDoPedido(cliente, id),
        itensDoPedido(cliente, id),
        timbreObrigatorio(cliente, req.empresaAtiva),
        clienteDoDocumento(cliente, documento.customer_id),
        configuracaoDoImpresso(cliente),
        planoDe(cliente, 'order', id),
      ])

      const dados: DadosDoPedido = {
        titulo: config.titulo,
        clausulas: config.clausulas,
        timbre,
        cliente: parceiro,
        condicao: documento.payment_term_name,
        parcelas: parcelas.map((p) => ({
          number: p.number,
          dueDate: p.due_date,
          amountCents: p.amount_cents,
        })),
        documento: {
          number: documento.number,
          series: documento.series,
          issuedAt: documento.issued_at ?? '',
          salespersonName: documento.salesperson_name,
          professionalName: documento.professional_name,
          totalCents: documento.total_cents,
          environments: ambientes.map((a) => ({
            code: a.code,
            name: a.name,
            order: a.sort_order,
          })),
          items: itens.map((i) => ({
            lineNumber: i.line_number,
            environmentCode: i.environment_code,
            description: i.description,
            finish: i.finish,
            unit: i.unit,
            quantity: i.quantity,
            unitPriceCents: i.unit_price_cents,
            totalCents: i.total_cents,
            supplierCode: i.supplier_code,
            variantId: i.variant_id,
          })),
        },
        emitidoEm: agoraEmTexto(),
      }

      const paraOTimbre = baseDoPedido(dados)
      const pdf = await gerarPdf({
        html: montarPedido(dados),
        cabecalho: cabecalho(paraOTimbre),
        rodape: rodape(paraOTimbre),
        margem: MARGEM,
      })

      auditar(req, { tabela: 'orders', linhaId: id, acao: 'print' })

      return reply
        .type('application/pdf')
        .header('content-disposition', `inline; filename="pedido-${documento.number}.pdf"`)
        .send(pdf)
    },

    GetPrintSettings: async (req, reply) => {
      if (req.db === undefined) throw semEmpresaAtiva()
      const config = await configuracaoDoImpresso(req.db as PoolClient)
      return reply.send({
        quoteTitle: config.titulo,
        clauses: config.clausulas.map((c) => ({ order: c.line_number, text: c.text })),
      })
    },

    UpdatePrintSettings: async (req, reply) => {
      const cliente = req.db as PoolClient
      const corpo = req.body as { quoteTitle: string; clauses: { order: number; text: string }[] }

      await cliente.query(
        `INSERT INTO print_settings (tenant_id, quote_title)
         VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET quote_title = EXCLUDED.quote_title,
                                               updated_at = now()`,
        [req.empresaAtiva, corpo.quoteTitle],
      )

      // `PUT` de singleton SUBSTITUI: cláusula ausente do corpo deixa de
      // existir, e é o que a descrição da operação promete. Apagar e regravar
      // dentro da MESMA transação da borda — não há janela em que o documento
      // sairia sem cláusula nenhuma.
      await cliente.query("DELETE FROM print_clauses WHERE document = 'QUOTE'")
      for (const clausula of corpo.clauses) {
        await cliente.query(
          `INSERT INTO print_clauses (tenant_id, document, line_number, text)
           VALUES ($1, 'QUOTE', $2, $3)`,
          [req.empresaAtiva, clausula.order, clausula.text],
        )
      }

      const config = await configuracaoDoImpresso(cliente)
      return reply.send({
        quoteTitle: config.titulo,
        clauses: config.clausulas.map((c) => ({ order: c.line_number, text: c.text })),
      })
    },

    /**
     * O TIMBRE da empresa ativa — a leitura.
     *
     * **200 com campos nulos, nunca 404.** Empresa sem timbre é o estado inicial
     * de toda empresa nova, e esta é a rota da tela que existe para resolvê-lo:
     * devolver erro faria a tela tratar como falha o caso que ela foi feita para
     * atender. Quem responde 404 é a IMPRESSÃO (`timbreObrigatorio`), e é lá que
     * a ausência é fatal.
     */
    GetCompanyLetterhead: async (req, reply) => {
      if (req.db === undefined || req.empresaAtiva === null) throw semEmpresaAtiva()
      const timbre = await timbreDaEmpresa(req.db as PoolClient, req.empresaAtiva)
      if (timbre === null) throw semEmpresaAtiva()
      return reply.send(dtoDoTimbre(timbre))
    },

    /**
     * O TIMBRE da empresa ativa — a escrita, e a razão de o 404 da impressão
     * poder existir.
     *
     * Até esta operação, as treze colunas da `0068` só podiam ser preenchidas por
     * SQL: `VinculoDeEmpresa` publica quatro campos e as únicas rotas de empresa
     * do contrato são `GET /auth/tenants` e `PUT /auth/active-tenant`.
     *
     * **`name` não entra**, e não por esquecimento: no legado `EMPRESA` é o nome
     * FANTASIA e `razao` é o registrado, e o cabeçalho do `§E` carimba o
     * registrado. `name` é o rótulo do seletor de empresa — gravá-lo aqui
     * renomearia a empresa na navegação de quem só corrigia um CEP.
     *
     * O papel exigido é `impressao:configurar`, pela matriz, com
     * `/api/company-letterhead` declarado em `classificacao.ts`. É a MESMA ação
     * de `/api/print-settings` porque o poder é o mesmo: decidir como a empresa
     * aparece no papel que sai porta afora.
     */
    UpdateCompanyLetterhead: async (req, reply) => {
      if (req.db === undefined || req.empresaAtiva === null) throw semEmpresaAtiva()
      const cliente = req.db as PoolClient
      const corpo = req.body as {
        cnpj: string | null
        legalName: string | null
        stateRegistration: string | null
        address: EnderecoDoCorpo | null
        phone: string | null
        email: string | null
      }
      const e = corpo.address

      await gravarTimbre(cliente, req.empresaAtiva, {
        cnpj: corpo.cnpj,
        legal_name: corpo.legalName,
        state_registration: corpo.stateRegistration,
        // `address: null` apaga as SETE partes, e é o que o contrato promete —
        // o objeto viaja inteiro, como em `PartnerWriteRequest`.
        address_zip_code: e?.zipCode ?? null,
        address_street: e?.street ?? null,
        address_number: e?.number ?? null,
        address_complement: e?.complement ?? null,
        address_district: e?.district ?? null,
        address_city: e?.city ?? null,
        address_state: e?.state ?? null,
        phone: corpo.phone,
        email: corpo.email,
      })

      // Relê em vez de devolver o corpo: `name` é do banco, e a releitura é o que
      // prova que a linha gravada é a da empresa ativa.
      const timbre = await timbreDaEmpresa(cliente, req.empresaAtiva)
      if (timbre === null) throw semEmpresaAtiva()
      return reply.send(dtoDoTimbre(timbre))
    },
  }
}
