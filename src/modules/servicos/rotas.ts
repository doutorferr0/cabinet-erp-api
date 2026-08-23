/**
 * `/api/services` — o cadastro de SERVIÇOS, que o legado cobra à parte do material.
 *
 * Instalação, projeto luminotécnico, visita técnica e a ENTREGA. No Softlux é a
 * tabela `Servicos` (16 colunas) com menu próprio, e no documento é a aba
 * `Serviços`, separada da grade de produto — item #7 dos cadastros do
 * comparativo, marcado como faltando.
 *
 * ## Serviço não é produto, e a diferença não é de nomenclatura
 *
 * Decisão 1 da web#308, e ela se lê nas colunas: serviço não tem variante
 * (acabamento × tamanho), não tem saldo, não entra no kardex — e tem duas coisas
 * que produto nenhum tem, o **percentual do eletricista** (quanto da linha vai
 * para quem instala) e o **código na NFS-e**, que é outro documento fiscal.
 * Metê-lo em `/api/products` obrigaria toda variante, todo saldo e todo movimento
 * a carregar um `isService` que nunca é verdadeiro.
 *
 * O legado tinha a gambiarra oposta: `GrupoProduto` guardava `1000 = SERVIÇOS` e
 * `1001 = FRETE` como pseudo-produtos, para o serviço caber na tela de produto.
 * Aqui ela não se repete — `delivery` é coluna do serviço, não um código mágico.
 *
 * ## Tabela por EMPRESA, e é correção de rota (0075)
 *
 * A `0034` modelou o cadastro como `products` — da organização, com o preço por
 * empresa numa tabela à parte — e escreveu no cabeçalho que a forma era APOSTA
 * até o contrato falar. O contrato falou: `ServiceDto` são "as 16 colunas de
 * `Servicos` menos as 4 de auditoria e o `Emp_codigo`", e `CreateService`
 * responde 409 "quando `code` já existe **na empresa**". Nenhuma consulta deste
 * arquivo escreve `WHERE tenant_id`: quem recorta é a política sobre a empresa
 * que a borda declarou na transação.
 *
 * ## O que este módulo NÃO tem, e por quê
 *
 * **Sem `DELETE`** — serviço se desativa (`active`), porque a linha do documento
 * guarda o `service_id` de quem foi vendido e apagar o cadastro deixaria o
 * histórico apontando para o nada. O `GRANT` da `0075` nem concede `DELETE` ao
 * papel de runtime: a regra é do banco, não deste handler.
 *
 * **Sem `GET` por id**, e é decisão declarada do contrato: `ServiceDto` é PLANO —
 * sem sub-recurso, sem variante, sem coleção embutida —, então a LINHA da
 * listagem já é o registro inteiro. Mesmo precedente do depósito e do motivo de
 * perda. O detalhe entra junto com o primeiro sub-recurso (tributação por
 * município, `TributacaoServico` do legado). Por isso `/api/services/{id}` tem
 * `PUT` e mais nada.
 *
 * As três operações servem quatro schemas do contrato: `ServiceDto` na saída,
 * `ServiceWriteRequest` nas duas escritas (é o mesmo corpo em `POST` e `PUT`, e o
 * `PUT` substitui o registro INTEIRO — campo ausente APAGA) e
 * `PagedResultOfServiceDto` na listagem.
 *
 * **Sem `filters`**, porque o contrato não os publica aqui: cadastro de serviço é
 * lista curta (198 linhas em `ISSQNServicos` no legado, ordem de grandeza
 * parecida no cadastro), e `q` mais `sortBy` respondem o que a tela pergunta.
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
 * 100% na escala de percentual do contrato — inteiro com QUATRO casas
 * implícitas, `10000` = 1%. É a MESMA de `discountPercent`, e é o motivo de ela
 * estar escrita aqui em vez de importada do orçamento: o teto de desconto é
 * regra de venda, este é o domínio do inteiro.
 */
const PERCENTUAL_TOTAL = 1_000_000

/**
 * A whitelist de ordenação, cobrada por IGUALDADE dos dois lados — `code`,
 * `description`, `priceCents`, `active`.
 *
 * `priceCents` entra porque "do mais caro para o mais barato" é pergunta que o
 * operador faz de verdade num cadastro de preço, e ordenar centavos é ordenar
 * inteiro. `electricianPercent`, `type` e `productGroup` ficam FORA: os dois
 * últimos são texto livre no legado (`varchar(12)` sem FK), e coluna cujo
 * vocabulário não está normalizado ordena por acaso de digitação.
 */
export const CAMPOS_DO_SERVICO: MapaDeCampos = {
  code: { coluna: 'code', variante: 'text' },
  description: { coluna: 'description', variante: 'text' },
  priceCents: { coluna: 'price_cents', variante: 'number' },
  active: { coluna: 'active', variante: 'boolean' },
}

