/**
 * `/api/catalog-lookups` — as listas de apoio da ORGANIZAÇÃO, numa tabela só
 * (ADR-011): `kind` diz qual das 19 listas, `code` é o código do legado e
 * `name` é o que o combo mostra. Uma tabela por domínio seriam 19 tabelas
 * quase idênticas.
 *
 * Global de propósito, como `employees`: marca e tipo de produto são do grupo,
 * não da empresa. Não há `tenant_id` nem RLS, e nenhuma consulta daqui escreve
 * `WHERE tenant_id` — não há o que recortar.
 *
 * `kind` é parâmetro PRÓPRIO do contrato (`?kind=MARCA`), não `filters`: kind
 * que não existe devolve lista vazia, não 400 — o combo de um cadastro novo
 * pergunta antes de a lista existir, e vazio é a resposta honesta. E o
 * contrato NÃO declara `filters` nesta rota: só `q`, `kind`, `sortBy`,
 * `sortDesc`, `page`, `pageSize` chegam ao `recortar`; o resto não existe.
 *
 * Sem empresa ativa é `{rows:[],total:0}` — semântica de listagem do contrato,
 * que aqui não declara 409. A recusa por pedido malformado (`sortBy` fora da
 * whitelist, `pageSize` acima de 100) vale mesmo sem empresa: o recorte é
 * calculado ANTES de olhar a sessão, senão o mesmo pedido errado responderia
 * 400 numa sessão e 200 vazio na outra.
 *
 * ## A ESCRITA
 *
 * Todo combo do legado tem `+...` (incluir na hora): sem escrita de lookup,
 * cadastrar produto ou cliente novo trava no primeiro combo vazio. A regra dessa
 * escrita está aqui embaixo, em `criarLookup`/`atualizarLookup`, e os handlers
 * `CreateCatalogLookup`/`UpdateCatalogLookup` estão no mapa de `servidor.ts`.
 *
 * `POST /api/catalog-lookups` e `PUT /api/catalog-lookups/{id}` **estão no
 * contrato** desde a `#38`/`cabinet-erp-web#252`, e as duas rotas existem. A
 * regra continua fora do handler, onde nasceu por necessidade — ela entrou antes
 * da rota e precisava ser exercitável sem ela —, e fica: é o que permite a
 * `tests/lookups-escrita.test.ts` medir vocabulário, normalização e conflito sem
 * montar servidor para cada caso.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  type ErroHttp,
  naoEncontrado,
  semEmpresaAtiva,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * A whitelist de `sortBy` — os campos do DTO, que são os nomes que viajam.
 * `sort_order` existe na tabela (a ordem dos combos do legado) mas NÃO entra:
 * o contrato não o expõe no `CatalogLookupDto`, e whitelist é do que o front
 * pode pedir, não do que a tabela tem.
 */
