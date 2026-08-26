/**
 * O que o IMPRESSO precisa e o `QuoteDetailDto` não tem.
 *
 * Três consultas, todas no MESMO `PoolClient` que a borda abriu — o que já está
 * dentro da transação com o GUC `app.current_tenant` posto por
 * `src/core/tenancy/contexto.ts`. Nenhuma delas abre conexão, e a razão está no
 * cabeçalho de `src/core/impressao/motor.ts`: conexão à parte leria sem recorte,
 * e o RLS não teria como saber.
 *
 * ## Por que o servidor busca isto, em vez de o cliente mandar
 *
 * É o argumento que decidiu a D2 (ADR-014). O timbre mora em `tenants` e não
 * trafega em `VinculoDeEmpresa`; o bloco do cliente do `§E` (endereço, bairro,
 * cidade, UF, CEP, CNPJ\CPF, Insc.Est.\RG) não está em `QuoteDetailDto`, que
 * carrega só `customerId` e `customerName`. Renderizar no browser exigiria
 * publicar as duas coisas no contrato; renderizar aqui não exige nenhuma.
 */

import type { PoolClient } from 'pg'
import type { Cliente, Timbre } from '../../core/impressao/documento.ts'

/**
 * O título padrão do impresso, quando a empresa não configurou.
 *
 * É o valor da instalação da Vertz (`Par_TituloImpOrcamento`, medido em
 * `docs/legado/achados-exe-2026-08-11.md` §B). Diferente das cláusulas, título
 * tem um padrão útil: ele não é obrigação comercial, é rótulo — e um documento
 * sem título é pior que um com o título de fábrica.
 */
export const TITULO_PADRAO = 'EQUIPAMENTOS PARA A PROPOSTA DE PROJETO Nº'

/**
 * Quantas cláusulas o padrão gera quando a empresa não configurou nenhuma.
 *
 * Doze é o número do legado (`§E`: "12 cláusulas de condições comerciais"), e
 * elas nascem como MARCADOR DE PENDÊNCIA — nunca como texto plausível. A `0083`
 * explica: cláusula comercial inventada por um servidor é a única espécie de
 * dado faltando que sai assinada pelo cliente.
 */
export const CLAUSULAS_PADRAO = 12

export type ConfiguracaoDoImpresso = {
  titulo: string
  clausulas: { line_number: number; text: string }[]
}

/** As cláusulas de fábrica: visíveis, numeradas, e dizendo que faltam. */
export function clausulasPendentes(): { line_number: number; text: string }[] {
  return Array.from({ length: CLAUSULAS_PADRAO }, (_, i) => ({
    line_number: i + 1,
    text: `[CLÁUSULA ${i + 1} — texto pendente. Configure em Impressos.]`,
  }))
}

/**
 * Título e cláusulas da empresa ativa, com o padrão quando não há linha.
 *
 * Duas consultas e não um `JOIN`: `print_settings` é singleton e `print_clauses`
 * é lista, e um `LEFT JOIN` repetiria o título doze vezes para depois alguém
 * desduplicar. O recorte por empresa é do RLS nas duas — nenhum `WHERE
 * tenant_id` aqui, que é a regra do repo.
 */
export async function configuracaoDoImpresso(
  cliente: PoolClient,
  documento = 'QUOTE',
): Promise<ConfiguracaoDoImpresso> {
  const { rows: config } = await cliente.query<{ quote_title: string }>(
    'SELECT quote_title FROM print_settings',
  )
  const { rows: clausulas } = await cliente.query<{ line_number: number; text: string }>(
    `SELECT line_number, text FROM print_clauses
      WHERE document = $1 AND active
      ORDER BY line_number`,
    [documento],
  )
  return {
    titulo: config[0]?.quote_title ?? TITULO_PADRAO,
    clausulas: clausulas.length > 0 ? clausulas : clausulasPendentes(),
  }
}

