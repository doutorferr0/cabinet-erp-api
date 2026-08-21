/**
 * O SQL de parceiros — os dois níveis num `PartnerDto` só.
 *
 * Toda leitura parte de `partner_tenant` e junta `partners`: o que a listagem
 * mostra é quem tem VÍNCULO com a empresa ativa, não o cadastro do grupo inteiro.
 * Nenhuma consulta escreve `WHERE tenant_id` — quem recorta é a política, sobre a
 * empresa que a borda declarou na transação deste request.
 *
 * `LEFT JOIN partners pai` existe por causa de `parentName`: o contrato manda o
 * par `id`+`name` junto para a tela mostrar o vínculo sem uma segunda consulta.
 * O pai é do CADASTRO (nível organização), então ele aparece mesmo quando não tem
 * vínculo com esta empresa — é o nome de quem o profissional atende, não um
 * registro que esta empresa opera.
 *
 * `cat` e `esp` são o mesmo padrão para `categoryName` e `specifierName`. Os três
 * JOINs são `LEFT` e batem na PK do outro lado: o par `id`+`name` é sempre nulo
 * junto, e a linha do parceiro não some porque a categoria foi desativada.
 *
 * `founded_on` e `birth_date` saem com `::text`, como `hired_at` faz na ficha do
 * colaborador: o driver entrega `date` como `Date` do JS à meia-noite LOCAL, e
 * `JSON.stringify` sobre ela dá `1979-11-03T15:00:00.000Z` para um nascimento em
 * `1979-11-04` lido de Tóquio — o dia anterior. O contrato declara `format: date`
 * nas duas, e `date::text` no Postgres já é `YYYY-MM-DD`.
 *
 * Duas correções de fato, MEDIDAS no bloco 3 (`tests/parceiros.test.ts`, caso
 * "`birthDate` volta como `YYYY-MM-DD`"), porque o texto que estava aqui errava
 * as duas: o deslocamento é a LESTE de Greenwich (fuso positivo), não a oeste; e
 * **o serializador do Fastify já protege sozinho** — sem o `::text` a resposta
 * sai certa tanto em `-03` quanto em `TZ=Asia/Tokyo`, porque `fast-json-stringify`
 * formata a `Date` por componentes locais. O `::text` continua, e o motivo real é
 * mais estreito do que se dizia: ele tira a `Date` do caminho antes que qualquer
 * consumidor que NÃO passe pelo schema (um log, um `JSON.stringify` de
 * diagnóstico) perca o dia.
 *
 * As duas datas são coisas diferentes e continuam separadas: `founded_on` é a
 * fundação da EMPRESA onde a pessoa trabalha (bloco 2), `birth_date` é o
 * nascimento da PESSOA (bloco 3). O mesmo cadastro pode ter as duas.
 *
 * `esp` é um segundo `LEFT JOIN partners`, ao lado de `pai`, e isso é de
 * propósito: `parent_id` é a hierarquia do cadastro (escritório ↔ profissional
 * dele) e `specifier_id` é quem INDICOU o cliente. Um cliente sem pai pode ter
 * especificador, e colapsar os dois pagaria comissão de indicação a um escritório
 * que nunca especificou nada.
 */

import type { PoolClient } from 'pg'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * O `kind` de `catalog_lookups` que `categoryId` aceita — o contrato o nomeia na
 * descrição do campo (`CATEGORIA_CLIENTE`).
 *
 * A FK da `0023` só garante que o uuid existe na tabela; ela não sabe distinguir
 * uma categoria de uma MARCA. Sem esta conferência, mandar o id de uma marca em
 * `categoryId` gravaria sem erro e a ficha exibiria "Tramontina" como categoria
 * do cliente. Mesma dívida herdada de `product_type_id`/`brand_id` na `0001`, e
 * mesma resposta que a ficha do colaborador já dá em `sectorId`/`jobTitleId`.
 */
export const KIND_DA_CATEGORIA = 'CATEGORIA_CLIENTE'

export const PAPEIS = ['customer', 'supplier', 'professional'] as const
export type Papel = (typeof PAPEIS)[number]

const COLUNA_DO_PAPEL: Record<Papel, string> = {
  customer: 'p.is_customer',
  supplier: 'p.is_supplier',
  professional: 'p.is_professional',
}