/** `q` procura pelos dois textos que quem opera decorou: o código e a descrição. */
const BUSCA_EM = ['code', 'description'] as const

/** UMA cópia das colunas, para a listagem e para as duas escritas. */
const COLUNAS =
  'id, code, description, price_cents, electrician_percent, type, ' +
  'installation_minutes, nfse_code, product_group, price_locked, delivery, active'

type LinhaDeServico = {
  id: string
  code: string
  description: string
  /**
   * `string` OU `number`, e a união é honestidade sobre a fronteira: o `pg` cru
   * da listagem entrega `bigint` como STRING (é o que preserva 64 bits em JS), e
   * o Drizzle do schema gerado o declara `mode: 'number'`, então o `RETURNING`
   * das duas escritas volta número. Quem uniformiza é o `Number()` do DTO, num
   * lugar só.
   */
  price_cents: string | number
  electrician_percent: number
  type: string | null
  installation_minutes: number | null
  nfse_code: string | null
  product_group: string | null
  price_locked: boolean
  delivery: boolean
  active: boolean
}

type CorpoDeServico = {
  code?: string | null
  description?: string | null
  priceCents?: number | null
  electricianPercent?: number | null
  type?: string | null
  installationMinutes?: number | null
  nfseCode?: string | null
  productGroup?: string | null
  priceLocked?: boolean | null
  delivery?: boolean | null
  active?: boolean | null
}

export function rotasDeServicos(): Record<string, RouteHandlerMethod> {
  return {
    ListServices: async (req, reply) => {
      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DO_SERVICO,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'code',
      })
      // Sem empresa ativa a LISTAGEM devolve vazio — semântica inegociável do
      // contrato, e o operador recém-criado ainda sem vínculo é o caso real.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeServico & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS}
           FROM services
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

    CreateService: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeServico
      const banco = bancoTipado(cliente)

      const campos = conferirCampos(corpo)
      await conferirCodigoLivre(banco, campos.code, null)

      const gravado = await banco
        .insert(esquema.services)
        .values({ tenant_id: empresa, ...campos })
        .returning(RETORNO)

      return reply.code(201).send(paraDto(gravado[0] as LinhaDeServico))
    },

    /** `PUT` substitui o registro INTEIRO: campo ausente APAGA, não preserva. */
    UpdateService: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const banco = bancoTipado(cliente)

      // Existe NESTA empresa? A política responde — o `SELECT` já sai recortado,
      // então o serviço da empresa vizinha é 404 e não 403. "Não existe" e
      // "existe no grupo, mas esta empresa não o enxerga" são a mesma resposta de
      // propósito, como no depósito e na obra.
      if ((await lerServico(banco, id)) === undefined) {
        throw naoEncontrado('Serviço não encontrado.')
      }

      const campos = conferirCampos(req.body as CorpoDeServico)
      await conferirCodigoLivre(banco, campos.code, id)

      const gravado = await banco
        .update(esquema.services)
        .set({ ...campos, updated_at: new Date().toISOString() })
        .where(eq(esquema.services.id, id))
        .returning(RETORNO)

      return reply.send(paraDto(gravado[0] as LinhaDeServico))
    },
  }
}

/** As colunas do `RETURNING`, na mesma ordem do DTO — uma cópia só. */
const RETORNO = {
  id: esquema.services.id,
  code: esquema.services.code,
  description: esquema.services.description,
  price_cents: esquema.services.price_cents,
  electrician_percent: esquema.services.electrician_percent,
  type: esquema.services.type,
  installation_minutes: esquema.services.installation_minutes,
  nfse_code: esquema.services.nfse_code,
  product_group: esquema.services.product_group,
  price_locked: esquema.services.price_locked,
  delivery: esquema.services.delivery,
  active: esquema.services.active,
}

/**
 * O serviço da empresa ativa, ou `undefined`.
 *
 * **Exportada porque a linha do documento precisa da MESMA leitura** para herdar
 * `electricianPercent` do cadastro (ver `src/modules/orcamento/servicos.ts`).
 * Duas cópias divergiriam no dia em que uma delas passasse a exigir `active` e a
 * outra não.
 */
export async function lerServico(
  banco: BancoTipado,
  id: string,
): Promise<LinhaDeServico | undefined> {
  const linhas = await banco
    .select(RETORNO)
    .from(esquema.services)
    .where(eq(esquema.services.id, id))
    .limit(1)
  return linhas[0] as LinhaDeServico | undefined
}

