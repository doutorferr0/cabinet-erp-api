/**
 * `/api/variants/{variantId}/stock-movements` — o kardex (ADR-009).
 *
 * Estoque é da EMPRESA e, desde a `0030`, é também do DEPÓSITO. O kardex é a
 * sequência de movimentos que explica os dois saldos, em `stock_movements` — por
 * empresa, append-only por GRANT (a `0018` dá SELECT e INSERT ao papel de
 * runtime, e nunca UPDATE nem DELETE). Tudo nasce na MESMA transação do request.
 *
 * **A mudança da `0030`, e o que ela custa:** `balance_after` passa a ser o
 * saldo do DEPÓSITO depois do movimento, não o total da empresa (decisão do
 * user, 2026-08-22, item 2). Enquanto houver um depósito só — que é o estado que
 * o backfill da migração deixa —, os dois números são o mesmo; o dia em que o
 * segundo galpão nascer, o kardex passa a reconciliar contra a linha de
 * `stock_balances` daquele local, e não contra o total. São DOIS caches, e a
 * conta de cada um está declarada:
 *
 *   último `balance_after` por (local, variante) == `stock_balances.qty`
 *   `SUM(stock_balances.qty)` por variante       == `product_tenant.stock_qty`
 *
 * A alternativa — `stock_qty` derivado puro, somado a cada leitura — foi
 * rejeitada no ADR-009 porque a listagem de catálogo pagaria o preço em toda
 * tela, e o contrato exige `stockQty` em `ProductVariantDto`. Divergiu = fraude
 * ou bug, nunca rotina.
 *
 * **Decisão do user (2026-08-18): movimento numa variante nunca precificada
 * CRIA a linha em `product_tenant`.** Estoque é fato físico, preço é decisão
 * comercial, e um não espera o outro. A `0030` estendeu a mesma regra ao
 * depósito (ver `deposito.ts`).
 *
 * **A ordem das escritas é fixa, e é o que evita deadlock:** `product_tenant` →
 * depósito → `stock_balances` → `product_tenant` (delta) → `stock_movements`.
 * Dois movimentos simultâneos na mesma variante pegam as mesmas travas na mesma
 * ordem, e serializam em vez de se enroscarem.
 *
 * **O DTO ganhou `locationId` quando o contrato passou a declará-lo** (web#300,
 * a que fechou a web#291). Antes dela o campo saía daqui e o serializador do
 * Fastify o apagava em SILÊNCIO — o que não está no schema da resposta não
 * chega ao cliente. Agora que está declarado, o kardex diz ONDE.
 *
 * **Duas recusas nasceram com o corpo aceitando `locationId`:** depósito
 * INATIVO não recebe movimento (409) e movimento que deixaria o saldo do
 * DEPÓSITO negativo é recusado (409). A conta que recusa é a do local, não mais
 * a do produto — é o que `balanceAfter` passou a significar. Ela mora DEPOIS do
 * `UPSERT`, e de propósito: o `RETURNING` já travou a linha e devolveu o saldo
 * que de fato ficaria, então não há corrida entre conferir e gravar. Quem
 * desfaz é o `ROLLBACK` da borda, que é o que ela faz com toda resposta 4xx.
 *
 * **Saldo negativo continua POSSÍVEL na coluna** (ADR-009 sem os dois CHECKs,
 * decisão 5 do user em 2026-08-22): venda antes de a nota entrar acontece, e a
 * carga do legado chega como está. Quem recusa é esta operação, não o tipo — e
 * uma carga que escreva direto no cache não passa por aqui.
 *
 * Nenhuma consulta daqui escreve `WHERE tenant_id`: quem recorta é a política
 * sobre a empresa que a borda declarou na transação — e o `WITH CHECK` dela é
 * também o que garante que a linha GRAVADA pertence à empresa declarada.
 *
 * **Este é o SEGUNDO consumidor do Drizzle** (o primeiro foi a fumaça da #82), e
 * a adoção é deliberadamente parcial: a ESCRITA veio para o tipo estático, onde
 * o ganho é real — três tabelas, colunas numéricas, um UPSERT com delta —, e a
 * LISTAGEM continua compondo `src/core/listagem/`. Reescrever a listagem em
 * Drizzle significaria reimplementar página, teto, `sortBy` e whitelist, e
 * fronteira em duas cópias vira duas fronteiras.
 *
 * A listagem NÃO tem 404: o contrato não o declara para ela, e variante
 * inexistente devolve `{rows:[],total:0}` — como toda listagem sem empresa
 * ativa.
 *
 * **A `0035` acrescentou o "de onde" (`source_type`/`source_id`) e o
 * `quantity_allocated` do saldo, e NENHUM DOS DOIS aparece aqui na resposta:** o
 * contrato não os declara, e o serializador do Fastify apaga em silêncio o que
 * não está no schema — devolvê-los seria trabalho invisível. O que muda nesta
 * rota é a ESCRITA, que passou a dizer explicitamente que o movimento é
 * `manual` (ver `origem.ts`); expor na leitura exige PR no `cabinet-erp-web`
 * antes, e o blocker está registrado na api#100.
 */

