/**
 * `/api/works` — a OBRA do cliente, o lugar onde o móvel vai ser instalado.
 *
 * É pré-requisito do orçamento no legado (`Venda.Obr_codigo`): o corpo do
 * documento é agrupado por ambiente DA OBRA, e sem ela dois orçamentos do mesmo
 * cliente ficam indistinguíveis seis meses depois.
 *
 * **Tabela por EMPRESA** (migração `0027`), e a decisão veio medida do dump do
 * legado, não deduzida aqui: `Obras` tem `Emp_codigo`, e a `Venda` que a
 * referencia é da empresa. Por isso nenhuma consulta deste arquivo escreve
 * `WHERE tenant_id` — quem recorta é a política, sobre a empresa que a borda
 * declarou na transação deste request, e o `WITH CHECK` dela é o que garante que
 * a linha GRAVADA pertence à empresa declarada.
 *
 * O cliente (`partners`) é da ORGANIZAÇÃO e o vínculo (`partner_tenant`) é da
 * empresa. Daí o **404** do contrato para `customerId`: "não existe" e "existe no
 * grupo, mas esta empresa não o enxerga" são a mesma resposta de propósito — do
 * ponto de vista de quem pergunta, o cliente não está lá, e distinguir os dois
 * contaria a carteira da vizinha.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * Os campos que as DUAS listas aceitam — os planos da própria `works`.
 *
 * `address` NÃO entra em nenhuma, e pela razão de sempre: é objeto no DTO,
 * `sortBy` não sabe resolver caminho pontuado, e publicar um `addressCity` plano
 * só para ordenar daria dois nomes para o mesmo dado.
 */
const COMUNS: MapaDeCampos = {
  description: { coluna: 'w.description', variante: 'text' },
  workType: { coluna: 'w.work_type', variante: 'text' },
  active: { coluna: 'w.active', variante: 'boolean' },
}

/**
 * O cliente entra nas duas listas por caminhos diferentes: `customerId` filtra e
 * `customerName` faz as duas. A `web#289` fechou os pontos 2 e 3 da `web#273`.
 *
 * Filtrar por NOME não é a segunda forma de perguntar o que o id já responde: é
 * a pergunta de quem NÃO tem o id — a janela de busca do padrão 5. Quem tem o id
 * veio do combo e usa `customerId`. `partnerName` em `/api/crm/opportunities` é a
 * mesma coluna de junção e filtra desde sempre.
 */
const FILTRAVEIS: MapaDeCampos = {
  ...COMUNS,
  customerId: { coluna: 'w.customer_id', variante: 'uuid' },
  customerName: { coluna: 'cli.legal_name', variante: 'text' },
}

/**
 * O que o `sortBy` aceita — e `customerId` NÃO está aqui.
 *
 * Ordenar 9.454 obras por uuid não põe nada em ordem para quem lê a tela:
 * ninguém procura a obra que vem depois de um id. A remoção coube agora porque
 * tela de obra ainda não existe — tirar campo do `sortBy` depois de a coluna
 * existir seria quebra.
 *
 * **As duas listas eram a mesma constante, e o comentário dela dizia que
 * `customerName` não entrava porque "ordenar por ele exigiria índice numa coluna
 * que não existe aqui".** A objeção não se sustentava: `/api/crm/opportunities`
 * ordena por `partnerName`, que é `parceiro.legal_name` de um `LEFT JOIN
 * partners` — exatamente a forma deste `cli.legal_name`. O que faltava era a
 * SEPARAÇÃO dos dois mapas, que só existe desde a #58/#62; com um mapa só,
 * acrescentar ao `sortBy` ligava o filtro de brinde, e aí a objeção certa não
 * era o índice, era o filtro que o contrato não publica.
 *
 * O motivo de ele entrar está escrito no contrato, no próprio `WorkDto`:
 * `customerName` existe "para a listagem de obras mostrar de quem é". Coluna
 * feita para a listagem que a listagem não ordena obriga a tela a escolher entre
 * cabeçalho morto e 400 no clique. `customerId` não substitui — é uuid, e ordem
 * de uuid não significa nada para quem lê.
 *
 * **Ordenar e filtrar não são a mesma pergunta:** filtrar por nome seria a
 * segunda forma de perguntar o que `customerId` já responde (o combo escolhe o
 * cliente e manda o id), enquanto ordenar acontece sobre o que já veio.
 */
export const ORDENAVEIS: MapaDeCampos = {
  ...COMUNS,
  customerName: { coluna: 'cli.legal_name', variante: 'text' },
}

/** `q` procura pelo nome que o operador deu à obra — é o que ele decorou. */
const BUSCA_EM = ['w.description'] as const