/**
 * O TIMBRE da empresa ativa.
 *
 * `tenants` é tabela GLOBAL e **não tem RLS nenhum** — é o achado que a `0068`
 * deixou escrito e que o 4º caso de `tests/timbre.test.ts` AFIRMA, para que a
 * ausência não seja lida como proteção. Por isso aqui o `WHERE id = $1` é
 * obrigatório e o id vem da SESSÃO (`req.empresaAtiva`), nunca do cliente: é a
 * borda que escolhe a empresa, e este é o único lugar do módulo em que o recorte
 * é do handler e não do banco.
 *
 * `logo_url` não é lida de propósito: ela guarda CAMINHO, não arquivo, e um
 * Chromium buscando essa URL transforma a rota de impressão em SSRF (ADR §4-B).
 * Enquanto a decisão de armazenamento de imagem não existir (§6.3), o timbre sai
 * em texto.
 */
export async function timbreDaEmpresa(
  cliente: PoolClient,
  empresa: string,
): Promise<Timbre | null> {
  const { rows } = await cliente.query<Timbre>(
    `SELECT legal_name, name, cnpj, state_registration,
            address_street, address_number, address_complement, address_district,
            address_city, address_state, address_zip_code, phone, email
       FROM tenants WHERE id = $1`,
    [empresa],
  )
  return rows[0] ?? null
}

/**
 * O bloco do CLIENTE, como o `§E` o imprime.
 *
 * `partners` é do GRUPO (não tem `tenant_id`), e o vínculo com a empresa é
 * `partner_tenant`. O `JOIN` existe para não imprimir num documento desta
 * empresa o cadastro de um parceiro que só a vizinha conhece — o RLS protege
 * `partner_tenant`, e é por ele que o recorte entra.
 */
export async function clienteDoDocumento(
  cliente: PoolClient,
  parceiro: string | null,
): Promise<Cliente | null> {
  if (parceiro === null) return null
  const { rows } = await cliente.query<Cliente>(
    `SELECT p.legal_name, p.trade_name, p.document, p.state_registration, p.email,
            p.mobile_phone, p.business_phone,
            p.address_street, p.address_number, p.address_complement, p.address_district,
            p.address_city, p.address_state, p.address_zip_code
       FROM partners p
       JOIN partner_tenant pt ON pt.partner_id = p.id
      WHERE p.id = $1`,
    [parceiro],
  )
  return rows[0] ?? null
}

/** O que `UpdateCompanyLetterhead` grava. `null` APAGA — `PUT` é integral. */
export type TimbreParaGravar = {
  cnpj: string | null
  legal_name: string | null
  state_registration: string | null
  address_zip_code: string | null
  address_street: string | null
  address_number: string | null
  address_complement: string | null
  address_district: string | null
  address_city: string | null
  address_state: string | null
  phone: string | null
  email: string | null
}

/**
 * Grava o timbre da empresa ATIVA.
 *
 * **O `WHERE id = $1` não é filtro de conveniência: ele é o recorte inteiro.**
 * `tenants` é tabela GLOBAL e não tem política de RLS nenhuma — é o achado que a
 * `0068` deixou escrito e que o 4º caso de `tests/timbre.test.ts` AFIRMA para
 * que a ausência não seja lida como proteção. Na LEITURA isso já valia; na
 * ESCRITA ele passa a ser a única coisa entre um `UPDATE` e o timbre da vizinha,
 * e por isso o id vem de `req.empresaAtiva` e nunca do corpo nem do caminho.
 *
 * `logo_url` não é tocada: a operação não a publica, e um `UPDATE` que a zerasse
 * "por integralidade do PUT" apagaria um caminho que alguém pôs por SQL para um
 * campo que o contrato nem oferece.
 */
export async function gravarTimbre(
  cliente: PoolClient,
  empresa: string,
  t: TimbreParaGravar,
): Promise<void> {
  await cliente.query(
    `UPDATE tenants
        SET cnpj = $2, legal_name = $3, state_registration = $4,
            address_zip_code = $5, address_street = $6, address_number = $7,
            address_complement = $8, address_district = $9, address_city = $10,
            address_state = $11, phone = $12, email = $13, updated_at = now()
      WHERE id = $1`,
    [
      empresa,
      t.cnpj,
      t.legal_name,
      t.state_registration,
      t.address_zip_code,
      t.address_street,
      t.address_number,
      t.address_complement,
      t.address_district,
      t.address_city,
      t.address_state,
      t.phone,
      t.email,
    ],
  )
}
