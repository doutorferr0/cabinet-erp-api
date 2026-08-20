/**
 * A ESCRITA das listas de apoio — `criarLookup`/`atualizarLookup`.
 *
 * Esta bateria não passa por HTTP, e isso é a consequência declarada de entrar
 * antes do contrato: `POST`/`PUT /api/catalog-lookups` ainda não existem em
 * `contracts/openapi-v1.json`, o glue só registra o que o contrato declara, e
 * `app.inject` num caminho inexistente mediria o 404 do servidor, não a regra.
 * Então ela bate direto nas funções — com o Postgres de verdade e com a
 * identidade de RUNTIME, que é a que a aplicação usa.
 *
 * O que se prova aqui é o que carrega risco e não depende do contrato: o
 * vocabulário fechado de `kind`, a normalização do nome (a MESMA da busca `q`),
 * o 409 que espelha o índice parcial da `0022`, `kind` imutável na edição — e
 * que a garantia do nome único é do BANCO, não deste arquivo.
 *
 * A última fatia é a fiação que falta: ela fica VERMELHA no dia em que o
 * contrato ganhar as operações, que é exatamente o commit em que os testes de
 * HTTP têm de nascer.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ErroHttp } from '../src/core/http/problema.ts'
import {
  atualizarLookup,
  type CorpoDeLookup,
  criarLookup,
  KINDS,
  rotasDeLookups,
} from '../src/modules/catalogo/lookups.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
/**
 * Um cliente do pool de RUNTIME, fora de transação e sem `app.current_tenant`.
 * Legítimo aqui: `catalog_lookups` é da ORGANIZAÇÃO — não tem `tenant_id`, não
 * tem política, não há empresa a declarar. Em produção estas funções rodam
 * dentro da transação que a borda abriu; o que muda é o cerco em volta, não o
 * comportamento delas.
 */
let cliente: PoolClient

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  cliente = await banco.runtime.connect()
})

afterAll(async () => {
  cliente?.release()
  await banco?.encerrar()
})

/** Nome irrepetível por caso: o índice único é global, e a bateria não se atrapalha. */
let contador = 0
function nomeNovo(base = 'Alumini'): string {
  contador += 1
  return `${base} ${contador}`
}

async function criar(corpo: CorpoDeLookup): Promise<Record<string, unknown>> {
  return criarLookup(cliente, corpo)
}

/** A recusa que se espera, como objeto — `expect().rejects` esconde o `status`. */
async function recusa(acao: Promise<unknown>): Promise<ErroHttp> {
  try {
    await acao
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('a escrita passou, e devia ter sido recusada')
}

describe('1. o que a inclusão aceita', () => {
  it('grava e devolve o DTO do contrato — e `code` fica nulo, porque é do legado', async () => {
    const nome = nomeNovo('Müller Iluminação')
    const criada = await criar({ kind: 'MARCA', name: nome, active: true })

    expect(criada).toMatchObject({ kind: 'MARCA', name: nome, active: true })
    expect(criada.id).toEqual(expect.any(String))
    // Os quatro campos do `CatalogLookupDto`, e nada além: `sort_order` e `code`
    // existem na tabela e não no DTO.
    expect(Object.keys(criada).sort()).toEqual(['active', 'id', 'kind', 'name'])

    const { rows } = await cliente.query<{ code: string | null }>(
      'SELECT code FROM catalog_lookups WHERE id = $1',
      [criada.id],
    )
    expect(rows[0]?.code).toBeNull()
  })

  it('espaço em volta do nome não vira dado — o combo não mostra o que não se vê', async () => {
    const criada = await criar({ kind: 'MARCA', name: `  ${nomeNovo()}  `, active: true })
    expect(criada.name).toBe((criada.name as string).trim())
  })

  it('`kind` fora do vocabulário é 400 no campo `kind`, não lista paralela', async () => {
    const erro = await recusa(criar({ kind: 'MARCAS', name: nomeNovo(), active: true }))
    expect(erro.status).toBe(400)
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['kind'])
  })

  it('os três kinds da fase 1 do legado são aceitos', async () => {
    for (const kind of ['CATEGORIA_CLIENTE', 'ORGAO_REGISTRO', 'CATEGORIA_PROFISSIONAL']) {
      expect(KINDS).toContain(kind)
      const criada = await criar({ kind, name: nomeNovo(kind), active: true })
      expect(criada.kind).toBe(kind)
    }
  })

  it('nome em branco e `active` ausente são 400, cada um com o SEU campo', async () => {
    const erro = await recusa(criar({ kind: 'MARCA', name: '   ' }))
    expect(erro.status).toBe(400)
    // Os dois erros juntos, e não o primeiro: o formulário destaca os dois
    // controles de uma vez em vez de devolver a pessoa ao mesmo `PUT` duas vezes.
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['name', 'active'])
  })
})

