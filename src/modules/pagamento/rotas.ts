/**
 * `/api/payment-terms` e `/api/installment-policy` — o cadastro do PAGAMENTO.
 *
 * As duas coleções são POR EMPRESA, e é a diferença que separa este módulo de
 * `catalog-lookups`: lá a tabela é global e o erro de um vaza para todas as
 * empresas; aqui a condição da empresa A não existe para a B, e quem recorta é o
 * RLS. Ver a `0048` para por que a política, que no legado é linha única global,
 * virou tabela por empresa aqui.
 *
 * ## Sem empresa ativa, as duas respondem DIFERENTE, e é o contrato
 *
 * `ListPaymentTerms` é LEITURA DE LISTA: devolve `{rows:[],total:0}`, porque a
 * coleção é da empresa e vazio é literalmente a verdade para quem ainda não tem
 * uma. `GetInstallmentPolicy` é DETALHE (singleton): a borda já respondeu 409
 * antes de o handler existir, e o contrato o declara — 409 está na lista de
 * respostas dele, 404 não está.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  conflito,
  type ErroHttp,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
import {
  ajustesDe,
  condicaoPorId,
  gruposDeProdutoValidos,
  type LinhaDaCondicao,
  type LinhaDeAjuste,
  type LinhaDeParcela,
  listar,
  parcelasDe,
  politicaDaEmpresa,
  recorteDaListagem,
} from './consulta.ts'
import {
  type AjustePorGrupo,
  type CorpoDaCondicao,
  conferirCorpoDaCondicao,
  type ParcelaDaCondicao,
  type Politica,
} from './parcelamento.ts'

/** O corpo de `InstallmentPolicyWriteRequest`. */
type CorpoDaPolitica = {
  minTotalToInstallCents?: number | null
  minInstallmentCents?: number | null
  maxInstallments?: number | null
}

export function rotasDePagamento(): Record<string, RouteHandlerMethod> {
  return {
    ListPaymentTerms: async (req, reply) => {
      // O recorte vem ANTES de olhar a conexão: `sortBy` fora da whitelist é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recorteDaListagem(req.query as PedidoDeLista)
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listar(req.db, recorte)
      const ids = linhas.map((l) => l.id)
      // Duas consultas para a página inteira, não duas POR LINHA: a página de
      // 100 condições viraria 201 idas ao banco.
      const parcelas = await parcelasDe(req.db, ids)
      const ajustes = await ajustesDe(req.db, ids)
      return reply.send({
        rows: linhas.map((linha) =>
          paraDto(linha, parcelas.get(linha.id) ?? [], ajustes.get(linha.id) ?? []),
        ),
        total,
      })
    },

    CreatePaymentTerm: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const politica = await politicaDaEmpresa(cliente)
      const { nome, ativo, parcelas, ajustes } = conferirCorpoDaCondicao(
        req.body as CorpoDaCondicao,
        politica.maxInstallments,
      )
      await conferirGrupos(cliente, ajustes)
      await conferirNomeLivre(cliente, nome, ativo, null)

      const { rows } = await comConflitoDeNome(nome, () =>
        cliente.query<{ id: string }>(
          `INSERT INTO payment_terms (tenant_id, name, active) VALUES ($1, $2, $3) RETURNING id`,
          [empresa, nome, ativo],
        ),
      )
      const id = rows[0]?.id as string
      await gravarParcelas(cliente, empresa, id, parcelas)
      // Na CRIAÇÃO não há o que conservar, então `undefined` e `[]` dão no
      // mesmo — a assimetria só tem sentido no `PUT`.
      await gravarAjustes(cliente, empresa, id, ajustes ?? [])
      return reply.code(201).send(await condicaoInteira(cliente, id))
    },

    UpdatePaymentTerm: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const { id } = req.params as { id: string }

      // 404 antes de 400: um corpo inválido para uma condição que não existe
      // nesta empresa tem de sair 404 — a resposta não pode revelar que o corpo
      // teria sido aceito se o id fosse de outra empresa.
      if ((await condicaoPorId(cliente, id)) === undefined) {
        throw naoEncontrado('Condição de pagamento não encontrada.')
      }
      const politica = await politicaDaEmpresa(cliente)
      const { nome, ativo, parcelas, ajustes } = conferirCorpoDaCondicao(
        req.body as CorpoDaCondicao,
        politica.maxInstallments,
      )
      await conferirGrupos(cliente, ajustes)
      await conferirNomeLivre(cliente, nome, ativo, id)

      await comConflitoDeNome(nome, () =>
        cliente.query(
          'UPDATE payment_terms SET name = $2, active = $3, updated_at = now() WHERE id = $1',
          [id, nome, ativo],
        ),
      )
      // `PUT` substitui a condição INTEIRA, parcelas junto. Apagar e regravar, e
      // não casar linha a linha: casamento parcial ressuscitaria a parcela que o
      // operador apagou na tela.
      await cliente.query('DELETE FROM payment_term_installments WHERE payment_term_id = $1', [id])
      await gravarParcelas(cliente, empresa, id, parcelas)

      // **`undefined` CONSERVA, `[]` apaga** — a única assimetria deste corpo, e
      // ela está no contrato. O campo nasce DEPOIS das telas que já gravam
      // condição: sem ela, a primeira tela antiga a salvar um nome apagaria em
      // silêncio os ajustes configurados na tela nova, com 200. O `if` é o que
      // separa "não mandei" de "mande vazio", e apagar fora dele seria tratar as
      // duas como a mesma coisa.
      if (ajustes !== undefined) {
        await cliente.query(
          'DELETE FROM payment_term_group_adjustments WHERE payment_term_id = $1',
          [id],
        )
        await gravarAjustes(cliente, empresa, id, ajustes)
      }
      return reply.send(await condicaoInteira(cliente, id))
    },

    GetInstallmentPolicy: async (req, reply) => {
      // A borda já recusou com 409 quem não tem empresa ativa — este `undefined`
      // é do TypeScript, não um caminho de usuário.
      const cliente = exigirCliente(req.db)
      return reply.send(paraDtoDaPolitica(await politicaDaEmpresa(cliente)))
    },

    UpdateInstallmentPolicy: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const empresa = req.empresaAtiva as string
      const politica = conferirPolitica(req.body as CorpoDaPolitica)

      // `PUT` de SINGLETON: a PK é só `tenant_id`, então "criar ou substituir" é
      // um `ON CONFLICT` e não um `SELECT` seguido de ramo — que teria corrida
      // entre duas telas salvando ao mesmo tempo.
      await cliente.query(
        `INSERT INTO installment_policy
           (tenant_id, min_total_to_install_cents, min_installment_cents, max_installments)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE
            SET min_total_to_install_cents = EXCLUDED.min_total_to_install_cents,
                min_installment_cents      = EXCLUDED.min_installment_cents,
                max_installments           = EXCLUDED.max_installments,
                updated_at                 = now()`,
        [
          empresa,
          politica.minTotalToInstallCents.toString(),
          politica.minInstallmentCents.toString(),
          politica.maxInstallments,
        ],
      )
      return reply.send(paraDtoDaPolitica(politica))
    },
  }
}