/**
 * O corpo inteiro, e devolve as colunas prontas para gravar.
 *
 * **Todos os problemas saem juntos em `fields[]`**: o cadastro tem onze campos, e
 * um erro por requisição faria quem digitou descobrir os onze em onze tentativas.
 *
 * `null` nos campos obrigatórios NÃO vira default silencioso — `priceCents: null`
 * é preço zero declarado, que é caso real (serviço orçado caso a caso, com
 * `priceLocked`), enquanto `code: null` é campo faltando e sai 400. A diferença
 * não é de estilo: o que tem zero significativo aceita o zero, o que não tem
 * recusa em voz alta.
 */
function conferirCampos(corpo: CorpoDeServico): {
  code: string
  description: string
  price_cents: number
  electrician_percent: number
  type: string | null
  installation_minutes: number | null
  nfse_code: string | null
  product_group: string | null
  price_locked: boolean
  delivery: boolean
  active: boolean
} {
  const erros: ErroDeCampo[] = []

  const code = corpo.code?.trim() ?? ''
  if (code === '') {
    erros.push({ path: 'code', message: 'Informe o código do serviço.' })
  } else if (code.length > 30) {
    erros.push({ path: 'code', message: 'O código tem no máximo 30 caracteres.' })
  }

  const description = corpo.description?.trim() ?? ''
  if (description === '') {
    erros.push({ path: 'description', message: 'Informe a descrição do serviço.' })
  } else if (description.length > 200) {
    erros.push({ path: 'description', message: 'A descrição tem no máximo 200 caracteres.' })
  }

  const preco = corpo.priceCents ?? 0
  if (!Number.isInteger(preco) || preco < 0) {
    erros.push({ path: 'priceCents', message: 'O preço vai em centavos, inteiro e não negativo.' })
  }

  const eletricista = corpo.electricianPercent ?? 0
  if (!Number.isInteger(eletricista) || eletricista < 0 || eletricista > PERCENTUAL_TOTAL) {
    erros.push({
      path: 'electricianPercent',
      message: 'O percentual do eletricista vai de 0 a 100% (inteiro, 4 casas implícitas).',
    })
  }

  const tipo = textoOuNulo(corpo.type)
  if (tipo !== null && tipo.length > 12) {
    erros.push({ path: 'type', message: 'O tipo tem no máximo 12 caracteres.' })
  }

  const minutos = corpo.installationMinutes ?? null
  if (minutos !== null && (!Number.isInteger(minutos) || minutos < 0)) {
    erros.push({
      path: 'installationMinutes',
      message: 'O tempo de instalação vai em minutos inteiros, não negativos.',
    })
  }

  const nfse = textoOuNulo(corpo.nfseCode)
  if (nfse !== null && nfse.length > 20) {
    erros.push({ path: 'nfseCode', message: 'O código da NFS-e tem no máximo 20 caracteres.' })
  }

  const grupo = textoOuNulo(corpo.productGroup)
  if (grupo !== null && grupo.length > 60) {
    erros.push({ path: 'productGroup', message: 'O grupo tem no máximo 60 caracteres.' })
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  return {
    code,
    description,
    price_cents: preco,
    electrician_percent: eletricista,
    type: tipo,
    installation_minutes: minutos,
    nfse_code: nfse,
    product_group: grupo,
    price_locked: corpo.priceLocked ?? false,
    delivery: corpo.delivery ?? false,
    active: corpo.active ?? true,
  }
}

/** Texto opcional: vazio e só-espaço são ausência, não string de zero caractere. */
function textoOuNulo(valor: string | null | undefined): string | null {
  const limpo = valor?.trim() ?? ''
  return limpo === '' ? null : limpo
}

/**
 * Código único na EMPRESA — é por ele que o ETL casa `sev_cod` do legado.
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
      ? eq(esquema.services.code, code)
      : and(eq(esquema.services.code, code), ne(esquema.services.id, exceto))
  const achado = await banco
    .select({ id: esquema.services.id })
    .from(esquema.services)
    .where(condicao)
    .limit(1)
  if (achado[0] !== undefined) {
    throw conflito('Já existe um serviço com esse código na empresa.', TIPO.codigoJaCadastrado)
  }
}

/** Recurso que EXIGE empresa e não tem uma na sessão — 409, como o contrato. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function paraDto(linha: LinhaDeServico): Record<string, unknown> {
  return {
    id: linha.id,
    code: linha.code,
    description: linha.description,
    priceCents: Number(linha.price_cents),
    electricianPercent: linha.electrician_percent,
    type: linha.type,
    installationMinutes: linha.installation_minutes,
    nfseCode: linha.nfse_code,
    productGroup: linha.product_group,
    priceLocked: linha.price_locked,
    delivery: linha.delivery,
    active: linha.active,
  }
}
