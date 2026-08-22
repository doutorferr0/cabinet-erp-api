/**
 * A ORIGEM do movimento e a RESERVA do saldo — o que a `0035` acrescentou.
 *
 * Arquivo próprio, e não mais um `describe` em `tests/estoque.test.ts`, por uma
 * razão de medida: aquele arquivo prova a COSTURA da rota (saldo e kardex na
 * mesma transação, recorte por empresa, formato do 201), e aqui o que se prova é
 * uma INVARIANTE DE SCHEMA que a rota quase não exercita. Os dois `CHECK` da
 * migração só ficam vermelhos com SQL cru, e enfiá-los no meio dos casos de
 * borda faria a bateria da rota falhar por motivo que não é dela.
 *
 * **O que NÃO se testa aqui, e é o ponto:** nenhum campo novo na resposta HTTP.
 * `StockMovementDto` e `StockBalanceDto` não declaram `sourceType`, `sourceId`
 * nem a reserva, e o serializador do Fastify apaga em silêncio o que não está no
 * schema. Um caso que esperasse esses campos na resposta ficaria vermelho para
 * sempre — e um que os "aceitasse se aparecerem" não mediria nada. O caso que
 * existe é o contrário: o 201 NÃO os carrega, e isso é o blocker de contrato
 * (api#100) escrito como asserção, para que o dia em que a PR do web entrar seja
 * este teste a cobrar a mudança do lado de cá.
 *
 * Modo `nenhuma`: sabotagem não é o assunto — `tests/isolamento.test.ts` é quem
 * mede política, e é lá que o append-only por GRANT do `source_type` ficou.
 */

import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const DOCUMENTO = '00000000-0000-4000-8000-0000000000aa'

let banco: Banco
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(login.statusCode, login.body).toBe(200)
  const c = login.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  cookie = `${c.name}=${c.value}`

  const troca = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(troca.statusCode, troca.body).toBe(204)
})

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

/** O INSERT cru que os `CHECK` da `0035` têm de recusar — ou aceitar. */
async function inserirMovimento(campos: {
  source_type: string
  source_id: string | null
}): Promise<Error | undefined> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    try {
      await cliente.query(
        `INSERT INTO stock_movements (tenant_id, variant_id, location_id, delta,
                                      balance_after, reason, source_type, source_id)
         VALUES ($1, $2, $3, 1, 1, 'caso de origem', $4, $5)`,
        [
          banco.cenario.abacaxi,
          banco.cenario.varianteUva,
          banco.cenario.depositoAbacaxi,
          campos.source_type,
          campos.source_id,
        ],
      )
      return undefined
    } catch (erro) {
      return erro as Error
    }
  })
}

// --- 1. o movimento de tela declara de onde veio -------------------------------

describe('1. a rota do kardex lança `manual`, e só ela', () => {
  it('o movimento criado pela borda nasce `manual` com documento NULO', async () => {
    // O default da coluna daria o mesmo resultado, e é justamente por isso que
    // este caso existe: `origem.ts` escreve o par EXPLICITAMENTE, e sem
    // asserção ninguém notaria o dia em que a escrita passasse a mandar outra
    // coisa — o default só cobre a linha que não menciona a coluna.
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: 2, reason: 'entrada pela tela' },
    })
    expect(r.statusCode, r.body).toBe(201)
    const criado = r.json() as { id: string }

    const linha = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ source_type: string; source_id: string | null }>(
        'SELECT source_type, source_id FROM stock_movements WHERE id = $1',
        [criado.id],
      )
      return rows[0]
    })

    expect(linha?.source_type).toBe('manual')
    expect(linha?.source_id).toBeNull()
  })

  it('o 201 NÃO carrega `sourceType` nem `sourceId` — o contrato não os declara', async () => {
    // O blocker da api#100, escrito como asserção. Enquanto o
    // `StockMovementDto` do `openapi-v1.json` não declarar os campos, o
    // serializador do Fastify os apagaria em silêncio mesmo que o handler os
    // devolvesse — devolver seria trabalho invisível, e inventar rota ou campo
    // fora do contrato é o que a regra da fase proíbe.
    //
    // Este caso fica VERMELHO no dia em que a PR do web entrar. É o efeito
    // desejado: é ele que cobra o outro lado da mudança, no repo que a
    // implementa.
    const r = await app.inject({
      method: 'POST',
      url: `/api/variants/${banco.cenario.varianteUva}/stock-movements`,
      headers: { cookie },
      payload: { delta: 1, reason: 'o que o contrato mostra' },
    })
    expect(r.statusCode, r.body).toBe(201)

    const corpo = r.json() as Record<string, unknown>
    expect(Object.keys(corpo).sort()).toEqual([
      'balanceAfter',
      'delta',
      'employeeId',
      'id',
      'locationId',
      'occurredAt',
      'reason',
      'variantId',
    ])
  })
})