/**
 * A whitelist que o contrato publica para `/api/partners` — a MESMA para `sortBy`
 * e para `filters`.
 *
 * `paymentTerms`, `email` e `registrationActive` ficam de fora de propósito: o
 * front não oferece coluna ordenável por eles, e publicar aqui o que o contrato
 * não declara faria a tela chutar.
 *
 * Os telefones e o endereço também ficam de fora, e pela MESMA razão: o contrato
 * não os publica na whitelist. `address` é objeto no DTO, e `sortBy=address.city`
 * não é nome que esta lista saiba resolver; publicar um `addressCity` plano só
 * para ordenar daria dois nomes para o mesmo dado. Entra quando a tela pedir a
 * coluna — junto com o índice, que hoje seria custo de escrita sem leitor.
 *
 * Os dezoito do bloco 2 (cobrança, comercial e os quatro campos da empregadora)
 * ficam de fora pela mesma razão — e `billingAddress`/`businessAddress` são
 * OBJETO no DTO, então `sortBy=billingAddress.city` nem seria nome que esta lista
 * saiba resolver.
 *
 * Os seis campos da fase 1 (IE, IE de produtor rural, categoria, especificador,
 * observação e as duas redes) ficam de fora pela MESMA razão, e ela está escrita
 * na descrição de cada um no contrato: publicar o dado não é publicar a consulta.
 * `categoryId` seria o mais tentador — é combo, e combo pede filtro —, mas filtrar
 * por ele pede índice, e índice para consulta que o contrato não declara é custo
 * de escrita sem leitor. Entra quando a tela pedir a coluna.
 *
 * `parentId` entrou pela hierarquia pai/filho, e é por ele — via `filters` — que
 * a tela do pai pede os filhos. Um `GET /api/partners/{id}/children` seria uma
 * segunda forma de perguntar a mesma coisa, com paginação e filtro próprios para
 * manter.
 */
export const CAMPOS: MapaDeCampos = {
  code: { coluna: 'pt.code', variante: 'text' },
  legalName: { coluna: 'p.legal_name', variante: 'text' },
  tradeName: { coluna: 'p.trade_name', variante: 'text' },
  document: { coluna: 'p.document', variante: 'text' },
  active: { coluna: 'pt.active', variante: 'boolean' },
  parentId: { coluna: 'p.parent_id', variante: 'uuid' },
}

/** Onde o `q` procura. Documento entra sem máscara, que é como o dado é guardado. */
const BUSCA_EM = ['pt.code', 'p.legal_name', 'p.trade_name', 'p.document'] as const

const COLUNAS = `p.id, pt.code, p.legal_name, p.trade_name, p.document, p.email,
       p.is_customer, p.is_supplier, p.is_professional,
       pt.payment_terms, pt.active, p.active AS registration_active,
       p.registration,
       p.payout_bank_number, p.payout_bank_name,
       p.payout_branch_number, p.payout_account_number,
       p.mobile_phone, p.business_phone, p.home_phone, p.fax,
       p.address_zip_code, p.address_street, p.address_number, p.address_complement,
       p.address_district, p.address_city, p.address_state,
       p.state_registration, p.rural_producer_registration,
       p.category_id, cat.name AS category_name,
       p.specifier_id, esp.legal_name AS specifier_name,
       p.notes, p.facebook, p.instagram,
       p.billing_address_zip_code, p.billing_address_street, p.billing_address_number,
       p.billing_address_complement, p.billing_address_district, p.billing_address_city,
       p.billing_address_state,
       p.business_address_zip_code, p.business_address_street, p.business_address_number,
       p.business_address_complement, p.business_address_district, p.business_address_city,
       p.business_address_state,
       p.business_name, p.business_role, p.business_document,
       p.founded_on::text AS founded_on,
       p.person_type, p.identity_document, p.identity_issuer, p.identity_issuer_state,
       p.gender, p.birth_date::text AS birth_date,
       p.parent_id, pai.legal_name AS parent_name`

const DE = `FROM partner_tenant pt
    JOIN partners p ON p.id = pt.partner_id
    LEFT JOIN partners pai ON pai.id = p.parent_id
    LEFT JOIN catalog_lookups cat ON cat.id = p.category_id
    LEFT JOIN partners esp ON esp.id = p.specifier_id`

export type LinhaDeParceiro = {
  id: string
  code: string | null
  legal_name: string
  trade_name: string | null
  document: string | null
  email: string | null
  is_customer: boolean
  is_supplier: boolean
  is_professional: boolean
  payment_terms: string | null
  active: boolean
  registration_active: boolean
  registration: string | null
  payout_bank_number: string | null
  payout_bank_name: string | null
  payout_branch_number: string | null
  payout_account_number: string | null
  mobile_phone: string | null
  business_phone: string | null
  home_phone: string | null
  fax: string | null
  address_zip_code: string | null
  address_street: string | null
  address_number: string | null
  address_complement: string | null
  address_district: string | null
  address_city: string | null
  address_state: string | null
  state_registration: string | null
  rural_producer_registration: string | null
  category_id: string | null
  category_name: string | null
  specifier_id: string | null
  specifier_name: string | null
  notes: string | null
  facebook: string | null
  instagram: string | null
  billing_address_zip_code: string | null
  billing_address_street: string | null
  billing_address_number: string | null
  billing_address_complement: string | null
  billing_address_district: string | null
  billing_address_city: string | null
  billing_address_state: string | null
  business_address_zip_code: string | null
  business_address_street: string | null
  business_address_number: string | null
  business_address_complement: string | null
  business_address_district: string | null
  business_address_city: string | null
  business_address_state: string | null
  business_name: string | null
  business_role: string | null
  business_document: string | null
  founded_on: string | null
  person_type: string | null
  identity_document: string | null
  identity_issuer: string | null
  identity_issuer_state: string | null
  gender: string | null
  birth_date: string | null
  parent_id: string | null
  parent_name: string | null
}

