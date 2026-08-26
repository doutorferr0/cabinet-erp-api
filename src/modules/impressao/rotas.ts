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
import { poderPermite } from '../../core/auth/permissoes.ts'
import {
  naoEncontrado,
  pedidoInvalido,
  proibido,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import {
  MARGEM_MOODBOARD,
  montarMoodboard,
  rodapeMoodboard,
} from '../../core/impressao/moodboard.ts'
import { gerarPdf } from '../../core/impressao/motor.ts'
import {
  cabecalho,
  type DadosDoImpresso,
  montarOrcamento,
  rodape,
} from '../../core/impressao/orcamento.ts'
import { ambientesDe, itensDe, porId } from '../orcamento/consulta.ts'
import { clienteDoDocumento, configuracaoDoImpresso, timbreDaEmpresa } from './consulta.ts'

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
 * Os TEMPLATES do orçamento impresso — o eixo que a `web#377` abriu.
 *
 * `padrao` é o layout do legado (`§E`), e continua sendo o que sai quando
 * ninguém pede nada: quem já imprime não muda de papel por causa desta fase.
 * `moodboard` é a prancha de projeto da espec aprovada em 2026-08-26.
 *
 * **É eixo, não documento novo.** A ADR-014 §2 mostra o legado clonando 20
 * formulários por combinação de eixo; a lista existe para que a próxima variante
 * seja uma entrada aqui, e não um `if` espalhado.
 */
const TEMPLATES = ['padrao', 'moodboard'] as const

type NomeDeTemplate = (typeof TEMPLATES)[number]

/**
 * Qual template o pedido quer, e o 400 quando o nome não existe.
 *
 * **A conferência vem ANTES de empresa ativa e de permissão, e a ordem é
 * deliberada.** O parâmetro `template` está entrando no contrato pela PR do
 * `cabinet-erp-web` (item 1 da `web#377`); no dia em que ele chegar, o ajv do
 * `fastify-openapi-glue` reprova o valor inválido no estágio de validação, que
 * roda antes de qualquer hook de negócio — e o 400 já viria primeiro. Conferir
 * aqui na mesma ordem faz o comportamento não mudar quando o contrato pousar:
 * muda quem responde, não o que o cliente vê.
 *
 * Enquanto o parâmetro não está no contrato, o glue não o valida e nem o
 * remove — query desconhecida chega ao handler intacta. Por isso a lista é
 * conferida aqui e não confiada ao schema.
 */
function templatePedido(query: unknown): NomeDeTemplate {
  const bruto = (query as { template?: unknown }).template
  if (bruto === undefined || bruto === '') return 'padrao'
  if (typeof bruto === 'string' && (TEMPLATES as readonly string[]).includes(bruto)) {
    return bruto as NomeDeTemplate
  }
  throw pedidoInvalido(`\`template\` aceita ${TEMPLATES.map((t) => `\`${t}\``).join(' ou ')}.`)
}

export function rotasDeImpressao(): Record<string, RouteHandlerMethod> {
  return {
    PrintQuote: async (req, reply) => {
      const { id } = req.params as { id: string }
      const template = templatePedido(req.query)

      // Sem empresa ativa é 409, e aqui o contrato declara — ao contrário de
      // `GetQuote`, que responde 404. A diferença é deliberada e está escrita na
      // descrição da operação: documento impresso é papel timbrado de UMA
      // empresa, e sem ela não há cabeçalho. Um PDF sem timbre é pior que erro.
      if (req.db === undefined || req.empresaAtiva === null) throw semEmpresaAtiva()
      const cliente = req.db as PoolClient

      // A permissão FINA, conferida antes de qualquer consulta de negócio: quem
      // não pode imprimir não deve nem fazer o servidor montar o documento.
      const poder = req.poder ?? null
      if (poder === null || !poderPermite(poder, 'orcamento:imprimir')) {
        throw proibido(
          'O papel do vínculo não alcança a impressão de orçamento.',
          'urn:cabinet:erro:papel-insuficiente',
        )
      }

      const documento = await porId(cliente, id)
      if (documento === undefined) throw naoEncontrado('Orçamento não encontrado.')

      const [ambientes, itens, timbre, parceiro, config] = await Promise.all([
        ambientesDe(cliente, id),
        itensDe(cliente, id),
        timbreDaEmpresa(cliente, req.empresaAtiva),
        clienteDoDocumento(cliente, documento.customer_id),
        configuracaoDoImpresso(cliente),
      ])

      // Empresa sem timbre não imprime: o `§E` põe razão social, CNPJ e IE no
      // cabeçalho de TODA página, e um documento com o cabeçalho em branco é o
      // tipo de coisa que só se descobre depois de entregue ao cliente. A `0068`
      // criou as colunas; preenchê-las é da tela de empresa.
      if (timbre === null) {
        throw naoEncontrado('A empresa ativa não tem timbre cadastrado.')
      }

      const dados: DadosDoImpresso = {
        titulo: config.titulo,
        clausulas: config.clausulas,
        timbre,
        cliente: parceiro,
        documento: {
          number: documento.number,
          series: documento.series,
          projectName: documento.project_name,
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

      // O moodboard NÃO tem banda de cabeçalho: o timbre está na capa, e repetir
      // razão social no topo de uma prancha de projeto é o que o desenho evita.
      // Por isso os dois templates não compartilham `PedidoDeRender` — o que
      // muda entre eles é margem, banda e corpo, os três de uma vez.
      const pdf =
        template === 'moodboard'
          ? await gerarPdf({
              html: montarMoodboard(dados),
              rodape: rodapeMoodboard(dados),
              margem: MARGEM_MOODBOARD,
            })
          : await gerarPdf({
              html: montarOrcamento(dados),
              cabecalho: cabecalho(dados),
              rodape: rodape(dados),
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
  }
}
