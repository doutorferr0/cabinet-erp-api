/**
 * `/api/cost-profiles` — o perfil de CUSTO do fornecedor, e a simulação por item.
 *
 * Trilho G9 (Preço), issue #114, metade CUSTO. A metade VENDA — o índice
 * (`Indice_preco.Ipr_Indice`) — é o outro trilho, e a fronteira entre os dois é
 * o campo `netSaleCents` da simulação: aqui ele é ENTRADA, sempre.
 *
 * ## O que este módulo responde, e o que ele deliberadamente não sabe
 *
 * Responde "quanto esta peça me custa de verdade, e quanto sobra". Não sabe
 * calcular por quanto ela sai — isso nasce do índice, e recalculá-lo aqui daria
 * duas autoridades sobre o mesmo número. Quando o índice chegar, ele chama
 * `calcularCusto` com a venda que apurou e nada deste arquivo muda.
 *
 * A aritmética inteira mora em `custo.ts`, sem `import` de infraestrutura: é o
 * que permite exercitá-la contra os 376 índices reais do legado sem subir
 * container. Este arquivo é a camada HTTP dela — validação, recorte e DTO.
 *
 * ## A simulação é `POST` e MESMO ASSIM não grava nada
 *
 * `SimulateCostProfile` não escreve linha nenhuma, e ainda assim declara rastro.
 * Sem a declaração o padrão derivaria `create` do método e o `audit_log` diria
 * que alguém CRIOU um perfil — rastro falso em tabela append-only, que não se
 * corrige depois. Com ela, o verbo é `simulate` e o registro fica verdadeiro.
 *
 * Registrar quem simulou não é ruído: margem é a informação mais sensível do
 * cadastro, e "quem consultou o custo do fornecedor X" é pergunta que se faz.
 *
 * ## Sem `filters`, e o contrato concorda
 *
 * Perfil de custo é lista curta — 385 linhas na operação real inteira, poucas
 * dezenas por empresa. `q` mais `supplierId` respondem o que a tela pergunta, e
 * `filters` cobraria whitelist dos dois lados por parâmetro sem consumidor.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import { calcularCusto, PERCENTUAL_TOTAL, type PerfilDeCusto } from './custo.ts'

/**
 * A whitelist de ordenação, cobrada por IGUALDADE contra a que o contrato
 * publica — `name`, `supplierName`, `active`, `createdAt`.
 *
 * Nenhum percentual entra, e a recusa é a mesma que deixou `type` fora do
 * serviço por outro motivo: ordenar por `discount1Percent` daria uma lista
 * ordenada pelo PRIMEIRO degrau da cascata, que não é o desconto total nem se
 * aproxima dele — 20%+10% em cascata perde para 25% sozinho, e a coluna diria o
 * contrário. Ordenação que engana é pior que ordenação que não existe.
 */