export async function listar(
  cliente: PoolClient,
  pedido: PedidoDeLista,
  papel: Papel | undefined,
): Promise<{ linhas: LinhaDeParceiro[]; total: number }> {
  const recorte = recortar(pedido, {
    campos: CAMPOS,
    // `/api/partners` publica `filters` com a MESMA whitelist do `sortBy`.
    filtraveis: CAMPOS,
    buscaEm: BUSCA_EM,
    ordemPadrao: 'legalName',
    // O recorte de papel não leva valor ligado: a coluna sai da whitelist
    // `COLUNA_DO_PAPEL`, e comparar contra `true` é literal, não entrada.
    fixas: () => (papel === undefined ? [] : [`${COLUNA_DO_PAPEL[papel]} = true`]),
  })

  // `count(*) OVER ()` traz o total DA CONSULTA na mesma ida ao banco. Uma
  // segunda consulta de contagem teria de repetir o mesmo `WHERE` — e o dia em
  // que as duas divergirem, a paginação passa a mentir sobre quantas páginas há.
  const marcadorLimite = `$${recorte.valores.length + 1}`
  const marcadorDeslocamento = `$${recorte.valores.length + 2}`
  const { rows } = await cliente.query<LinhaDeParceiro & { total: string }>(
    `SELECT count(*) OVER () AS total, ${COLUNAS}
       ${DE}
      WHERE ${recorte.onde}
      ORDER BY ${recorte.ordem}
      LIMIT ${marcadorLimite} OFFSET ${marcadorDeslocamento}`,
    [...recorte.valores, recorte.limite, recorte.deslocamento],
  )
  return { linhas: rows, total: Number(rows[0]?.total ?? 0) }
}

/** Um parceiro visível NESTA empresa. `null` = sem vínculo aqui, ou inexistente. */
export async function porId(cliente: PoolClient, id: string): Promise<LinhaDeParceiro | null> {
  const { rows } = await cliente.query<LinhaDeParceiro>(`SELECT ${COLUNAS} ${DE} WHERE p.id = $1`, [
    id,
  ])
  return rows[0] ?? null
}

/**
 * Este parceiro é visível NESTA empresa?
 *
 * Uma linha de `partner_tenant`, que TEM política — a leitura já vem recortada
 * pela empresa que a borda declarou. É a mesma pergunta que `porId` responde de
 * carona, e existe à parte porque o sub-recurso de contatos só precisa do SIM/NÃO:
 * `porId` traz cinquenta colunas do cadastro para jogar fora.
 *
 * Sem ela, `POST /api/partners/{id-da-vizinha}/contacts` gravaria — `partner_contacts`
 * é da ORGANIZAÇÃO e não tem política que recuse.
 */
export async function visivelNaEmpresa(cliente: PoolClient, id: string): Promise<boolean> {
  const { rows } = await cliente.query('SELECT 1 FROM partner_tenant WHERE partner_id = $1', [id])
  return rows.length > 0
}

/** O cadastro no GRUPO, sem passar pelo vínculo. Distingue "não existe" de "não é daqui". */
export async function cadastroDoGrupo(
  cliente: PoolClient,
  id: string,
): Promise<{ id: string } | null> {
  const { rows } = await cliente.query<{ id: string }>('SELECT id FROM partners WHERE id = $1', [
    id,
  ])
  return rows[0] ?? null
}

export async function porDocumento(
  cliente: PoolClient,
  documento: string,
): Promise<{ id: string } | null> {
  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM partners WHERE document = $1',
    [documento],
  )
  return rows[0] ?? null
}

/**
 * O candidato a pai é descendente deste parceiro?
 *
 * Sobe a árvore a partir do candidato: se ela passa por `id`, vincular fecharia
 * um laço. É a checagem que o front NÃO consegue fazer — ele enxerga um nível
 * para baixo e nenhum para cima, então A→B→C→A escapa dele e chega aqui.
 *
 * `CYCLE` do Postgres em vez de um `visitados` à mão: sem ele, uma árvore que já
 * estivesse em laço (por dado antigo, não por este pedido) faria a consulta
 * rodar para sempre em vez de responder 400.
 */
export async function fechariaLaco(
  cliente: PoolClient,
  id: string,
  candidatoAPai: string,
): Promise<boolean> {
  const { rows } = await cliente.query<{ existe: boolean }>(
    `WITH RECURSIVE subida AS (
       SELECT id, parent_id FROM partners WHERE id = $2
       UNION ALL
       SELECT p.id, p.parent_id FROM partners p JOIN subida s ON p.id = s.parent_id
     ) CYCLE id SET em_laco USING caminho
     SELECT EXISTS (SELECT 1 FROM subida WHERE id = $1) AS existe`,
    [id, candidatoAPai],
  )
  return rows[0]?.existe ?? false
}
