/**
 * As PESSOAS dentro do parceiro — `partner_contacts`, das migrações `0025` e `0028`.
 *
 * `partners` guarda os telefones do PARCEIRO desde a `0021`. O que falta, e o
 * legado tem numa tabela à parte, são as pessoas: o comprador, a esposa que
 * decide, o arquiteto da obra — cada uma com telefone, e-mail e vínculo próprios.
 * Com uma linha só, quem opera escolhe um contato e escreve o resto na
 * observação; dois meses depois ninguém sabe para quem ligar.
 *
 * ## Sub-recurso, e o que isso mudou em relação à `0025`
 *
 * A `0025` entrou ANTES do contrato (issue #43, entrada "por baixo") e apostou
 * que a sub-lista viria como `contacts[]` dentro do `PartnerDto`. Ela veio como
 * SUB-RECURSO — `/api/partners/{partnerId}/contacts`, a mesma forma das variantes
 * de produto —, e a razão está escrita no contrato: o `PUT` de parceiro é
 * INTEGRAL, e coleção dentro dele obrigaria toda tela a devolver as N linhas que
 * não mostra; a primeira leitura velha venceria e apagaria o contato que outra
 * tela acabou de incluir.
 *
 * Três decisões da `0025` caíram com isso, e nenhuma foi portada:
 *
 * 1. **Substituir a lista inteira virou escrever UM contato.** `substituirContatos`
 *    apagava e regravava, o que só faz sentido quando a lista chega inteira. Com
 *    `POST` de um e `PUT .../{contactId}`, o id passou a ser REFERÊNCIA — é o dia
 *    que aquele arquivo previu, e o método mudou como ele mandou.
 * 2. **A ordem deixou de vir do cliente.** Lá era a posição no array; aqui não há
 *    array, e o contrato não publica `sortOrder`. Quem atribui é o SERVIDOR, no
 *    fim da lista, e a tela reordena quando o contrato der como.
 * 3. **O caminho do erro perdeu o índice.** Era `contacts.1.name` porque o corpo
 *    trazia N contatos; agora traz um, e o campo é `name`.
 *
 * ## A camada
 *
 * Tabela da ORGANIZAÇÃO — sem `tenant_id`, sem RLS, como `partners`. Nenhuma
 * consulta daqui escreve `WHERE tenant_id`: não há o que recortar. Quem decide se
 * ESTA empresa enxerga o parceiro é `partner_tenant`, e a pergunta é feita ANTES
 * de qualquer chamada a este arquivo (`visivelNaEmpresa`, em `consulta.ts`) — sem
 * ela, `/api/partners/{id-da-vizinha}/contacts` leria o contato de quem não é seu.
 *
 * ## O que a tabela tem e o contrato não publica
 *
 * `notes` existe desde a `0025` e o contrato não a declara. Não é escrita nem
 * lida aqui: o serializador do Fastify apaga em silêncio o que não está no
 * schema, então devolvê-la seria código descartado na saída. A coluna fica —
 * `DROP COLUMN` destrói o que já foi gravado, e mantê-la custa zero. Vira campo
 * do DTO no dia em que o contrato publicar, por PR no `cabinet-erp-web`.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/** O que o cliente manda por contato — `PartnerContactWriteRequest`. */
export type CorpoDeContato = {
  name?: string | null
  role?: string | null
  phone?: string | null
  mobilePhone?: string | null
  fax?: string | null
  email?: string | null
  active?: boolean | null
}