import { eq, sql } from 'drizzle-orm'
import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { type BancoTipado, bancoTipado, esquema } from '../../core/db/tipado.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import { depositoPadrao } from './deposito.ts'
import { lerDeposito } from './depositos.ts'
import { colunasDaOrigem, ORIGEM_MANUAL } from './origem.ts'

/**
 * A whitelist de ordenação — `occurredAt` é a ordem do kardex e o padrão. Sem
 * `q` nem `filters`: o contrato não os declara nesta operação, e o que o
 * contrato não declara o recurso não oferece.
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
  location_id: string
  delta: string
  balance_after: string
  reason: string
  /**
   * `Date` pelo `pg` cru, STRING pelo Drizzle — o schema gerado declara
   * `timestamp({ mode: 'string' })` e essa escolha não é editável à mão.
   *
   * O tipo carrega os dois porque o módulo lê pelos dois caminhos, e a conversão
   * mora num lugar só (`paraIso`). O que não pode existir é a conversão em duas
   * cópias: o dia em que uma delas mudasse, a listagem e a criação passariam a
   * responder `occurredAt` em formatos diferentes para o mesmo movimento.
   */
  occurred_at: Date | string
  employee_id: string | null
}

const COLUNAS_DO_MOVIMENTO = `id, variant_id, location_id, delta, balance_after,
       reason, occurred_at, employee_id`

