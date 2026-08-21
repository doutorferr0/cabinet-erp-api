/**
 * `/api/variants/{variantId}/stock-movements` — o kardex (ADR-009).
 *
 * Estoque é da EMPRESA e vive em `product_tenant.stock_qty`; o kardex é a
 * sequência de movimentos que o explica, em `stock_movements` — por empresa,
 * append-only por GRANT (a migração `0018` dá SELECT e INSERT ao papel de
 * runtime, e nunca UPDATE nem DELETE). Os dois lados nascem na MESMA transação
 * do request, e o `balance_after` de cada linha é o valor que o
 * `UPDATE ... RETURNING stock_qty` devolveu — nunca a soma dos deltas
 * recalculada depois. Saldo e kardex divergindo é o modo de falha que o
 * ADR-009 fecha: se divergirem, foi fraude ou bug, não rotina.
 *
 * **Decisão do user (2026-08-18): movimento numa variante nunca precificada
 * CRIA a linha em `product_tenant`.** Até aqui ela só nascia com preço/mínimo;
 * agora nasce também com o primeiro movimento, via `INSERT ... ON CONFLICT DO
 * NOTHING` antes de aplicar o delta. O motivo: o kardex não pode depender de a
 * empresa ter lembrado de precificar a variante antes de movimentá-la —
 * estoque é fato físico, preço é decisão comercial, e um não espera o outro.
 *
 * Nenhuma consulta daqui escreve `WHERE tenant_id`: quem recorta é a política
 * sobre a empresa que a borda declarou na transação — e o `WITH CHECK` dela é
 * também o que garante que a linha GRAVADA pertence à empresa declarada.
 *
 * A listagem NÃO tem 404: o contrato não o declara para ela, e variante
 * inexistente devolve `{rows:[],total:0}` — como toda listagem sem empresa
 * ativa, que é a mesma semântica de `ListProducts` (o 409 que a operação
 * declara é o caso que a borda recusa na ESCRITA; na leitura de lista a
 * invariante do contrato é lista vazia).
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist de ordenação — `occurredAt` é a ordem do kardex e o padrão. Sem
 * `q` nem `filters`: o contrato não os declara nesta operação, e o que o
 * contrato não declara o recurso não oferece. Coluna sem alias de tabela: a
 * consulta é de uma tabela só, e a lista de colunas abaixo serve ao `SELECT` e
 * ao `RETURNING` do INSERT sem duas cópias.
 */
export const CAMPOS: MapaDeCampos = {
  occurredAt: { coluna: 'occurred_at', variante: 'date' },
  delta: { coluna: 'delta', variante: 'number' },
  reason: { coluna: 'reason', variante: 'text' },
}

/**
 * `pg` devolve `numeric` como string — chega em texto e sai convertido, porque
 * o contrato declara `delta`/`balanceAfter` como NUMBER. `occurred_at` chega
 * como `Date` e sai em ISO, o `date-time` do contrato.
 */
type LinhaDeMovimento = {
  id: string
  variant_id: string
  delta: string
  balance_after: string
  reason: string
  occurred_at: Date
  employee_id: string | null
}

const COLUNAS_DO_MOVIMENTO = `id, variant_id, delta, balance_after,
       reason, occurred_at, employee_id`

type CorpoDeMovimento = {
  delta?: number | null
  reason?: string | null
}

export function rotasDeEstoque(): Record<string, RouteHandlerMethod> {
  return {
    CreateStockMovement: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const { variantId } = req.params as { variantId: string }
      const corpo = req.body as CorpoDeMovimento

      // A variante é do GRUPO desde a `0005`: existe ou não existe, sem recorte.
      if (!(await existeVariante(cliente, variantId))) {
        throw naoEncontrado('Variante não encontrada.')
      }
      conferirMovimento(corpo)
      const delta = corpo.delta as number

      // A decisão do user declarada no cabeçalho: a linha nasce aqui se ainda
      // não nasceu — com preço e mínimo nos defaults, que seguem null/zero até
      // a empresa decidir precificar.
      await cliente.query(
        `INSERT INTO product_tenant (tenant_id, variant_id) VALUES ($1, $2)
         ON CONFLICT (tenant_id, variant_id) DO NOTHING`,
        [empresa, variantId],
      )
      // Atômico e com lock de linha: dois movimentos simultâneos serializam
      // aqui, e cada um grava no kardex o saldo que DE FATO ficou. Calcular o
      // saldo numa segunda leitura abriria a janela em que kardex e saldo
      // divergem.
      const { rows } = await cliente.query<{ stock_qty: string }>(
        `UPDATE product_tenant SET stock_qty = stock_qty + $2, updated_at = now()
          WHERE variant_id = $1
         RETURNING stock_qty`,
        [variantId, delta],
      )
      const saldo = rows[0]?.stock_qty as string

      const movimento = await cliente.query<LinhaDeMovimento>(
        `INSERT INTO stock_movements
           (tenant_id, variant_id, delta, balance_after, reason, employee_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${COLUNAS_DO_MOVIMENTO}`,
        [empresa, variantId, delta, saldo, corpo.reason?.trim(), req.session.employeeId],
      )
      return reply.code(201).send(paraDto(movimento.rows[0] as LinhaDeMovimento))
    },

    ListStockMovements: async (req, reply) => {
      const { variantId } = req.params as { variantId: string }

      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra. Sem empresa é lista VAZIA, não erro —
      // a invariante de listagem do contrato (ver o cabeçalho).
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS,
        buscaEm: [],
        ordemPadrao: 'occurredAt',
        // A variante do caminho é condição do RECURSO, não filtro do operador.
        fixas: (p) => [`variant_id = ${p.proximo(variantId)}`],
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeMovimento & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS_DO_MOVIMENTO}
           FROM stock_movements
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(paraDto),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },
  }
}

async function existeVariante(cliente: PoolClient, id: string): Promise<boolean> {
  const { rows } = await cliente.query('SELECT 1 FROM product_variants WHERE id = $1', [id])
  return rows[0] !== undefined
}

function conferirMovimento(corpo: CorpoDeMovimento): void {
  const erros: ErroDeCampo[] = []
  // Null é 400 com `fields[]`. ZERO é aceito — o contrato não proíbe, e
  // inventar regra aqui seria recusar pedido que o front tem o direito de
  // mandar. Negativo é aceito: é a saída/baixa.
  if (corpo.delta === null || corpo.delta === undefined) {
    erros.push({ path: 'delta', message: 'Informe a quantidade do movimento.' })
  }
  if (!corpo.reason?.trim()) {
    erros.push({ path: 'reason', message: 'Informe o motivo do movimento.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/** Recurso que exige empresa e não tem uma na sessão. A borda recusa a escrita
 *  antes; a leitura de lista ela deixa passar — quem decide é o handler. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function paraDto(linha: LinhaDeMovimento): Record<string, unknown> {
  return {
    id: linha.id,
    variantId: linha.variant_id,
    // `numeric` chega do `pg` como string e o contrato quer número — o mesmo
    // padrão de `priceCents` no catálogo.
    delta: Number(linha.delta),
    balanceAfter: Number(linha.balance_after),
    reason: linha.reason,
    occurredAt: linha.occurred_at.toISOString(),
    employeeId: linha.employee_id,
  }
}