// --- 2. tipo e id andam juntos --------------------------------------------------

describe('2. origem tipada sem documento é recusada pelo BANCO', () => {
  it('`sale` sem `source_id` não entra', async () => {
    // O caso que faz a origem ser tipada em vez de decorativa: um movimento que
    // se diz de venda sem dizer QUAL venda é o buraco de antes com um rótulo por
    // cima — e o estorno continuaria caçando `reason` em texto livre.
    const erro = await inserirMovimento({ source_type: 'sale', source_id: null })
    expect(erro?.message).toContain('ck_stock_movements_origem_completa')
  })

  it('`manual` COM documento também não entra — o par vale nos dois sentidos', async () => {
    const erro = await inserirMovimento({ source_type: 'manual', source_id: DOCUMENTO })
    expect(erro?.message).toContain('ck_stock_movements_origem_completa')
  })

  it('origem fora do vocabulário não entra', async () => {
    // O erro de digitação que texto livre em coluna de tipo produz. Sem o CHECK
    // ele entraria calado e só apareceria meses depois, na tela que filtra por
    // origem e devolve lista curta demais.
    const erro = await inserirMovimento({ source_type: 'vneda', source_id: DOCUMENTO })
    expect(erro?.message).toContain('ck_stock_movements_source_type')
  })

  it('o par COMPLETO entra — a recusa não é do tipo, é do par', async () => {
    // Sem este caso positivo, os três de cima passariam com um CHECK que
    // recusasse TUDO. `source_id` aponta para documento que não existe de
    // propósito: a referência é polimórfica e não tem FK, e a migração diz que o
    // banco só promete o par.
    const erro = await inserirMovimento({ source_type: 'sale', source_id: DOCUMENTO })
    expect(erro).toBeUndefined()

    const guardado = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ source_id: string }>(
        `SELECT source_id FROM stock_movements
          WHERE source_type = 'sale' AND source_id = $1`,
        [DOCUMENTO],
      )
      return rows.length
    })
    expect(guardado).toBe(1)
  })
})

// --- 3. a reserva ----------------------------------------------------------------

describe('3. o saldo nasce com reserva zerada, e ela não vai a negativo', () => {
  it('a linha criada pelo movimento tem `quantity_allocated` = 0', async () => {
    // A dívida que a `0030` declarou no cabeçalho de `stock_balances` virou
    // coluna. Zero é o valor certo para tudo o que já existe: nada foi
    // separado, e disponível == `qty` até a F3 reservar a primeira peça.
    const reserva = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ quantity_allocated: string }>(
        'SELECT quantity_allocated FROM stock_balances WHERE variant_id = $1',
        [banco.cenario.varianteUva],
      )
      return rows[0]?.quantity_allocated
    })
    expect(Number(reserva)).toBe(0)
  })

  it('reserva negativa é recusada — ao contrário do saldo, que pode ser negativo', async () => {
    // A assimetria é decisão, não descuido: `qty` negativo é rotina de loja
    // (venda sai antes de a nota entrar) e por isso ficou sem CHECK na `0030`;
    // reserva negativa não é estado nenhum — é subtração a mais numa liberação.
    const erro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      try {
        await cliente.query(
          'UPDATE stock_balances SET quantity_allocated = -1 WHERE variant_id = $1',
          [banco.cenario.varianteUva],
        )
        return undefined
      } catch (e) {
        return e as Error
      }
    })
    expect(erro?.message).toContain('ck_stock_balances_reserva_nao_negativa')
  })

  it('reservar MAIS do que se tem é aceito — quem decide isso é a operação', async () => {
    // Duas vendas prometendo a mesma peça acontece, e a carga do legado chega
    // como está. Fechar no banco deixaria a carga sem caminho de entrada; quem
    // tem a informação para recusar é a operação de reserva, com o pedido na
    // mão.
    const ficou = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ qty: string; quantity_allocated: string }>(
        `UPDATE stock_balances SET quantity_allocated = qty + 1000
          WHERE variant_id = $1 RETURNING qty, quantity_allocated`,
        [banco.cenario.varianteUva],
      )
      return rows[0]
    })
    expect(Number(ficou?.quantity_allocated)).toBe(Number(ficou?.qty) + 1000)
  })
})