/**
 * UMA cópia das colunas, para a listagem, o detalhe e as duas escritas. Duas
 * cópias divergiriam no primeiro campo novo, e o defeito apareceria como coluna
 * que existe na lista e some na tela de cadastro.
 *
 * `LEFT JOIN` e não `JOIN`: `customer_id` é `NOT NULL`, mas o cliente é cadastro
 * da ORGANIZAÇÃO e a obra é da EMPRESA — se um dia o vínculo for desfeito, um
 * `JOIN` faria a obra SUMIR da lista, e sumir é o modo de falha que ninguém
 * percebe. Com `LEFT`, ela aparece com `customerName` nulo, que é a verdade.
 */
const COLUNAS = `w.id, w.customer_id, cli.legal_name AS customer_name,
       w.description, w.work_type, w.active,
       w.address_zip_code, w.address_street, w.address_number, w.address_complement,
       w.address_district, w.address_city, w.address_state`

const DA_OBRA = `FROM works w
       LEFT JOIN partners cli ON cli.id = w.customer_id`

type LinhaDeObra = {
  id: string
  customer_id: string
  customer_name: string | null
  description: string
  work_type: string | null
  active: boolean
  address_zip_code: string | null
  address_street: string | null
  address_number: string | null
  address_complement: string | null
  address_district: string | null
  address_city: string | null
  address_state: string | null
}

/** `PartnerAddress` reusado pelo contrato — as sete partes, todas anuláveis. */
type Endereco = {
  zipCode?: string | null
  street?: string | null
  number?: string | null
  complement?: string | null
  district?: string | null
  city?: string | null
  state?: string | null
}

type CorpoDeObra = {
  customerId?: string | null
  description?: string | null
  workType?: string | null
  address?: Endereco | null
  active?: boolean | null
}