describe('2. o nome é único DENTRO da lista', () => {
  it('mesmo nome no mesmo kind é 409', async () => {
    const nome = nomeNovo()
    await criar({ kind: 'MARCA', name: nome, active: true })
    const erro = await recusa(criar({ kind: 'MARCA', name: nome, active: true }))
    expect(erro.status).toBe(409)
    expect(erro.message).toContain(nome)
  })

  it('acento e caixa não criam duas listas — a mesma normalização da busca `q`', async () => {
    const nome = nomeNovo('Müller')
    await criar({ kind: 'MARCA', name: nome, active: true })
    const erro = await recusa(
      criar({ kind: 'MARCA', name: nome.replace('ü', 'u').toUpperCase(), active: true }),
    )
    expect(erro.status).toBe(409)
  })

  it('o mesmo nome em OUTRA lista passa — "Comercial" é setor e é categoria', async () => {
    const nome = nomeNovo('Comercial')
    await criar({ kind: 'SETOR', name: nome, active: true })
    const outra = await criar({ kind: 'CATEGORIA_CLIENTE', name: nome, active: true })
    expect(outra.name).toBe(nome)
  })

  it('homônima INATIVA não barra: aposentar e recadastrar é operação legítima', async () => {
    const nome = nomeNovo('Aposentada')
    await criar({ kind: 'MARCA', name: nome, active: false })
    const viva = await criar({ kind: 'MARCA', name: nome, active: true })
    expect(viva.active).toBe(true)

    // E duas inativas com o mesmo nome convivem — histórico não disputa nome.
    const outraInativa = await criar({ kind: 'MARCA', name: nome, active: false })
    expect(outraInativa.active).toBe(false)
  })

  it('a promessa é do BANCO: o INSERT que não passa pela regra esbarra no índice', async () => {
    // Sem esta prova, a garantia seria "o `SELECT` do módulo confere" — e duas
    // inclusões simultâneas passariam as duas por ele antes de qualquer gravar.
    const nome = nomeNovo('Concorrida')
    await criar({ kind: 'MARCA', name: nome, active: true })
    await expect(
      banco.dono.query('INSERT INTO catalog_lookups (kind, name, active) VALUES ($1,$2,true)', [
        'MARCA',
        nome.toUpperCase(),
      ]),
    ).rejects.toMatchObject({ code: '23505', constraint: 'uq_catalog_lookups_kind_nome' })
  })
})

describe('3. a edição', () => {
  it('troca o nome e desativa — `PUT` substitui o registro inteiro', async () => {
    const criada = await criar({ kind: 'MARCA', name: nomeNovo(), active: true })
    const novo = nomeNovo('Renomeada')
    const depois = await atualizarLookup(cliente, criada.id as string, {
      name: novo,
      active: false,
    })
    expect(depois).toMatchObject({ id: criada.id, kind: 'MARCA', name: novo, active: false })
  })

  it('`kind` ausente é aceito: o contrato manda `{ name, active }` no PUT', async () => {
    const criada = await criar({ kind: 'SETOR', name: nomeNovo('Setor'), active: true })
    const depois = await atualizarLookup(cliente, criada.id as string, {
      name: nomeNovo('Setor'),
      active: true,
    })
    expect(depois.kind).toBe('SETOR')
  })

  it('`kind` DIFERENTE é 400 — mudar de lista mudaria o sentido de quem já aponta', async () => {
    const criada = await criar({ kind: 'MARCA', name: nomeNovo(), active: true })
    const erro = await recusa(
      atualizarLookup(cliente, criada.id as string, {
        kind: 'SETOR',
        name: nomeNovo(),
        active: true,
      }),
    )
    expect(erro.status).toBe(400)
    expect(erro.extensoes.fields?.map((f) => f.path)).toEqual(['kind'])
  })

  it('reativar sobre nome já ocupado é 409, e não silêncio', async () => {
    const nome = nomeNovo('Disputada')
    const dormindo = await criar({ kind: 'MARCA', name: nome, active: false })
    await criar({ kind: 'MARCA', name: nome, active: true })

    const erro = await recusa(
      atualizarLookup(cliente, dormindo.id as string, { name: nome, active: true }),
    )
    expect(erro.status).toBe(409)
  })

  it('id que não existe é 404', async () => {
    const erro = await recusa(
      atualizarLookup(cliente, '00000000-0000-0000-0000-000000000000', {
        name: nomeNovo(),
        active: true,
      }),
    )
    expect(erro.status).toBe(404)
  })
})

describe('4. a fiação que ainda falta', () => {
  it('os dois handlers já estão no mapa — a rota nasce no `sync:contract`', () => {
    expect(Object.keys(rotasDeLookups())).toEqual(
      expect.arrayContaining(['CreateCatalogLookup', 'UpdateCatalogLookup']),
    )
  })

  it('o contrato ainda NÃO declara as operações — quando declarar, este caso cobra o HTTP', () => {
    const contrato = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { paths: Record<string, Record<string, { operationId?: string }>> }
    const METODOS = ['get', 'post', 'put', 'patch', 'delete']
    const operacoes = Object.entries(contrato.paths)
      .filter(([caminho]) => caminho.startsWith('/api/catalog-lookups'))
      .flatMap(([, item]) => METODOS.filter((m) => item[m]).map((m) => item[m]?.operationId ?? m))

    expect(
      operacoes.sort(),
      'O contrato ganhou operação nova em /api/catalog-lookups — provavelmente a ' +
        '`cabinet-erp-web#250`. Isto é BOM, e é o commit certo para: (1) apagar este caso, ' +
        '(2) escrever a fatia de HTTP com `app.inject` (201, 409 de nome repetido, 400 de ' +
        'kind, 403 de papel abaixo de `admin`, 409 sem empresa ativa) e (3) conferir se o ' +
        'corpo que o contrato declara bate com `CorpoDeLookup`.',
    ).toEqual(['ListCatalogLookups'])
  })
})
