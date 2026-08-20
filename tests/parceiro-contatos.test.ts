/**
 * `partner_contacts` — as pessoas dentro do parceiro (migração `0025`).
 *
 * Como na escrita de lookup (#38), esta bateria não passa por HTTP, e pela mesma
 * razão declarada: **o contrato ainda não publica `contacts`**. `PartnerDto` e
 * `PartnerWriteRequest` não têm o campo, e o serializador do Fastify apaga em
 * silêncio o que não está no schema — um teste de `app.inject` mediria a ausência
 * do campo no contrato, não a regra. Então ela bate direto nas funções, com
 * Postgres de verdade e a identidade de RUNTIME, que é a que a aplicação usa (e
 * é o que prova o `GRANT` da migração: sem ele, `permission denied` na primeira
 * linha).
 *
 * O último caso é o tripwire: fica VERMELHO no dia em que o contrato do bloco 2
 * (`cabinet-erp-web#255`) chegar, que é o commit em que a sub-lista tem de ser
 * ligada nas rotas.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ErroHttp } from '../src/core/http/problema.ts'
import {
  type CorpoDeContato,
  contatosDe,
  substituirContatos,
} from '../src/modules/parceiros/contatos.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
/**
 * Cliente do pool de RUNTIME, sem `app.current_tenant` declarado. Legítimo:
 * `partner_contacts` é da ORGANIZAÇÃO — sem `tenant_id`, sem política, não há
 * empresa a declarar. Quem decide se ESTA empresa enxerga o parceiro é
 * `partner_tenant`, na leitura do cadastro, antes de chegar aqui.
 */
let cliente: PoolClient
/** Um parceiro só desta bateria: os do cenário são usados por outros arquivos. */
let parceiro: string
let vizinho: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  cliente = await banco.runtime.connect()
  parceiro = await novoParceiro('Cliente com gente dentro')
  vizinho = await novoParceiro('Cliente ao lado')
})

afterAll(async () => {
  cliente?.release()
  await banco?.encerrar()
})

async function novoParceiro(nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    'INSERT INTO partners (legal_name, is_customer) VALUES ($1, true) RETURNING id',
    [nome],
  )
  return rows[0]?.id as string
}

type Contato = {
  id: string
  name: string
  relationship: string | null
  mobilePhone: string | null
  businessPhone: string | null
  email: string | null
  notes: string | null
  active: boolean
}

async function gravar(corpos: CorpoDeContato[], alvo = parceiro): Promise<Contato[]> {
  return (await substituirContatos(cliente, alvo, corpos)) as unknown as Contato[]
}

async function ler(alvo = parceiro): Promise<Contato[]> {
  return (await contatosDe(cliente, alvo)) as unknown as Contato[]
}

/**
 * O único contato da lista. `const [x] = lista` deixa o tipo anulável, e o caso
 * passaria em SILÊNCIO se a gravação devolvesse zero linha — que é justamente o
 * defeito que estes casos procuram.
 */
function unico(lista: Contato[]): Contato {
  expect(lista).toHaveLength(1)
  return lista[0] as Contato
}

async function recusa(acao: Promise<unknown>): Promise<ErroHttp> {
  try {
    await acao
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('a escrita passou, e devia ter sido recusada')
}

describe('1. a lista de pessoas', () => {
  it('parceiro sem contato é lista vazia, não erro — cadastro novo não tem ninguém ainda', async () => {
    expect(await ler(vizinho)).toEqual([])
  })

  it('grava a lista e devolve na ORDEM do array — a posição é que vira `sort_order`', async () => {
    const lista = await gravar([
      { name: 'Zulmira Compradora', relationship: 'Compras' },
      { name: 'Ana Arquiteta', relationship: 'Arquiteta da obra' },
    ])
    // Ana vem depois de Zulmira apesar de vir antes no alfabeto: quem manda é a
    // sequência que a tela arrastou, não o nome.
    expect(lista.map((c) => c.name)).toEqual(['Zulmira Compradora', 'Ana Arquiteta'])
    expect(await ler()).toEqual(lista)
  })

  it('ida e volta CAMPO A CAMPO — asserção por objeto inteiro esconderia troca de posição', async () => {
    // Valor distinto por campo de propósito: nove marcadores em sequência num
    // INSERT é exatamente onde `email` gravado em `notes` passa despercebido.
    const contato = unico(
      await gravar([
        {
          name: 'Nome da Pessoa',
          relationship: 'Vinculo da Pessoa',
          mobilePhone: '11 90000-0001',
          businessPhone: '11 3000-0002',
          email: 'pessoa@cliente.test',
          notes: 'So atende de manha',
          active: false,
        },
      ]),
    )
    expect(contato).toMatchObject({
      name: 'Nome da Pessoa',
      relationship: 'Vinculo da Pessoa',
      mobilePhone: '11 90000-0001',
      businessPhone: '11 3000-0002',
      email: 'pessoa@cliente.test',
      notes: 'So atende de manha',
      active: false,
    })
  })

  it("o que falta vem `null`, e branco vira `null` — `''` guardado é lixo com dois significados", async () => {
    const contato = unico(await gravar([{ name: '  Só o Nome  ', relationship: '   ', email: '' }]))
    expect(contato.name).toBe('Só o Nome')
    expect(contato.relationship).toBeNull()
    expect(contato.email).toBeNull()
    expect(contato.mobilePhone).toBeNull()
  })

  it('`active` ausente é ATIVO — contato recém-digitado é contato em uso', async () => {
    const contato = unico(await gravar([{ name: 'Sem active declarado' }]))
    expect(contato.active).toBe(true)
  })
})

describe('2. substituir é substituir', () => {
  it('a linha que não veio no pedido SOME — o pedido que não a menciona é o que a apaga', async () => {
    await gravar([{ name: 'Fica' }, { name: 'Sai' }])
    const depois = await gravar([{ name: 'Fica' }])
    expect(depois.map((c) => c.name)).toEqual(['Fica'])
  })

  it('lista vazia apaga todo mundo — é como a tela diz "não tenho contato nenhum"', async () => {
    await gravar([{ name: 'Alguém' }])
    expect(await gravar([])).toEqual([])
    expect(await ler()).toEqual([])
  })

  it('o `id` MUDA a cada gravação, e isso está declarado — apagar e regravar é o método', async () => {
    const [antes] = await gravar([{ name: 'Mesma Pessoa' }])
    const [depois] = await gravar([{ name: 'Mesma Pessoa' }])
    expect(depois?.id).not.toBe(antes?.id)
  })

  it('gravar num parceiro não mexe no vizinho — o `DELETE` é recortado por `partner_id`', async () => {
    await gravar([{ name: 'Do vizinho' }], vizinho)
    await gravar([{ name: 'Do meu' }])
    expect((await ler(vizinho)).map((c) => c.name)).toEqual(['Do vizinho'])
    await gravar([], vizinho)
  })
})

describe('3. o que a escrita recusa', () => {
  it('contato sem nome é 400 com a POSIÇÃO no caminho, não "informe o nome" solto', async () => {
    const erro = await recusa(gravar([{ name: 'Tem nome' }, { name: '   ' }]))
    expect(erro.status).toBe(400)
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['contacts.1.name'])
  })

  it('duas linhas erradas viram DOIS campos — o formulário destaca as duas de uma vez', async () => {
    const erro = await recusa(gravar([{ relationship: 'Só o vínculo' }, { name: '' }]))
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual([
      'contacts.0.name',
      'contacts.1.name',
    ])
  })

  it('recusa não apaga o que já estava — a conferência vem ANTES do `DELETE`', async () => {
    await gravar([{ name: 'Sobrevivente' }])
    await recusa(gravar([{ name: '' }]))
    // Sem esta ordem, um pedido inválido esvaziaria a lista e devolveria 400: o
    // operador veria o erro e perderia os contatos que nem tentou mudar.
    expect((await ler()).map((c) => c.name)).toEqual(['Sobrevivente'])
  })
})