export const CAMPOS_DO_PERFIL: MapaDeCampos = {
  name: { coluna: 'name', variante: 'text' },
  supplierName: { coluna: 'supplier_name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
  createdAt: { coluna: 'created_at', variante: 'date' },
}

/** `q` procura pelo nome da condição — é o que o operador decorou. */
const BUSCA_EM = ['name'] as const

/** Os treze percentuais, na ordem do DTO. UMA cópia, usada em quatro lugares. */
const PERCENTUAIS = [
  ['discount1Percent', 'discount1_percent'],
  ['discount2Percent', 'discount2_percent'],
  ['discount3Percent', 'discount3_percent'],
  ['discount4Percent', 'discount4_percent'],
  ['ipiPercent', 'ipi_percent'],
  ['packagingPercent', 'packaging_percent'],
  ['financialPercent', 'financial_percent'],
  ['freightPercent', 'freight_percent'],
  ['otherPercent', 'other_percent'],
  ['simplesPercent', 'simples_percent'],
  ['cardPercent', 'card_percent'],
  ['fixedCostPercent', 'fixed_cost_percent'],
  ['costDiscountPercent', 'cost_discount_percent'],
  ['icmsCreditPercent', 'icms_credit_percent'],
  ['pisCreditPercent', 'pis_credit_percent'],
  ['cofinsCreditPercent', 'cofins_credit_percent'],
] as const

/**
 * As colunas da leitura. `supplier_name` sai de um `JOIN` com `partners`, e não
 * de uma cópia carimbada: o perfil é cadastro vivo, não documento emitido —
 * fornecedor que muda de nome deve aparecer com o nome novo em toda condição
 * dele. É a decisão oposta à de `quote_items.supplier_name`, e de propósito.
 */
const SELECAO = `p.id, p.supplier_id, f.legal_name AS supplier_name, p.name, p.active,
  ${PERCENTUAIS.map(([, c]) => `p.${c}`).join(', ')},
  p.freight_in_purchase, p.created_at, p.updated_at`

const DE = 'cost_profiles p JOIN partners f ON f.id = p.supplier_id'

type LinhaDePerfil = {
  id: string
  supplier_id: string
  supplier_name: string
  name: string
  active: boolean
  freight_in_purchase: boolean
  created_at: Date | string
  updated_at: Date | string
} & Record<string, unknown>

type CorpoDoPerfil = {
  supplierId?: string | null
  name?: string | null
  active?: boolean | null
  freightInPurchase?: boolean | null
} & Record<string, unknown>

type CorpoDaSimulacao = {
  tablePriceCents?: number | null
  netSaleCents?: number | null
  internalCommissionPercent?: number | null
  externalCommissionPercent?: number | null
}

export function rotasDePerfisDeCusto(): Record<string, RouteHandlerMethod> {
  return {
    ListCostProfiles: async (req, reply) => {
      // O recorte sai ANTES de olhar a sessão: `sortBy` inválido é 400 mesmo sem
      // empresa ativa, senão o mesmo pedido errado responderia 400 numa sessão e
      // 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DO_PERFIL,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      // `supplierId` é filtro de IDENTIDADE, fora da whitelist de texto — ele
      // não passa por `recortar` porque não é campo ordenável nem buscável, é a
      // pergunta que a tela do fornecedor faz. Parametrizado, como tudo aqui.
      const fornecedor = (req.query as { supplierId?: string }).supplierId
      const valores: unknown[] = [...recorte.valores]
      let onde = recorte.onde
      if (fornecedor !== undefined && fornecedor !== '') {
        valores.push(fornecedor)
        onde = `${onde} AND p.supplier_id = $${valores.length}`
      }
      const limite = `$${valores.length + 1}`
      const deslocamento = `$${valores.length + 2}`

      const { rows } = await req.db.query<LinhaDePerfil & { total: string }>(
        `SELECT count(*) OVER () AS total, ${SELECAO}
           FROM ${DE}
          WHERE ${onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(paraDto),
        total: Number(rows[0]?.total ?? 0),
      })
    },

    GetCostProfile: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      return reply.send(paraDto(await exigirPerfil(cliente, id)))
    },

    CreateCostProfile: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const campos = await conferirCampos(cliente, req.body as CorpoDoPerfil, null)

      const colunas = ['tenant_id', 'supplier_id', 'name', 'active', 'freight_in_purchase']
      const valores: unknown[] = [
        empresa,
        campos.supplier_id,
        campos.name,
        campos.active,
        campos.freight_in_purchase,
      ]
      for (const [, coluna] of PERCENTUAIS) {
        colunas.push(coluna)
        valores.push(campos.percentuais[coluna])
      }
      const marcadores = valores.map((_, i) => `$${i + 1}`).join(', ')

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cost_profiles (${colunas.join(', ')}) VALUES (${marcadores}) RETURNING id`,
        valores,
      )
      return reply.code(201).send(paraDto(await lerPerfil(cliente, rows[0]?.id as string)))
    },

    /**
     * `PUT` substitui o registro INTEIRO: campo ausente volta ao padrão.
     *
     * **É também o único caminho de saída.** Não há `DeleteCostProfile`: o
     * contrato não publica `DELETE` em lugar nenhum (§9, padrão 8), e o `GRANT`
     * da `0090` nem o concede ao papel de runtime — a regra é do banco, não deste
     * handler. Perfil sai de circulação com `active: false`, e continua legível
     * para quem precisar reler como um preço antigo foi formado.
     */
    UpdateCostProfile: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      await exigirPerfil(cliente, id)

      const campos = await conferirCampos(cliente, req.body as CorpoDoPerfil, id)
      const atribuicoes = [
        'supplier_id = $1',
        'name = $2',
        'active = $3',
        'freight_in_purchase = $4',
      ]
      const valores: unknown[] = [
        campos.supplier_id,
        campos.name,
        campos.active,
        campos.freight_in_purchase,
      ]
      for (const [, coluna] of PERCENTUAIS) {
        valores.push(campos.percentuais[coluna])
        atribuicoes.push(`${coluna} = $${valores.length}`)
      }
      valores.push(id)

      await cliente.query(
        `UPDATE cost_profiles SET ${atribuicoes.join(', ')}, updated_at = now()
          WHERE id = $${valores.length}`,
        valores,
      )
      return reply.send(paraDto(await lerPerfil(cliente, id)))
    },

    SimulateCostProfile: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const linha = await exigirPerfil(cliente, id)
      const item = conferirSimulacao(req.body as CorpoDaSimulacao)

      // O verbo VERDADEIRO. Sem esta chamada o padrão derivaria `create` do
      // método `POST`, e o rastro diria que alguém criou um perfil. Ver o
      // cabeçalho.
      auditar(req, { acao: 'simulate', linhaId: id, detalhe: { supplierId: linha.supplier_id } })

      return reply.send(calcularCusto(perfilDaLinha(linha), item))
    },
  }
}

