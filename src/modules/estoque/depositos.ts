/**
 * `/api/stock-locations` — o DEPÓSITO, a dimensão que a `0030` trouxe.
 *
 * O legado discrimina estoque por local (`EstTp_Codigo` na chave de
 * `Estoque_produto`, quatro deles), e carregar sem a dimensão somaria os quatro
 * num número só — perda que não se desfaz. Aqui ele é ÁRVORE: os cinco níveis do
 * Softlux (Estoque/Prédio/Rua/Número/Apto) são profundidade, não cinco colunas.
 *
 * **Tabela por EMPRESA, e a primeira que aponta para SI MESMA.** Nenhuma
 * consulta deste arquivo escreve `WHERE tenant_id`: quem recorta é a política
 * sobre a empresa que a borda declarou na transação. O que a política NÃO faz é
 * validar referência — integridade referencial ignora RLS, sempre —, e por isso
 * a FK de `parent_id` é COMPOSTA `(tenant_id, parent_id)`: é ela que impede a
 * rua da empresa A pendurada no prédio da empresa B.
 *
 * **`isDefault` não entra pelo corpo.** O padrão da empresa nasce do servidor,
 * no primeiro movimento (ver `deposito.ts`), e trocá-lo exigiria apagar o
 * anterior na MESMA transação para não haver dois — operação própria, que o
 * contrato ainda não publica. Depósito criado por aqui nasce comum, e é o mesmo
 * que o mock do front faz: o par local e o site público respondem igual.
 *
 * **Não há DELETE, e a ausência é integridade, não só padrão.** Apagar depósito
 * deixaria saldo órfão em `stock_balances` e movimento apontando para local que
 * não existe; o `GRANT` da `0030` nem concede `DELETE` ao papel de runtime.
 * Desativar é `active: false` — e desativar o PADRÃO é 409, porque o servidor
 * voltaria a apontar para ele no movimento seguinte.
 *
 * **O ciclo é conferido AQUI porque o banco não sabe.** O `CHECK` da migração
 * pega a auto-referência de um nível (`parent_id <> id`); `A→B→A` não é
 * exprimível em constraint, e quem fecha é a escrita, subindo a cadeia do pai
 * candidato até a raiz.
 */

import { and, eq, ne } from 'drizzle-orm'
import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { type BancoTipado, bancoTipado, esquema } from '../../core/db/tipado.ts'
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

/**
 * A whitelist de ordenação, e ela é a do contrato — `code`, `name`, `active`.
 *
 * `parentId` fica fora pelo mesmo motivo que tirou `customerId` do `sortBy` da
 * obra: ordem de uuid não põe nada em ordem para quem lê a tela. E `isDefault`
 * também não entra — há UM padrão por empresa, e ordenar por uma coluna que
 * separa uma linha de todas as outras é agrupar, não ordenar.
 *
 * Sem `filters`: o contrato não os publica nesta operação, e o que o contrato
 * não declara o recurso não oferece. A tela pede o conjunto inteiro e recorta
 * sobre o que já está em mãos.
 */
export const CAMPOS_DO_DEPOSITO: MapaDeCampos = {
  code: { coluna: 'code', variante: 'text' },
  name: { coluna: 'name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

/** `q` procura pelos dois textos que quem opera decorou: o código e o nome. */
const BUSCA_EM = ['code', 'name'] as const

/** UMA cópia das colunas, para a listagem e para as duas escritas. */
const COLUNAS = 'id, parent_id, code, name, is_default, active'

type LinhaDeDeposito = {
  id: string
  parent_id: string | null
  code: string
  name: string
  is_default: boolean
  active: boolean
}

type CorpoDeDeposito = {
  parentId?: string | null
  code?: string | null
  name?: string | null
  active?: boolean | null
}

export function rotasDeDepositos(): Record<string, RouteHandlerMethod> {
  return {
    ListStockLocations: async (req, reply) => {
      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DO_DEPOSITO,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'code',
      })
      // Sem empresa ativa a LISTAGEM devolve vazio — semântica inegociável do
      // contrato, e o operador recém-criado ainda sem vínculo é o caso real.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeDeposito & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS}
           FROM stock_locations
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

    CreateStockLocation: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeDeposito
      const banco = bancoTipado(cliente)

      conferirCampos(corpo)
      await conferirPai(cliente, banco, null, corpo.parentId ?? null)
      await conferirCodigoLivre(banco, corpo.code as string, null)

      const gravado = await banco
        .insert(esquema.stock_locations)
        .values({
          tenant_id: empresa,
          parent_id: corpo.parentId ?? null,
          code: (corpo.code as string).trim(),
          name: (corpo.name as string).trim(),
          // Nasce comum, SEMPRE. Ver o cabeçalho: o padrão é do servidor, e
          // trocá-lo é outra operação.
          active: corpo.active ?? true,
        })
        .returning(RETORNO)

      return reply.code(201).send(paraDto(gravado[0] as LinhaDeDeposito))
    },

    /** `PUT` substitui o registro INTEIRO: campo ausente APAGA, não preserva. */
    UpdateStockLocation: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeDeposito
      const banco = bancoTipado(cliente)

      const atual = await lerDeposito(banco, id)
      if (atual === undefined) throw naoEncontrado('Depósito não encontrado.')

      conferirCampos(corpo)
      await conferirPai(cliente, banco, id, corpo.parentId ?? null)
      await conferirCodigoLivre(banco, corpo.code as string, id)

      // O padrão inativo é estado que não se sustenta: o movimento seguinte sem
      // `locationId` voltaria a apontar para ele, e um depósito inativo não
      // recebe movimento. Recusar aqui é o que impede o servidor de brigar
      // consigo mesmo.
      if (atual.is_default && corpo.active === false) {
        throw conflito('O depósito padrão da empresa não pode ser desativado.')
      }

      const gravado = await banco
        .update(esquema.stock_locations)
        .set({
          parent_id: corpo.parentId ?? null,
          code: (corpo.code as string).trim(),
          name: (corpo.name as string).trim(),
          active: corpo.active ?? true,
          updated_at: new Date().toISOString(),
        })
        .where(eq(esquema.stock_locations.id, id))
        .returning(RETORNO)

      return reply.send(paraDto(gravado[0] as LinhaDeDeposito))
    },
  }
}

