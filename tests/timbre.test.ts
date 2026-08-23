/**
 * O timbre da empresa (`0068`) — o cabeçalho que todo documento impresso repete.
 *
 * A ADR-014 §6.1 nomeia este gap como o primeiro passo de QUALQUER caminho de
 * impressão, inclusive do client-side. Não há rota: o contrato não publica
 * timbre em `VinculoDeEmpresa`, e enquanto não publicar, o que se pode provar é
 * a camada de dado. É o mesmo recorte das issues #101, #120 e #122 — migração e
 * invariante entram, rota espera o contrato.
 *
 * O que estes casos medem, e por que cada um existe:
 *
 * 1. **Empresa nasce SEM timbre.** Os dois seeds e o ETL de onboarding inserem
 *    em `tenants` sem nenhuma destas colunas. Se qualquer uma tivesse nascido
 *    `NOT NULL`, o `pnpm setup:dev` quebraria no primeiro `INSERT` — e quebraria
 *    longe daqui, com erro que não fala em timbre.
 *
 * 2. **O timbre é por empresa.** Duas empresas, dois cabeçalhos, e a leitura de
 *    cada uma traz o seu. É o caso que falharia se alguém, um dia, resolvesse
 *    guardar timbre na ORGANIZAÇÃO — o que faria a proposta da abacaxi sair com
 *    o CNPJ da uva no dia em que a organização tivesse duas empresas.
 *
 * 3. **Cada campo do §E tem coluna.** A lista não é inventada aqui: é o
 *    cabeçalho medido nos 5 PDFs reais do Softlux
 *    (`cabinet-erp-web/docs/legado/achados-exe-2026-08-11.md` §E). Guarda de
 *    PRESENÇA — se alguém remover `state_registration` por achar que "ninguém
 *    usa", este caso diz para que ela existia.
 *
 * 4. **`tenants` NÃO tem RLS, e isso é afirmado, não suposto.** A `0001` a
 *    classifica como tabela GLOBAL. O timbre é o dado cuja função é ser
 *    carimbado em papel que sai porta afora, e o banco não o recorta: quem
 *    escolhe a empresa é a borda, ao escolher o id. Afirmar a ausência é o que
 *    impede que ela seja lida como proteção existente.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

/** As colunas do timbre, na ordem em que a `0068` as declara. */
const COLUNAS_DO_TIMBRE = [
  'legal_name',
  'state_registration',
  'address_zip_code',
  'address_street',
  'address_number',
  'address_complement',
  'address_district',
  'address_city',
  'address_state',
  'phone',
  'email',
  'logo_url',
] as const

/**
 * O cabeçalho do §E, elemento a elemento, e a coluna que o serve. `cnpj` e
 * `name` já existiam antes da `0068` — entram na lista porque o cabeçalho os
 * imprime, e a guarda mede o cabeçalho, não a migração.
 */
const CABECALHO_DO_SOFTLUX: ReadonlyArray<readonly [string, string]> = [
  ['logo', 'logo_url'],
  ['razão social', 'legal_name'],
  ['endereço', 'address_street'],
  ['CNPJ', 'cnpj'],
  ['Inscrição Estadual', 'state_registration'],
  ['fone', 'phone'],
  ['e-mail', 'email'],
]

describe('timbre da empresa', () => {
  it('empresa nasce sem timbre — os seeds inserem sem estas colunas', async () => {
    const { rows } = await banco.dono.query(
      `SELECT ${COLUNAS_DO_TIMBRE.join(', ')} FROM tenants WHERE id = $1`,
      [banco.cenario.abacaxi],
    )

    const linha = rows[0]
    expect(linha).toBeDefined()
    for (const coluna of COLUNAS_DO_TIMBRE) {
      expect(linha[coluna], `${coluna} deveria nascer nula`).toBeNull()
    }
  })

  it('o timbre é POR EMPRESA — duas empresas, dois cabeçalhos', async () => {
    await banco.dono.query(
      `UPDATE tenants
          SET legal_name = $2, state_registration = $3, cnpj = $4,
              address_street = $5, address_city = $6, address_state = $7,
              phone = $8, email = $9, logo_url = $10
        WHERE id = $1`,
      [
        banco.cenario.abacaxi,
        'ABACAXI MOVEIS PLANEJADOS LTDA',
        '111222333',
        '11111111000191',
        'Rua das Abacaxeiras',
        'Sao Paulo',
        'SP',
        '1130001111',
        'contato@abacaxi.test',
        'https://exemplo.test/abacaxi.png',
      ],
    )
    await banco.dono.query(
      `UPDATE tenants
          SET legal_name = $2, state_registration = $3, cnpj = $4,
              address_street = $5, address_city = $6, address_state = $7,
              phone = $8, email = $9, logo_url = $10
        WHERE id = $1`,
      [
        banco.cenario.uva,
        'UVA INTERIORES E MARCENARIA LTDA',
        '999888777',
        '22222222000172',
        'Avenida dos Parreirais',
        'Curitiba',
        'PR',
        '4133002222',
        'contato@uva.test',
        'https://exemplo.test/uva.png',
      ],
    )

    const abacaxi = await banco.dono.query(
      'SELECT legal_name, state_registration, cnpj, address_state FROM tenants WHERE id = $1',
      [banco.cenario.abacaxi],
    )
    const uva = await banco.dono.query(
      'SELECT legal_name, state_registration, cnpj, address_state FROM tenants WHERE id = $1',
      [banco.cenario.uva],
    )

    expect(abacaxi.rows[0]).toEqual({
      legal_name: 'ABACAXI MOVEIS PLANEJADOS LTDA',
      state_registration: '111222333',
      cnpj: '11111111000191',
      address_state: 'SP',
    })
    expect(uva.rows[0]).toEqual({
      legal_name: 'UVA INTERIORES E MARCENARIA LTDA',
      state_registration: '999888777',
      cnpj: '22222222000172',
      address_state: 'PR',
    })
  })

  it('cada elemento do cabeçalho do §E tem coluna em tenants', async () => {
    const { rows } = await banco.dono.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenants'`,
    )
    const existentes = new Set(rows.map((r) => r.column_name))

    const semColuna = CABECALHO_DO_SOFTLUX.filter(([, coluna]) => !existentes.has(coluna)).map(
      ([elemento, coluna]) => `${elemento} -> ${coluna}`,
    )

    expect(semColuna, 'elementos do cabeçalho §E sem coluna').toEqual([])
  })

  it('tenants é tabela GLOBAL: nenhuma política de RLS recorta o timbre', async () => {
    const { rows } = await banco.dono.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'tenants'`,
    )

    // Não é um desejo — é o desenho da `0001`, e a impressão precisa saber
    // disso: o recorte do timbre é da borda, ao escolher o id. Se um dia
    // `tenants` ganhar política, este caso reprova e obriga a reescrever a nota
    // da `0068` em vez de deixar duas versões da verdade no repo.
    expect(rows[0]?.n).toBe('0')
  })
})