// --- escrita ------------------------------------------------------------------

async function gravarParcelas(
  cliente: PoolClient,
  empresa: string,
  condicaoId: string,
  parcelas: readonly ParcelaDaCondicao[],
): Promise<void> {
  for (const parcela of parcelas) {
    await cliente.query(
      `INSERT INTO payment_term_installments
         (tenant_id, payment_term_id, number, days_after_issue, percent, amount_cents)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        empresa,
        condicaoId,
        parcela.number,
        parcela.daysAfterIssue,
        parcela.percent?.toString() ?? null,
        parcela.amountCents?.toString() ?? null,
      ],
    )
  }
}

async function gravarAjustes(
  cliente: PoolClient,
  empresa: string,
  condicaoId: string,
  ajustes: readonly AjustePorGrupo[],
): Promise<void> {
  for (const ajuste of ajustes) {
    await cliente.query(
      `INSERT INTO payment_term_group_adjustments
         (tenant_id, payment_term_id, product_group_id, discount_percent, surcharge_percent)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        empresa,
        condicaoId,
        ajuste.productGroupId,
        ajuste.discountPercent.toString(),
        ajuste.surchargePercent.toString(),
      ],
    )
  }
}

/**
 * O grupo tem de ser um `GRUPO_PRODUTO` ATIVO — a quinta recusa do contrato, e a
 * única que precisa do banco.
 *
 * **Ela mora aqui e não em `parcelamento.ts` de propósito:** aquele arquivo é a
 * regra sem banco, e é isso que o deixa exercitável com aritmética e nada mais.
 *
 * **400 e não 404**, porque o que está errado é um campo do CORPO e não o recurso
 * pedido — e não 500, que é o que a FK da `0080` produziria sozinha: `23503`
 * chegaria à tela como erro de servidor e mandaria quem integra procurar defeito
 * onde não há. A FK continua sendo a verdade; isto é a mensagem, como
 * `conferirNomeLivre` é para `uq_payment_terms_nome`.
 */