/** As colunas de percentual da linha, na forma que `calcularCusto` recebe. */
function perfilDaLinha(linha: LinhaDePerfil): PerfilDeCusto {
  const perfil: Record<string, number | boolean> = {
    freightInPurchase: linha.freight_in_purchase,
  }
  for (const [campo, coluna] of PERCENTUAIS) perfil[campo] = Number(linha[coluna] ?? 0)
  return perfil as PerfilDeCusto
}

/** O perfil da empresa ativa, ou `undefined` — a política já recorta o `SELECT`. */
async function lerPerfil(cliente: PoolClient, id: string): Promise<LinhaDePerfil> {
  const { rows } = await cliente.query<LinhaDePerfil>(
    `SELECT ${SELECAO} FROM ${DE} WHERE p.id = $1 LIMIT 1`,
    [id],
  )
  return rows[0] as LinhaDePerfil
}

/**
 * Lê e exige. Perfil de outra empresa é **404**, não 403: "não existe" e "existe
 * no grupo, mas esta empresa não o enxerga" são a mesma resposta de propósito —
 * distinguir as duas contaria à empresa A que a empresa B tem um perfil com
 * aquele id, que é vazamento pelo lado da mensagem de erro.
 */
async function exigirPerfil(cliente: PoolClient, id: string): Promise<LinhaDePerfil> {
  const linha = await lerPerfil(cliente, id)
  if (linha === undefined) throw naoEncontrado('Perfil de custo não encontrado.')
  return linha
}

/**
 * O corpo inteiro, com TODOS os problemas juntos em `fields[]`.
 *
 * São dezenove campos: um erro por requisição faria quem digitou descobrir os
 * dezenove em dezenove tentativas.
 */