/** As colunas do `RETURNING`, na mesma ordem do DTO — uma cópia só. */
const RETORNO = {
  id: esquema.stock_locations.id,
  parent_id: esquema.stock_locations.parent_id,
  code: esquema.stock_locations.code,
  name: esquema.stock_locations.name,
  is_default: esquema.stock_locations.is_default,
  active: esquema.stock_locations.active,
}

/**
 * O depósito da empresa ativa, ou `undefined`.
 *
 * Exportada porque o kardex precisa da MESMA leitura para decidir o 404 de
 * `locationId` — e duas cópias divergiriam no dia em que uma delas passasse a
 * conferir `active` e a outra não.
 */
export async function lerDeposito(
  banco: BancoTipado,
  id: string,
): Promise<LinhaDeDeposito | undefined> {
  const linhas = await banco
    .select(RETORNO)
    .from(esquema.stock_locations)
    .where(eq(esquema.stock_locations.id, id))
    .limit(1)
  return linhas[0] as LinhaDeDeposito | undefined
}

function conferirCampos(corpo: CorpoDeDeposito): void {
  const erros: ErroDeCampo[] = []
  if (!corpo.code?.trim()) {
    erros.push({ path: 'code', message: 'Informe o código do depósito.' })
  } else if (corpo.code.trim().length > 40) {
    erros.push({ path: 'code', message: 'O código tem no máximo 40 caracteres.' })
  }
  if (!corpo.name?.trim()) {
    erros.push({ path: 'name', message: 'Informe o nome do depósito.' })
  } else if (corpo.name.trim().length > 120) {
    erros.push({ path: 'name', message: 'O nome tem no máximo 120 caracteres.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * Código único na EMPRESA — é por ele que o ETL casa `EstTp_Codigo` do legado.
 *
 * A conferência é prévia e o índice continua sendo a garantia: sem ela, código
 * repetido sairia como 500 de violação, e quem digitou não saberia o que fazer.
 */
async function conferirCodigoLivre(
  banco: BancoTipado,
  code: string,
  exceto: string | null,
): Promise<void> {
  const condicao =
    exceto === null
      ? eq(esquema.stock_locations.code, code.trim())
      : and(eq(esquema.stock_locations.code, code.trim()), ne(esquema.stock_locations.id, exceto))
  const achado = await banco
    .select({ id: esquema.stock_locations.id })
    .from(esquema.stock_locations)
    .where(condicao)
    .limit(1)
  if (achado[0] !== undefined) {
    throw conflito('Já existe um depósito com esse código na empresa.', TIPO.codigoJaCadastrado)
  }
}

/**
 * O pai: existe na empresa, e não fecha laço.
 *
 * **404 e não 400 para o pai de outra empresa** — é o que o contrato declara, e
 * é a mesma decisão do `customerId` da obra: "não existe" e "existe no grupo,
 * mas esta empresa não o enxerga" são a mesma resposta de propósito.
 */
async function conferirPai(
  cliente: PoolClient,
  banco: BancoTipado,
  id: string | null,
  paiId: string | null,
): Promise<void> {
  if (paiId === null) return
  if (id !== null && paiId === id) {
    throw conflito('Um depósito não pode ser pai de si mesmo.', TIPO.hierarquiaEmLaco)
  }
  if ((await lerDeposito(banco, paiId)) === undefined) {
    throw naoEncontrado('Depósito-pai não encontrado.')
  }
  if (id !== null && (await fechariaLaco(cliente, id, paiId))) {
    throw conflito('Esse vínculo fecharia um laço na árvore de depósitos.', TIPO.hierarquiaEmLaco)
  }
}

/**
 * Sobe do pai candidato até a raiz procurando o nó que está sendo editado.
 *
 * `CYCLE` é o que impede a consulta de girar para sempre se um laço já existir
 * no dado — e existir é possível: o `CHECK` da migração só pega um nível, e uma
 * carga que escreva direto na tabela não passa por aqui.
 */
async function fechariaLaco(cliente: PoolClient, id: string, paiId: string): Promise<boolean> {
  const { rows } = await cliente.query(
    `WITH RECURSIVE cadeia AS (
       SELECT id, parent_id FROM stock_locations WHERE id = $1
       UNION ALL
       SELECT l.id, l.parent_id
         FROM stock_locations l
         JOIN cadeia c ON l.id = c.parent_id
     ) CYCLE id SET repetiu USING caminho
     SELECT 1 FROM cadeia WHERE id = $2 LIMIT 1`,
    [paiId, id],
  )
  return rows[0] !== undefined
}

/** Recurso que EXIGE empresa e não tem uma na sessão — 409, como o contrato. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function paraDto(linha: LinhaDeDeposito): Record<string, unknown> {
  return {
    id: linha.id,
    parentId: linha.parent_id,
    code: linha.code,
    name: linha.name,
    isDefault: linha.is_default,
    active: linha.active,
  }
}