describe('4. o que o BANCO garante, e o módulo não', () => {
  it('apagar o parceiro leva os contatos junto — `ON DELETE CASCADE`, não faxina no código', async () => {
    const efemero = await novoParceiro('Cliente que vai embora')
    await gravar([{ name: 'Vai junto' }], efemero)
    await banco.dono.query('DELETE FROM partners WHERE id = $1', [efemero])
    const { rows } = await banco.dono.query(
      'SELECT 1 FROM partner_contacts WHERE partner_id = $1',
      [efemero],
    )
    expect(rows).toHaveLength(0)
  })

  it('contato sem nome não entra nem por fora — a coluna é `NOT NULL`', async () => {
    await expect(
      banco.dono.query('INSERT INTO partner_contacts (partner_id, name) VALUES ($1, NULL)', [
        parceiro,
      ]),
    ).rejects.toMatchObject({ code: '23502' })
  })

  it('`sort_order` empatado desempata por nome — a lista não troca de ordem entre dois GET', async () => {
    // O legado tem linhas com a ordem não preenchida; sem o desempate elas
    // voltariam na ordem física, que muda depois de um UPDATE.
    const alvo = await novoParceiro('Cliente do legado')
    for (const nome of ['Bruna', 'Ana', 'Carlos']) {
      await banco.dono.query(
        'INSERT INTO partner_contacts (partner_id, name, sort_order) VALUES ($1, $2, 0)',
        [alvo, nome],
      )
    }
    expect((await ler(alvo)).map((c) => c.name)).toEqual(['Ana', 'Bruna', 'Carlos'])
  })

  it('a tabela é da ORGANIZAÇÃO: sem `tenant_id`, logo fora do pacote de RLS', async () => {
    // Se um dia ela ganhar `tenant_id`, este caso quebra na hora — e o teste de
    // isolamento passa a COBRAR o pacote completo (4 políticas, FORCE, GRANT),
    // porque ele descobre a lista no catálogo do Postgres.
    const { rows } = await banco.dono.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'partner_contacts' AND column_name = 'tenant_id'`,
    )
    expect(rows).toHaveLength(0)
  })
})

describe('5. a fiação que ainda falta', () => {
  it('o contrato ainda NÃO publica `contacts` — quando publicar, este caso cobra as rotas', () => {
    const contrato = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } }

    const comContacts = Object.entries(contrato.components.schemas)
      .filter(([nome]) => nome.startsWith('Partner'))
      .filter(([, schema]) => schema.properties && 'contacts' in schema.properties)
      .map(([nome]) => nome)

    expect(
      comContacts,
      'O contrato publicou `contacts` em parceiro — provavelmente a `cabinet-erp-web#255`. ' +
        'Este é o commit certo para: (1) apagar este caso, (2) ligar `contatosDe` no ' +
        '`GetPartner` e `substituirContatos` no `CreatePartner`/`UpdatePartner` de ' +
        '`src/modules/parceiros/rotas.ts`, (3) conferir se o corpo declarado bate com ' +
        '`CorpoDeContato` (nome dos campos, `active`, e se a ordem viaja ou é a posição) e ' +
        '(4) escrever a fatia de HTTP em `tests/parceiros.test.ts`. Os endereços de cobrança ' +
        'e comercial da issue #43 continuam PENDENTES: eles pedem migração própria.',
    ).toEqual([])
  })
})