type CorpoDeMovimento = {
  /**
   * Ausente ou `null` = o depósito PADRÃO da empresa, criado sob demanda.
   *
   * Fica FORA do obrigatório no contrato de propósito, ao contrário de `delta` e
   * `reason`: aqui omitir é uma ESCOLHA com significado, e recusar o corpo sem
   * ele obrigaria a tela a cadastrar depósito antes do primeiro movimento.
   */
  locationId?: string | null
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
      const banco = bancoTipado(cliente)

      // A variante é do GRUPO desde a `0005`: existe ou não existe, sem recorte.
      if (!(await existeVariante(banco, variantId))) {
        throw naoEncontrado('Variante não encontrada.')
      }
      conferirMovimento(corpo)
      const delta = corpo.delta as number

      // 1. A linha da empresa nasce aqui se ainda não nasceu — preço e mínimo
      //    seguem nos defaults até alguém decidir precificar.
      await banco
        .insert(esquema.product_tenant)
        .values({ tenant_id: empresa, variant_id: variantId })
        .onConflictDoNothing()

      // 2. Onde. Sem `locationId`, o padrão — criado sob demanda se a empresa
      //    ainda não tem depósito nenhum. Com ele, o depósito TEM de ser da
      //    empresa (404, como o do `customerId` da obra: do ponto de vista de
      //    quem pergunta, não está lá) e TEM de estar ativo (409).
      const local = await ondeMovimentar(banco, empresa, corpo.locationId ?? null)

      // 3. O saldo DAQUELE depósito, por delta e com lock de linha: o `ON
      //    CONFLICT DO UPDATE` trava a linha existente, e o `RETURNING` devolve
      //    o valor que DE FATO ficou. É este número que vira `balance_after` —
      //    nunca um saldo lido numa segunda consulta, que é a janela por onde
      //    kardex e saldo divergem.
      const saldoDoLocal = await banco
        .insert(esquema.stock_balances)
        .values({
          tenant_id: empresa,
          location_id: local,
          variant_id: variantId,
          qty: String(delta),
        })
        .onConflictDoUpdate({
          target: [
            esquema.stock_balances.tenant_id,
            esquema.stock_balances.location_id,
            esquema.stock_balances.variant_id,
          ],
          set: {
            qty: sql`${esquema.stock_balances.qty} + ${String(delta)}::numeric`,
            updated_at: sql`now()`,
          },
        })
        .returning({ qty: esquema.stock_balances.qty })

      // 3b. A recusa que o contrato declara: o saldo do DEPÓSITO não fica
      //     negativo por movimento. O `UPSERT` acima já travou a linha e
      //     devolveu o número que ficaria, então conferir aqui não tem corrida —
      //     e o `ROLLBACK` da borda desfaz a escrita junto com o 409.
      if (Number(saldoDoLocal[0]?.qty ?? 0) < 0) {
        throw conflito('O movimento deixaria o saldo do depósito negativo.')
      }

      // 4. E o total da empresa, que é o que `ProductVariantDto` carrega. O
      //    mesmo delta, na mesma transação: a soma dos depósitos e este número
      //    andam juntos ou não andam.
      await banco
        .update(esquema.product_tenant)
        .set({
          stock_qty: sql`${esquema.product_tenant.stock_qty} + ${String(delta)}::numeric`,
          updated_at: sql`now()`,
        })
        .where(eq(esquema.product_tenant.variant_id, variantId))

      // 5. O kardex, por último, com o "onde", o saldo do local e o "de onde".
      //    `ORIGEM_MANUAL` é o que esta rota lança e o único que ela PODE
      //    lançar: o corpo não tem campo de origem — o contrato não o declara —,
      //    e aceitar origem vinda do cliente seria deixar a tela afirmar que uma
      //    baixa saiu de uma venda que ninguém conferiu. Origem com documento
      //    nasce de quem tem o documento na mão (a venda, a compra), chamando
      //    daqui de dentro. Ver `origem.ts`.
      const movimento = await banco
        .insert(esquema.stock_movements)
        .values({
          tenant_id: empresa,
          variant_id: variantId,
          location_id: local,
          delta: String(delta),
          balance_after: saldoDoLocal[0]?.qty as string,
          reason: corpo.reason?.trim() as string,
          employee_id: req.session.employeeId,
          ...colunasDaOrigem(ORIGEM_MANUAL),
        })
        .returning({
          id: esquema.stock_movements.id,
          variant_id: esquema.stock_movements.variant_id,
          location_id: esquema.stock_movements.location_id,
          delta: esquema.stock_movements.delta,
          balance_after: esquema.stock_movements.balance_after,
          reason: esquema.stock_movements.reason,
          occurred_at: esquema.stock_movements.occurred_at,
          employee_id: esquema.stock_movements.employee_id,
        })

      // O `delta` entra no rastro, e ele é a exceção que confirma a regra do
      // `payload`: não é conteúdo de cadastro, é a MEDIDA da operação. Estoque é
      // onde a pergunta "quem tirou 40 peças" precisa de resposta sem depender
      // do kardex — que é a própria tabela sob suspeita quando alguém pergunta.
      auditar(req, {
        linhaId: movimento[0]?.id ?? null,
        detalhe: { variantId, locationId: local, delta },
      })
      return reply.code(201).send(paraDto(gravado(movimento[0])))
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

/**
 * O depósito do movimento: o pedido, ou o padrão da empresa.
 *
 * As duas recusas do contrato moram aqui, e as duas são sobre o local pedido —
 * o padrão criado pelo servidor nasce ativo e da empresa, então não passa por
 * elas. **404 para depósito que a empresa não tem** é a mesma decisão do
 * `customerId` da obra: "não existe" e "existe, mas não é seu" são a mesma
 * resposta de propósito, porque distinguir contaria o galpão da vizinha.
 */
async function ondeMovimentar(
  banco: BancoTipado,
  empresa: string,
  pedido: string | null,
): Promise<string> {
  if (pedido === null) return await depositoPadrao(banco, empresa)

  const deposito = await lerDeposito(banco, pedido)
  if (deposito === undefined) throw naoEncontrado('Depósito não encontrado.')
  if (!deposito.active) throw conflito('Depósito inativo não recebe movimento.')
  return deposito.id
}

async function existeVariante(banco: BancoTipado, id: string): Promise<boolean> {
  const linhas = await banco
    .select({ id: esquema.product_variants.id })
    .from(esquema.product_variants)
    .where(eq(esquema.product_variants.id, id))
    .limit(1)
  return linhas[0] !== undefined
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

/**
 * O `RETURNING` de um INSERT de uma linha só. Vazio aqui não é "nada a fazer": é
 * a política tendo recusado a gravação, e devolver 201 sobre isso mentiria.
 */
function gravado(linha: LinhaDeMovimento | undefined): LinhaDeMovimento {
  if (linha === undefined) throw new Error('INSERT do movimento não devolveu linha')
  return linha
}

/**
 * O `date-time` do contrato, venha de onde vier.
 *
 * O Postgres devolve `timestamptz` como `2026-08-22 13:20:00.123+00` quando o
 * parser está desligado — separador em ESPAÇO, que não é ISO 8601. Reconstruir
 * pelo `Date` é o que devolve o `T` e o `Z` que o contrato declara, e é medido
 * em `tests/estoque.test.ts`: o caso do 201 confere o formato, não só o valor.
 */
function paraIso(valor: Date | string): string {
  return valor instanceof Date ? valor.toISOString() : new Date(valor).toISOString()
}

function paraDto(linha: LinhaDeMovimento): Record<string, unknown> {
  return {
    id: linha.id,
    variantId: linha.variant_id,
    locationId: linha.location_id,
    // `numeric` chega do `pg` como string e o contrato quer número — o mesmo
    // padrão de `priceCents` no catálogo.
    delta: Number(linha.delta),
    balanceAfter: Number(linha.balance_after),
    reason: linha.reason,
    occurredAt: paraIso(linha.occurred_at),
    employeeId: linha.employee_id,
  }
}