export const CAMPOS: MapaDeCampos = {
  kind: { coluna: 'kind', variante: 'text' },
  name: { coluna: 'name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

/** O combo procura pelo que mostra. `code` é do legado, não da tela. */
const BUSCA_EM = ['name'] as const

type LinhaDeLookup = {
  id: string
  kind: string
  name: string
  active: boolean
}

export function rotasDeLookups(): Record<string, RouteHandlerMethod> {
  return {
    ListCatalogLookups: async (req, reply) => {
      const pedido = req.query as PedidoDeLista & { kind?: string }
      const recorte = recortar(pedido, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
        // `kind` entra como condição fixa porque é parâmetro de primeiro nível
        // do contrato, não filtro do vocabulário `filters` — e por AQUI, com
        // bind, nunca interpolado.
        fixas: (p) => (pedido.kind ? [`kind = ${p.proximo(pedido.kind)}`] : []),
      })
      // Sem empresa ativa a listagem devolve vazio — ver o cabeçalho. Nem
      // conexão é aberta: a borda deixou passar de propósito.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDeLookup & { total: string }>(
        `SELECT count(*) OVER () AS total, id, kind, name, active
           FROM catalog_lookups
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows,
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },

    /**
     * O `+...` do combo. Papel mínimo é `operator-full` (matriz de
     * `classificacao.ts`): lista de apoio é do GRUPO — `catalog_lookups` não tem
     * `tenant_id` nem RLS —, e o erro de quem inclui reaparece na tela de todas
     * as empresas. É o mesmo critério de produto e variante.
     *
     * Esta linha valeu `admin` até 2026-08-20, e não por decisão: ela nasceu
     * fechada quando não havia escrita no contrato, e ninguém a abriu quando a
     * escrita chegou. A issue #66 é onde isso foi medido e decidido.
     */
    CreateCatalogLookup: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      return reply.code(201).send(await criarLookup(cliente, req.body as CorpoDeLookup))
    },

    UpdateCatalogLookup: async (req, reply) => {
      const cliente = exigirCliente(req.db)
      const { id } = req.params as { id: string }
      return reply.send(await atualizarLookup(cliente, id, req.body as CorpoDeLookup))
    },
  }
}

/**
 * As listas que a escrita aceita — e por que o vocabulário é DAQUI.
 *
 * `CatalogLookupDto.kind` é `string` livre no contrato, sem enum nenhum. Na
 * LEITURA isso é de propósito: kind desconhecido devolve vazio, porque o combo
 * de um cadastro novo pergunta antes de a lista existir. Na ESCRITA, texto livre
 * seria a tabela virando depósito — um `+...` com o kind digitado errado cria uma
 * lista paralela que nenhuma tela lê, e ninguém descobre, porque a leitura
 * daquele kind errado continua respondendo 200 vazio para sempre.
 *
 * Então o vocabulário mora no MÓDULO, como a matriz de papéis mora na borda: é
 * decisão de servidor sobre o que ele aceita gravar, não assunto do contrato do
 * front. Os sete primeiros são os que o contrato já cita nas descrições dos DTOs
 * (`kind \`MARCA\``, `kind \`SETOR\``, ...); os três seguintes entram com a fase 1
 * do comparativo do legado e o último com o ciclo pós-entrega, pela ADR-011 —
 * kind novo é linha nesta lista, nunca tabela nova.
 */
export const KINDS = [
  'AMBIENTE',
  'CARGO',
  'FABRICA',
  'MARCA',
  'SETOR',
  'TIPO_PECA',
  'TIPO_PRODUTO',
  // Fase 1 dos Cadastros: `categoriacliente`, `orgaoregistro` (CREA/CAU/CFT) e
  // `categoriaprofissionaisexterno` no legado.
  'CATEGORIA_CLIENTE',
  'ORGAO_REGISTRO',
  'CATEGORIA_PROFISSIONAL',
  // G11 (issue #117), vol. 01 do comparativo — as três listas do cadastro de
  // PEÇA que faltavam ao lado de `TIPO_PECA`, que já estava aqui. As colunas que
  // as consomem (`products.line_type_id`/`classification_id`/`designer_id`) são
  // da `0052`.
  //
  // **Este pedaço do G11 não espera a faixa de contrato do web, e é por desenho:**
  // `CatalogLookupDto.kind` é `string` livre (ADR-011), então kind novo é LINHA
  // nesta constante, nunca schema novo. É a única porta do sistema que aceita
  // recurso novo sem PR no front — e a razão de a leitura de kind desconhecido
  // ser 200 vazio em vez de 400.
  'TIPO_LINHA',
  'CLASSIFICACAO',
  'DESIGNER',
  // O motivo do CANCELAMENTO de documento de venda (G13) — o `Mod_codigo` que o
  // legado gravava junto de `ven_situacao='C'`. Entra por linha aqui, e não por
  // PR no contrato, exatamente pela ADR-011: `kind` é vocabulário do servidor.
  // É esta lista que faz `POST .../cancel` distinguir motivo de MARCA — sem a
  // linha, o kind não existiria para gravar e o cancelamento motivado seria
  // impossível de cadastrar pela tela.
  'MOTIVO_CANCELAMENTO',
  // G5, ciclo pós-entrega: por que a peça voltou. Entra ANTES do resto da
  // devolução de propósito, e é a única parte dela que cabe hoje — `kind` é
  // `string` livre no contrato e lista de apoio é dado da INSTALAÇÃO, então o
  // motivo não precisa de PR no front (ADR-011). O documento de devolução, o
  // deságio e o crédito do cliente NÃO entram: o contrato não tem rota nem URN
  // para nenhum dos três, e o status que a devolução mexeria é o que o G4 ainda
  // não publicou. Medido na issue #116.
  'MOTIVO_DEVOLUCAO',
  // A coluna `Operação` da grade de regra fiscal do legado (venda, devolução,
  // transferência, bonificação, remessa…). Entra como LOOKUP e não como CHECK
  // com lista fechada em `tax_rules` por dois motivos: a transcrição mostra o
  // campo como combo e não enumera os valores, então fechar a lista aqui seria
  // adivinhar; e o vocabulário fiscal é exatamente o que muda quando o contador
  // entrar, e lookup é a porta que aceita valor novo sem PR de contrato no
  // front. A semente de DEV traz quatro valores provisórios para o combo não
  // abrir vazio; nenhum deles é decisão fiscal, e nenhuma ALÍQUOTA é semeada em
  // lugar nenhum — essa parte é do contador (pergunta #5 do hub, em aberto).
  'OPERACAO_FISCAL',
  // G7, tesouraria (`0065`): a conta contábil que classifica o lançamento de
  // caixa. Entra como kind, e é dívida DECLARADA — não a forma final.
  //
  // **O motivo não é que o plano de contas não exista.** Ele existe, por empresa
  // e em árvore, em `chart_of_accounts` (`0070`, do G6). O que impede apontar
  // para lá é a ORDEM: migração roda por número, e a `0065` roda ANTES da
  // `0070` — num banco onde aquela tabela ainda não foi criada. Migração não
  // referencia o futuro.
  //
  // Sai numa migração POSTERIOR à `0070`, que repointa
  // `cash_movements.chart_account_id` e apaga esta linha.
  //
  // Repare que `CENTRO_CUSTO` NÃO está aqui, e a ausência é a decisão: a `0058`
  // trouxe `cost_centers` — número MENOR que o desta migração —, então o outro
  // lado da classificação já nasce com FK composta de verdade.
  'PLANO_CONTA',
  // G1 (api#161): o GRUPO DE PRODUTO, e ele é o caso em que a ausência de uma
  // linha aqui deixou uma feature inteira inalcançável — não um combo a menos.
  //
  // O contrato publicou `PaymentTermDto.groupAdjustments` (web#329) e a `0080`
  // criou a tabela do ajuste por grupo na condição de pagamento. Os dois
  // apontam para `catalog_lookups` de kind `GRUPO_PRODUTO`, e
  // `gruposDeProdutoValidos` exige a linha ATIVA antes de gravar. Só que o kind
  // estava FORA deste vocabulário: `criarLookup` recusava com 400, então
  // nenhuma linha desse kind podia nascer pela tela e todo `productGroupId`
  // vindo do front era 400 num campo que o combo preencheu. O mesmo vale para
  // `QuoteGroupDiscountDto`, `OrderGroupDiscountDto` e `SupplierGroupMinimumDto`,
  // que já penduravam nele — e é por isso que os testes de compras e de
  // pagamento escreviam o lookup por `INSERT` direto: era a única forma.
  //
  // **Medido antes de portar**, que é o que separa campo em uso de flag que
  // ninguém liga: `GrupoProduto` tem 12 linhas na `bdprincipal` e ONZE tabelas
  // com FK para ela — `VendaDesconto`, `FornecedorGrupProd`,
  // `Forma_PagamentoGrupProd` (169 linhas), `TipoPeca`, `MetaVendaGrupProd`,
  // `IndicacaoGrupProd`, `Reserva_tecnica_GrupoProd` e as três de comissão.
  //
  // Entra por linha e não por PR no front pela ADR-011, como os outros: `kind` é
  // `string` livre no contrato, e nenhum schema muda por causa disto.
  //
  // **Divergência declarada:** no legado `GrupoProduto` tem `Emp_codigo`, e aqui
  // `catalog_lookups` é da ORGANIZAÇÃO — sem `tenant_id`, sem RLS. É a mesma
  // decisão que já vale para os 17 kinds acima, e a consequência é real: o grupo
  // que uma empresa cadastra aparece no combo de todas. Recortar por empresa
  // seria mudar a tabela, não este vocabulário.
  //
  // A semente de DEV traz QUATRO nomes do domínio, e não os 12 do legado: só a
  // contagem deles está neste repositório, os nomes não. Ver `semear-dev.ts`,
  // onde a mesma escolha já vale para os outros kinds.
  'GRUPO_PRODUTO',
] as const

export type Kind = (typeof KINDS)[number]

/** O corpo das duas escritas. `kind` só é lido na criação — ver `atualizarLookup`. */
export type CorpoDeLookup = {
  kind?: string | null
  name?: string | null
  active?: boolean | null
}

/**
 * A REGRA da escrita, fora do handler de propósito.
 *
 * Ela nasceu aqui porque entrou ANTES da rota: sem caminho no contrato, o glue
 * não registrava nada e o handler era inalcançável — regra dentro dele não seria
 * exercitável. A rota existe desde a `#38`, e a regra fica onde está: é ela que
 * carrega o risco (vocabulário, normalização, conflito de nome), e
 * `tests/lookups-escrita.test.ts` bate aqui contra Postgres de verdade, sem
 * montar servidor por caso.
 */
export async function criarLookup(
  cliente: PoolClient,
  corpo: CorpoDeLookup,
): Promise<Record<string, unknown>> {
  const kind = (corpo.kind ?? '').trim()
  const nome = (corpo.name ?? '').trim()
  const erros: ErroDeCampo[] = []
  if (!kind) {
    erros.push({ path: 'kind', message: 'Informe a lista.' })
  } else if (!ehKind(kind)) {
    erros.push({ path: 'kind', message: `Lista desconhecida. Use uma de: ${KINDS.join(', ')}.` })
  }
  conferirNomeEAtivo(nome, corpo, erros)
  if (erros.length > 0) throw camposInvalidos(erros)

  await conferirNomeLivre(cliente, kind, nome, corpo.active === true, null)

  const { rows } = await comConflitoDeNome(nome, () =>
    // `code` fica NULO: é o código do LEGADO, e quem inclui pelo combo não tem
    // um. A `0022` derrubou o `NOT NULL` — ver lá por que não há default.
    cliente.query<LinhaDeLookup>(
      `INSERT INTO catalog_lookups (kind, name, active)
       VALUES ($1, $2, $3) RETURNING id, kind, name, active`,
      [kind, nome, corpo.active],
    ),
  )
  return paraDto(obrigatoria(rows[0]))
}

/**
 * `PUT` substitui o registro inteiro — mas `kind` NÃO se move.
 *
 * A opção existe DENTRO de uma lista: mudar o kind de "Müller" de `MARCA` para
 * `SETOR` não é editar um campo, é mudar o significado de toda referência que já
 * aponta para aquele id — o produto continuaria com `brand_id` de uma linha que
 * agora é setor, e a tela mostraria a marca em branco sem explicar por quê. Quem
 * errou a lista apaga (desativa) e inclui na certa.
 *
 * `kind` ausente no corpo é aceito de propósito: o contrato declara `{ name,
 * active }` no `PUT`, e o front não tem por que mandá-lo. Recusar a ausência
 * quebraria o cliente que segue o contrato à risca.
 */
export async function atualizarLookup(
  cliente: PoolClient,
  id: string,
  corpo: CorpoDeLookup,
): Promise<Record<string, unknown>> {
  const atual = await lookupPorId(cliente, id)
  const nome = (corpo.name ?? '').trim()
  const erros: ErroDeCampo[] = []
  const kindPedido = (corpo.kind ?? '').trim()
  if (kindPedido && kindPedido !== atual.kind) {
    erros.push({
      path: 'kind',
      message: 'A lista de uma opção não muda. Desative esta e inclua na lista certa.',
    })
  }
  conferirNomeEAtivo(nome, corpo, erros)
  if (erros.length > 0) throw camposInvalidos(erros)

  await conferirNomeLivre(cliente, atual.kind, nome, corpo.active === true, id)

  const { rows } = await comConflitoDeNome(nome, () =>
    cliente.query<LinhaDeLookup>(
      `UPDATE catalog_lookups SET name = $2, active = $3, updated_at = now()
        WHERE id = $1 RETURNING id, kind, name, active`,
      [id, nome, corpo.active],
    ),
  )
  return paraDto(obrigatoria(rows[0]))
}

function ehKind(valor: string): valor is Kind {
  return (KINDS as readonly string[]).includes(valor)
}

/** Nome e `active` são obrigatórios de NEGÓCIO nas duas escritas. */
function conferirNomeEAtivo(nome: string, corpo: CorpoDeLookup, erros: ErroDeCampo[]): void {
  if (!nome) {
    erros.push({ path: 'name', message: 'Informe o nome.' })
  }
  // O contrato declara os obrigatórios como `["null", ...]`: chave presente,
  // valor anulável. Null aqui é 400 com o campo destacado, e não o 500 da
  // violação de `NOT NULL` — a mesma escolha de `conferirProduto`.
  if (corpo.active === null || corpo.active === undefined) {
    erros.push({ path: 'active', message: 'Informe se a opção está ativa.' })
  }
}

async function lookupPorId(cliente: PoolClient, id: string): Promise<LinhaDeLookup> {
  const { rows } = await cliente.query<LinhaDeLookup>(
    'SELECT id, kind, name, active FROM catalog_lookups WHERE id = $1',
    [id],
  )
  const linha = rows[0]
  if (linha === undefined) throw naoEncontrado('Opção de lista não encontrada.')
  return linha
}

/**
 * O nome já está em uso NESTA lista?
 *
 * Espelha `uq_catalog_lookups_kind_nome` da `0022`, cláusula por cláusula:
 * mesma normalização (`sem_acento`, que é também a da busca `q`) e mesmo
 * recorte por `active`. Desativada não barra nome — é histórico, e o pedido
 * antigo continua apontando para ela.
 *
 * **O índice é a verdade; isto aqui é a MENSAGEM.** Duas inclusões simultâneas
 * do mesmo "Alumini" passam as duas por este `SELECT` antes de qualquer uma
 * gravar — quem perde a corrida esbarra no índice, e `comConflitoDeNome`
 * transforma o `23505` no mesmo 409 que sairia daqui.
 */
async function conferirNomeLivre(
  cliente: PoolClient,
  kind: string,
  nome: string,
  ativo: boolean,
  ignorandoId: string | null,
): Promise<void> {
  // Linha que vai nascer/ficar inativa não disputa nome com ninguém — é o que o
  // `WHERE active` do índice diz, e conferir mais aqui seria uma segunda regra.
  if (!ativo) return
  const { rows } = await cliente.query(
    `SELECT 1 FROM catalog_lookups
      WHERE kind = $1 AND sem_acento(name) = sem_acento($2) AND active
        AND ($3::uuid IS NULL OR id <> $3)`,
    [kind, nome, ignorandoId],
  )
  if (rows[0] !== undefined) throw conflitoDeNome(nome)
}

/**
 * Sem membro de extensão: o contrato só declara `fields` e `existingPartnerId`, e
 * o serializador do Fastify apaga em silêncio qualquer outro — um `existingId`
 * sairia daqui e não chegaria à tela.
 */
function conflitoDeNome(nome: string): ErroHttp {
  return conflito(`Já existe "${nome}" nesta lista.`)
}

/** O `23505` do índice parcial vira o MESMO 409 do `SELECT` que perdeu a corrida. */
async function comConflitoDeNome<T>(nome: string, executar: () => Promise<T>): Promise<T> {
  try {
    return await executar()
  } catch (erro) {
    const pg = erro as { code?: string; constraint?: string }
    if (pg?.code === '23505' && pg.constraint === 'uq_catalog_lookups_kind_nome') {
      throw conflitoDeNome(nome)
    }
    throw erro
  }
}

function obrigatoria(linha: LinhaDeLookup | undefined): LinhaDeLookup {
  if (linha === undefined) throw naoEncontrado('Opção de lista não encontrada.')
  return linha
}

function paraDto(linha: LinhaDeLookup): Record<string, unknown> {
  return { id: linha.id, kind: linha.kind, name: linha.name, active: linha.active }
}

/**
 * Estreitamento de tipo, não política: a borda já recusou com **409** toda
 * escrita sem empresa ativa, antes de o handler existir. O `undefined` que
 * sobrou é do TypeScript, e cair aqui seria defeito da borda, não pedido ruim.
 */
function exigirCliente(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}