async function conferirCampos(
  cliente: PoolClient,
  corpo: CorpoDoPerfil,
  exceto: string | null,
): Promise<{
  supplier_id: string
  name: string
  active: boolean
  freight_in_purchase: boolean
  percentuais: Record<string, number>
}> {
  const erros: ErroDeCampo[] = []

  const supplierId = corpo.supplierId?.trim() ?? ''
  if (supplierId === '') {
    erros.push({ path: 'supplierId', message: 'Informe o fornecedor.' })
  }

  const name = corpo.name?.trim() ?? ''
  if (name === '') {
    erros.push({ path: 'name', message: 'Informe o nome da condição de custo.' })
  } else if (name.length > 70) {
    erros.push({ path: 'name', message: 'O nome tem no máximo 70 caracteres.' })
  }

  const percentuais: Record<string, number> = {}
  for (const [campo, coluna] of PERCENTUAIS) {
    const valor = (corpo[campo] as number | null | undefined) ?? 0
    if (!Number.isInteger(valor) || valor < 0 || valor > PERCENTUAL_TOTAL) {
      erros.push({
        path: campo,
        message: 'O percentual vai de 0 a 100% (inteiro, 4 casas implícitas: 10000 = 1%).',
      })
      continue
    }
    percentuais[coluna] = valor
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  // O fornecedor precisa EXISTIR e ser fornecedor. Sem esta conferência, um id
  // qualquer sairia como 500 de violação de FK — e um parceiro que é só cliente
  // sairia como 201, criando condição de compra com quem não vende nada.
  await conferirFornecedor(cliente, supplierId)
  await conferirNomeLivre(cliente, supplierId, name, exceto)

  return {
    supplier_id: supplierId,
    name,
    active: corpo.active ?? true,
    freight_in_purchase: corpo.freightInPurchase ?? false,
    percentuais,
  }
}

/**
 * O item da simulação.
 *
 * `netSaleCents` ausente e `netSaleCents: 0` NÃO são a mesma coisa, e a distinção
 * é o ponto do campo: ausente é "ainda não sei por quanto sai" e devolve lucro
 * `null`; zero é venda zero declarada, e devolve lucro negativo — que é
 * informação, não erro.
 */
function conferirSimulacao(corpo: CorpoDaSimulacao): {
  tablePriceCents: number
  netSaleCents: number | null
  internalCommissionPercent: number
  externalCommissionPercent: number
} {
  const erros: ErroDeCampo[] = []

  const tabela = corpo.tablePriceCents ?? 0
  if (!Number.isInteger(tabela) || tabela <= 0) {
    erros.push({
      path: 'tablePriceCents',
      message: 'O preço de tabela vai em centavos, inteiro e maior que zero.',
    })
  }

  const venda = corpo.netSaleCents ?? null
  if (venda !== null && (!Number.isInteger(venda) || venda < 0)) {
    erros.push({
      path: 'netSaleCents',
      message: 'A venda líquida vai em centavos, inteira e não negativa.',
    })
  }

  const comissoes: Record<string, number> = {}
  for (const campo of ['internalCommissionPercent', 'externalCommissionPercent'] as const) {
    const valor = corpo[campo] ?? 0
    if (!Number.isInteger(valor) || valor < 0 || valor > PERCENTUAL_TOTAL) {
      erros.push({
        path: campo,
        message: 'A comissão vai de 0 a 100% (inteiro, 4 casas implícitas: 10000 = 1%).',
      })
      continue
    }
    comissoes[campo] = valor
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  return {
    tablePriceCents: tabela,
    netSaleCents: venda,
    internalCommissionPercent: comissoes.internalCommissionPercent ?? 0,
    externalCommissionPercent: comissoes.externalCommissionPercent ?? 0,
  }
}

/** Fornecedor existente E marcado como fornecedor. `partners` é do grupo. */
async function conferirFornecedor(cliente: PoolClient, supplierId: string): Promise<void> {
  const { rows } = await cliente.query<{ is_supplier: boolean }>(
    'SELECT is_supplier FROM partners WHERE id = $1 LIMIT 1',
    [supplierId],
  )
  if (rows[0] === undefined) {
    throw camposInvalidos([{ path: 'supplierId', message: 'Fornecedor não encontrado.' }])
  }
  if (rows[0].is_supplier !== true) {
    throw camposInvalidos([
      { path: 'supplierId', message: 'Este parceiro não está marcado como fornecedor.' },
    ])
  }
}

/**
 * Nome único DENTRO do fornecedor, na empresa — o 409 que o contrato promete.
 *
 * A conferência é prévia e o índice continua sendo a garantia: sem ela, nome
 * repetido sairia como 500 de violação e quem digitou não saberia o que fazer.
 */
async function conferirNomeLivre(
  cliente: PoolClient,
  supplierId: string,
  name: string,
  exceto: string | null,
): Promise<void> {
  const valores: unknown[] = [supplierId, name]
  let onde = 'supplier_id = $1 AND name = $2'
  if (exceto !== null) {
    valores.push(exceto)
    onde = `${onde} AND id <> $3`
  }
  const { rows } = await cliente.query(
    `SELECT id FROM cost_profiles WHERE ${onde} LIMIT 1`,
    valores,
  )
  if (rows[0] !== undefined) {
    throw conflito(
      'Este fornecedor já tem uma condição de custo com esse nome.',
      TIPO.codigoJaCadastrado,
    )
  }
}

/** Recurso que EXIGE empresa e não tem uma na sessão — 409, como o contrato. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function paraDto(linha: LinhaDePerfil): Record<string, unknown> {
  const dto: Record<string, unknown> = {
    id: linha.id,
    supplierId: linha.supplier_id,
    supplierName: linha.supplier_name,
    name: linha.name,
    active: linha.active,
  }
  for (const [campo, coluna] of PERCENTUAIS) dto[campo] = Number(linha[coluna] ?? 0)
  dto.freightInPurchase = linha.freight_in_purchase
  dto.createdAt = comoIso(linha.created_at)
  dto.updatedAt = comoIso(linha.updated_at)
  return dto
}

/**
 * `timestamptz` chega como `Date` pelo `pg` e como TEXTO pelo schema gerado do
 * Drizzle (`mode: 'string'`, com espaço no lugar do `T`). O contrato pede
 * `date-time`, e o serializador do Fastify apagaria em silêncio o que não casar.
 */
function comoIso(valor: Date | string): string {
  return valor instanceof Date ? valor.toISOString() : new Date(valor).toISOString()
}