async function conferirGrupos(
  cliente: PoolClient,
  ajustes: readonly AjustePorGrupo[] | undefined,
): Promise<void> {
  if (ajustes === undefined || ajustes.length === 0) return
  const validos = await gruposDeProdutoValidos(
    cliente,
    ajustes.map((a) => a.productGroupId),
  )
  const erros = ajustes
    .map((ajuste, i) => ({ ajuste, i }))
    .filter(({ ajuste }) => !validos.has(ajuste.productGroupId))
    .map(({ i }) => ({
      path: `groupAdjustments[${i}].productGroupId`,
      message: 'Este grupo de produto não existe ou está desativado.',
    }))
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * Os três limites, todos obrigatórios — `PUT` de singleton substitui a política
 * inteira, e política pela metade não tem leitura.
 *
 * `maxInstallments` mínimo é 1, e não 0: uma empresa que não parcela nada ainda
 * tem a condição de parcela única (o pagamento à vista), então zero recusaria
 * todo documento em vez de recusar o parcelamento.
 */
function conferirPolitica(corpo: CorpoDaPolitica): Politica {
  const erros: { path: string; message: string }[] = []
  const inteiro = (valor: number | null | undefined, path: string, minimo: number): number => {
    if (valor === null || valor === undefined || !Number.isInteger(valor) || valor < minimo) {
      erros.push({ path, message: `Informe um número inteiro a partir de ${minimo}.` })
      return minimo
    }
    return valor
  }
  const minTotal = inteiro(corpo.minTotalToInstallCents, 'minTotalToInstallCents', 0)
  const minParcela = inteiro(corpo.minInstallmentCents, 'minInstallmentCents', 0)
  const teto = inteiro(corpo.maxInstallments, 'maxInstallments', 1)
  if (erros.length > 0) throw camposInvalidos(erros)

  return {
    minTotalToInstallCents: BigInt(minTotal),
    minInstallmentCents: BigInt(minParcela),
    maxInstallments: teto,
  }
}

/**
 * Nome único entre as ATIVAS da empresa. Espelha `uq_payment_terms_nome` da
 * `0048`, cláusula por cláusula — mesma normalização (`sem_acento`) e mesmo
 * recorte por `active`.
 *
 * O índice é a VERDADE; isto é a MENSAGEM. Duas gravações simultâneas do mesmo
 * nome passam as duas por aqui antes de qualquer uma commitar — quem perde a
 * corrida esbarra no índice, e `comConflitoDeNome` transforma o `23505` no mesmo
 * 409 que sairia daqui.
 */
async function conferirNomeLivre(
  cliente: PoolClient,
  nome: string,
  ativo: boolean,
  ignorandoId: string | null,
): Promise<void> {
  // Condição que vai nascer/ficar inativa não disputa nome com ninguém — é o que
  // o `WHERE active` do índice diz, e conferir mais aqui seria uma segunda regra.
  if (!ativo) return
  const { rows } = await cliente.query(
    `SELECT 1 FROM payment_terms
      WHERE sem_acento(name) = sem_acento($1) AND active
        AND ($2::uuid IS NULL OR id <> $2)`,
    [nome, ignorandoId],
  )
  if (rows[0] !== undefined) throw conflitoDeNome(nome)
}

function conflitoDeNome(nome: string): ErroHttp {
  // Sem membro de extensão: o contrato só declara `fields` e `existingPartnerId`,
  // e o serializador do Fastify apaga em silêncio qualquer outro.
  return conflito(`Já existe a condição "${nome}" nesta empresa.`)
}

async function comConflitoDeNome<T>(nome: string, executar: () => Promise<T>): Promise<T> {
  try {
    return await executar()
  } catch (erro) {
    const pg = erro as { code?: string; constraint?: string }
    if (pg?.code === '23505' && pg.constraint === 'uq_payment_terms_nome')
      throw conflitoDeNome(nome)
    throw erro
  }
}

// --- leitura ------------------------------------------------------------------

async function condicaoInteira(cliente: PoolClient, id: string): Promise<Record<string, unknown>> {
  const linha = await condicaoPorId(cliente, id)
  if (linha === undefined) throw naoEncontrado('Condição de pagamento não encontrada.')
  return paraDto(
    linha,
    (await parcelasDe(cliente, [id])).get(id) ?? [],
    (await ajustesDe(cliente, [id])).get(id) ?? [],
  )
}

function paraDto(
  linha: LinhaDaCondicao,
  parcelas: LinhaDeParcela[],
  ajustes: LinhaDeAjuste[],
): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    active: linha.active,
    // DERIVADO, e por isso conferido contra o que veio do banco e não contra o
    // que o cliente mandou: `installmentCount` não existe na escrita.
    installmentCount: Number(linha.quantas),
    installments: parcelas.map((p) => ({
      number: p.number,
      daysAfterIssue: p.days_after_issue,
      // `percent` e `amountCents` são `["null", integer]` no contrato: um dos
      // dois é sempre nulo, e o `CHECK` da `0048` garante que nunca os dois.
      percent: p.percent === null ? null : Number(p.percent),
      amountCents: p.amount_cents === null ? null : Number(p.amount_cents),
    })),
    // Sempre ARRAY, nunca ausente: "esta condição não ajusta grupo nenhum" é o
    // caso comum, e é `[]`. Omitir obrigaria cada tela a tratar `undefined` como
    // estado próprio — o mesmo terceiro caso que um 404 na política criaria.
    groupAdjustments: ajustes.map((a) => ({
      productGroupId: a.product_group_id,
      productGroupName: a.product_group_name,
      discountPercent: Number(a.discount_percent),
      surchargePercent: Number(a.surcharge_percent),
    })),
  }
}

export function paraDtoDaPolitica(politica: Politica): Record<string, unknown> {
  return {
    minTotalToInstallCents: Number(politica.minTotalToInstallCents),
    minInstallmentCents: Number(politica.minInstallmentCents),
    maxInstallments: politica.maxInstallments,
  }
}

/**
 * Estreitamento de tipo, não política: a borda já recusou com 409 toda escrita e
 * todo detalhe sem empresa ativa, antes de o handler existir.
 */
function exigirCliente(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}