export function rotasDeObras(): Record<string, RouteHandlerMethod> {
  return {
    ListWorks: async (req, reply) => {
      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa, senão o mesmo pedido errado responderia 400 numa
      // sessão e 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: ORDENAVEIS,
        // As duas listas DIVERGEM aqui, e o contrato diz isso nas duas
        // descrições: `sortBy` aceita `customerName`, `filters` não. Passar o
        // mesmo mapa nos dois ligaria o filtro que o contrato não publica.
        filtraveis: FILTRAVEIS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'description',
      })
      // Sem empresa ativa a LISTAGEM devolve vazio — semântica inegociável do
      // contrato. Nem conexão é aberta: a borda deixou passar de propósito.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeObra & { total: string }>(
        `SELECT count(*) OVER () AS total, ${COLUNAS}
           ${DA_OBRA}
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(paraDto),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí o
        // total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },

    /** Detalhe por id EXIGE empresa — 409, o código que o contrato reserva. */
    GetWork: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      return reply.send(paraDto(await exigirObra(cliente, id)))
    },

    CreateWork: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const empresa = req.empresaAtiva as string
      const corpo = req.body as CorpoDeObra

      conferirCampos(corpo)
      await exigirClienteDaEmpresa(cliente, corpo.customerId as string)

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO works (tenant_id, customer_id, description, work_type, active,
                            address_zip_code, address_street, address_number,
                            address_complement, address_district, address_city, address_state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [empresa, ...valoresDaObra(corpo)],
      )
      return reply.code(201).send(paraDto(await exigirObra(cliente, rows[0]?.id as string)))
    },

    /**
     * `PUT` substitui a obra INTEIRA — campo ausente é campo apagado, como no
     * resto do contrato. **Menos o cliente, que não se move.**
     */
    UpdateWork: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeObra

      const atual = await exigirObra(cliente, id)
      conferirCampos(corpo)
      // O dono da obra é imutável, e o contrato manda **409**, não 400: o pedido
      // está bem formado e o estado é que recusa. Os orçamentos já emitidos
      // apontam para esta obra — trocar o dono faria documento fechado passar a
      // pertencer a outra pessoa. Obra do cliente errado se resolve desativando e
      // cadastrando de novo.
      //
      // A conferência é feita contra a linha GRAVADA (que a política já recortou
      // para esta empresa), não contra o corpo: é o único lugar onde o dono atual
      // é confiável.
      if (corpo.customerId !== atual.customer_id) {
        throw conflito(
          'A obra não muda de cliente. Desative esta e cadastre a obra no cliente certo.',
        )
      }

      await cliente.query(
        `UPDATE works
            SET description = $2, work_type = $3, active = $4,
                address_zip_code = $5, address_street = $6, address_number = $7,
                address_complement = $8, address_district = $9, address_city = $10,
                address_state = $11, updated_at = now()
          WHERE id = $1`,
        // `slice(1)` tira só o `customerId`: ele fica de fora do `SET` de
        // propósito — já foi conferido acima, e regravá-lo com o mesmo valor
        // daria a impressão de que mudar é possível por outro caminho. Cortar um
        // a mais desloca TODOS os marcadores em silêncio, e a descrição vai
        // gravada no tipo da obra (foi o que o teste de `PUT` pegou).
        [id, ...valoresDaObra(corpo).slice(1)],
      )
      return reply.send(paraDto(await exigirObra(cliente, id)))
    },
  }
}

/**
 * A obra existe NESTA empresa?
 *
 * Sem `WHERE tenant_id`: a política já recortou. Obra da empresa vizinha responde
 * **404** por consequência do recorte, não por um `if` — e é a resposta certa,
 * porque a existência de um id que não é seu não é informação a dar.
 */
async function exigirObra(cliente: PoolClient, id: string): Promise<LinhaDeObra> {
  const { rows } = await cliente.query<LinhaDeObra>(
    `SELECT ${COLUNAS} ${DA_OBRA} WHERE w.id = $1`,
    [id],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Obra não encontrada.')
  return linha
}

/**
 * O cliente existe E esta empresa o enxerga?
 *
 * `partner_tenant` está sob `FORCE ROW LEVEL SECURITY` e já vem recortada — a
 * ausência de linha aqui quer dizer "não existe" OU "existe no grupo e esta
 * empresa não tem vínculo", e o contrato manda a MESMA resposta para os dois:
 * **404**. Distinguir contaria à empresa A que a B tem aquele cliente.
 *
 * Não é a FK que faz este trabalho: ela aponta para `partners`, que é do grupo, e
 * aceitaria de bom grado o cliente da vizinha.
 */
async function exigirClienteDaEmpresa(cliente: PoolClient, customerId: string): Promise<void> {
  const { rows } = await cliente.query('SELECT 1 FROM partner_tenant WHERE partner_id = $1', [
    customerId,
  ])
  if (rows[0] === undefined) throw naoEncontrado('Cliente não encontrado nesta empresa.')
}

function conferirCampos(corpo: CorpoDeObra): void {
  const erros: ErroDeCampo[] = []
  if (!corpo.customerId) {
    erros.push({ path: 'customerId', message: 'Informe o cliente da obra.' })
  }
  if (!corpo.description?.trim()) {
    // O `CHECK` da `0027` é a rede embaixo; quem diz QUAL campo falhou é
    // `fields[]`, e sem isto a violação chegaria ao operador como 500.
    erros.push({ path: 'description', message: 'Informe a descrição da obra.' })
  }
  // O contrato declara os obrigatórios como `["null", ...]`: chave presente,
  // valor anulável. Null num obrigatório de NEGÓCIO é 400 com o campo destacado.
  if (corpo.active === null || corpo.active === undefined) {
    erros.push({ path: 'active', message: 'Informe se a obra está ativa.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * Os valores na ORDEM do INSERT. O `UPDATE` reusa a mesma lista cortando os dois
 * primeiros (empresa e cliente) — uma cópia só, para as duas escritas não
 * divergirem no primeiro campo novo.
 */
function valoresDaObra(corpo: CorpoDeObra): unknown[] {
  const endereco = corpo.address ?? null
  return [
    corpo.customerId,
    (corpo.description as string).trim(),
    vazioVira(corpo.workType),
    corpo.active,
    // Endereço INTEIRO, como o contrato declara: `null` apaga tudo, e objeto com
    // um campo a menos apaga aquele campo. Não há atualização parcial — a mesma
    // regra de `PartnerAddress` em parceiros, e a razão é o `PUT` integral.
    vazioVira(endereco?.zipCode),
    vazioVira(endereco?.street),
    vazioVira(endereco?.number),
    vazioVira(endereco?.complement),
    vazioVira(endereco?.district),
    vazioVira(endereco?.city),
    vazioVira(endereco?.state),
  ]
}

/** String em branco vira `null`: `''` guardado é lixo que a tela teria de
 *  distinguir de "sem valor". */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

/**
 * O endereço volta como UM objeto, ou como UM `null` — nunca sete nulos soltos.
 * Sete chaves nulas fariam a tela desenhar o bloco de endereço vazio como se
 * houvesse endereço cadastrado.
 */
function enderecoDoDto(linha: LinhaDeObra): Record<string, unknown> | null {
  const partes = {
    zipCode: linha.address_zip_code,
    street: linha.address_street,
    number: linha.address_number,
    complement: linha.address_complement,
    district: linha.address_district,
    city: linha.address_city,
    state: linha.address_state,
  }
  return Object.values(partes).every((v) => v === null) ? null : partes
}

function paraDto(linha: LinhaDeObra): Record<string, unknown> {
  return {
    id: linha.id,
    customerId: linha.customer_id,
    customerName: linha.customer_name,
    description: linha.description,
    workType: linha.work_type,
    address: enderecoDoDto(linha),
    active: linha.active,
  }
}

/** Recurso que exige empresa e não tem uma na sessão. A borda deixa a LEITURA
 *  passar de propósito — quem decide entre vazio e 409 é o handler. */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}