/**
 * A whitelist de `sortBy`, e ela é onde o nome do CONTRATO encontra o nome da
 * COLUNA.
 *
 * O contrato declara `name`, `role`, `active` — está escrito na descrição do
 * parâmetro. A chave é o nome que viaja; `coluna` é o nosso. `role` mapeia para
 * `relationship`. A `0028` preservou esse nome porque, naquele momento, `role`
 * também nomeava o papel de autorização no vínculo. Desde a `0054`, essa
 * identidade é `employee_company.role_id`; o nome físico histórico do contato
 * continua `relationship`.
 *
 * `sort_order` não entra, como em `catalog_lookups`: whitelist é do que o front
 * pode pedir, não do que a tabela tem.
 */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 'name', variante: 'text' },
  role: { coluna: 'relationship', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

/**
 * Onde o `q` procura: o que a grade MOSTRA e serve para achar gente — o nome, o
 * vínculo e o e-mail. Telefone fica de fora porque a busca é sem acento e sem
 * máscara, e "3200" acharia meio cadastro sem ajudar ninguém.
 */
const BUSCA_EM = ['name', 'relationship', 'email'] as const

const COLUNAS = 'id, name, relationship, phone, mobile_phone, fax, email, active'

type LinhaDeContato = {
  id: string
  name: string
  relationship: string | null
  phone: string | null
  mobile_phone: string | null
  fax: string | null
  email: string | null
  active: boolean
}

/**
 * A grade do parceiro, paginada como toda listagem do contrato.
 *
 * `partner_id` entra por `fixas`, com valor LIGADO — nunca interpolado. É o mesmo
 * lugar em que `catalog-lookups` põe o `kind`: condição que não vem do
 * vocabulário de `filters` mas recorta a consulta.
 *
 * **Sem `sortBy`, a grade sai na ordem em que foi montada** (`sort_order`), não em
 * ordem alfabética. Foi um caso de teste que decidiu isto: com `ordemPadrao:
 * 'name'` os três contatos incluídos como Zulmira, Mauro, Ana voltavam Ana,
 * Mauro, Zulmira — a coluna `sort_order` continuava sendo escrita e nunca era
 * lida, e o operador que inclui "o comprador primeiro" perdia a sequência sem
 * aviso.
 *
 * `sort_order` NÃO entra na whitelist para isso: whitelist é o que o contrato
 * publica em `sortBy` (`name`, `role`, `active`), e acrescentar um quarto nome
 * faria a tela poder pedir o que o contrato diz não existir. O preço, declarado:
 * **quem ordenar por nome não tem como pedir a ordem da grade de volta** a não
 * ser recarregando sem `sortBy`. Some no dia em que o contrato publicar a
 * reordenação.
 *
 * O desempate é `name` e não só `sort_order`: o legado tem linhas com a ordem
 * repetida (lá a coluna nem sempre foi preenchida), e sem desempate ESTÁVEL a
 * lista troca de ordem entre dois `GET` do mesmo parceiro.
 */
export async function listarContatos(
  cliente: PoolClient,
  parceiroId: string,
  pedido: PedidoDeLista,
): Promise<{ linhas: Record<string, unknown>[]; total: number }> {
  const recorte = recortar(pedido, {
    campos: CAMPOS,
    buscaEm: BUSCA_EM,
    ordemPadrao: 'name',
    fixas: (p) => [`partner_id = ${p.proximo(parceiroId)}`],
  })

  const limite = `$${recorte.valores.length + 1}`
  const deslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDeContato & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS}
       FROM partner_contacts
      WHERE ${recorte.onde}
      ORDER BY ${ordemDaGrade(pedido, recorte.ordem)}
      LIMIT ${limite} OFFSET ${deslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows.map(paraDto), total: Number(rows[0]?.total ?? 0) }
}

/**
 * O `ORDER BY` da grade: o do pedido quando ele existe, o da montagem quando não.
 *
 * `recortar` já recusou `sortBy` fora da whitelist antes de chegar aqui — o que
 * ele não sabe é que esta lista tem uma ordem PRÓPRIA, que não é campo do DTO.
 * Por isso a escolha é feita aqui e não no `ordemPadrao`: `ordemPadrao` tem de
 * ser uma chave da whitelist, e `sort_order` não é uma.
 */
function ordemDaGrade(pedido: PedidoDeLista, ordemPedida: string): string {
  return pedido.sortBy ? `${ordemPedida}, sort_order, name` : 'sort_order, name'
}

/**
 * Um contato novo, no fim da grade.
 *
 * A ordem é do SERVIDOR: `max(sort_order) + 1` dentro do parceiro. O contrato não
 * publica `sortOrder`, então não há de onde o cliente mandá-la — e inventar um
 * default fixo faria todo contato novo nascer empatado com o primeiro, que é
 * exatamente o empate que a leitura precisa desempatar.
 *
 * `COALESCE(max(...), -1) + 1` numa subconsulta, e não duas idas ao banco: entre
 * um `SELECT max` e o `INSERT` cabe outra inclusão do mesmo parceiro, e as duas
 * nasceriam com o mesmo número. Dentro do `INSERT` a leitura é da mesma
 * instrução.
 */
export async function criarContato(
  cliente: PoolClient,
  parceiroId: string,
  corpo: CorpoDeContato,
): Promise<Record<string, unknown>> {
  conferirContato(corpo)
  const { rows } = await cliente.query<LinhaDeContato>(
    `INSERT INTO partner_contacts
       (partner_id, name, relationship, phone, mobile_phone, fax, email, active, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
             (SELECT COALESCE(max(sort_order), -1) + 1
                FROM partner_contacts WHERE partner_id = $1))
     RETURNING ${COLUNAS}`,
    [parceiroId, ...valoresDoContato(corpo)],
  )
  return paraDto(rows[0] as LinhaDeContato)
}

/**
 * Altera UM contato. `null` quando ele não existe OU é de outro parceiro.
 *
 * `WHERE id = $1 AND partner_id = $2` é a parte que carrega risco: sem o
 * `partner_id`, `PUT /api/partners/A/contacts/{id-do-contato-do-B}` gravaria — e o
 * caminho, que é o que a tela usa para saber de quem é a grade, viraria enfeite.
 * A tabela é da ORGANIZAÇÃO e não tem política para recusar isso; quem recusa é
 * esta condição.
 *
 * `sort_order` fica de fora do `SET` de propósito: o `PUT` substitui o contato,
 * não a posição dele, e o contrato não publica a ordem. Reescrevê-la aqui com um
 * default jogaria o contato editado para o começo da grade.
 */
export async function atualizarContato(
  cliente: PoolClient,
  parceiroId: string,
  contatoId: string,
  corpo: CorpoDeContato,
): Promise<Record<string, unknown> | null> {
  conferirContato(corpo)
  const { rows } = await cliente.query<LinhaDeContato>(
    `UPDATE partner_contacts
        SET name = $3, relationship = $4, phone = $5, mobile_phone = $6,
            fax = $7, email = $8, active = $9, updated_at = now()
      WHERE partner_id = $1 AND id = $2
      RETURNING ${COLUNAS}`,
    [parceiroId, contatoId, ...valoresDoContato(corpo)],
  )
  return rows[0] === undefined ? null : paraDto(rows[0])
}

/**
 * O nome é o único obrigatório, e é obrigatório por um motivo prático: contato
 * sem nome é linha que a tela mostra em branco e ninguém sabe apagar. Telefone,
 * e-mail e vínculo faltando são normais — o legado tem contato de que só se sabe
 * o nome e o celular.
 *
 * O schema do contrato já exige `name` e `active`, então string vazia é o que
 * sobra para este handler recusar: `''` passa por `type: string` e chega aqui.
 */
function conferirContato(corpo: CorpoDeContato): void {
  const erros: ErroDeCampo[] = []
  if (!corpo.name?.trim()) {
    erros.push({ path: 'name', message: 'Informe o nome do contato.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * Os SETE campos do contato, e só eles.
 *
 * Sem o `partner_id` na lista de propósito: os dois SQLs o posicionam diferente
 * (o `INSERT` o quer primeiro, o `UPDATE` o quer junto do `id`), e devolvê-lo
 * daqui obrigaria um deles a fatiar o array — que é a costura posicional que este
 * módulo existe para não ter.
 */
function valoresDoContato(corpo: CorpoDeContato): unknown[] {
  return [
    (corpo.name as string).trim(),
    vazioVira(corpo.role),
    vazioVira(corpo.phone),
    vazioVira(corpo.mobilePhone),
    vazioVira(corpo.fax),
    vazioVira(corpo.email),
    // Ausente é ATIVO: contato que acabou de ser digitado na tela é contato em
    // uso. O contrato põe `active` em `required`, então o ausente aqui é o
    // caminho que o schema já não deixa passar — vale como rede, não como regra.
    corpo.active ?? true,
  ]
}

/** String em branco vira `null` — o mesmo motivo do resto do módulo: `''`
 *  guardado é lixo que a tela teria de distinguir de "sem valor". */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

/** `relationship` sai como `role`, que é o nome do contrato. Ver `CAMPOS`. */
function paraDto(linha: LinhaDeContato): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    role: linha.relationship,
    phone: linha.phone,
    mobilePhone: linha.mobile_phone,
    fax: linha.fax,
    email: linha.email,
    active: linha.active,
  }
}
