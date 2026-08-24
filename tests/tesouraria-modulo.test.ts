/**
 * O MÓDULO da tesouraria — o caminho que a rota vai usar quando existir.
 *
 * `tests/tesouraria.test.ts` prova o outro nível: o que o BANCO recusa sozinho,
 * em SQL cru, para o chamador que não passa por aqui — importação, carga do
 * legado, o handler que amanhã alguém escreve. Os dois arquivos medem as mesmas
 * duas invariantes (par completo e período fechado) e NÃO se substituem: uma
 * prova que só exercita o módulo não distingue "o banco garante" de "o nosso
 * código lembrou", e uma que só exercita SQL cru não diz se o módulo produz a
 * mensagem que a tela vai ler.
 *
 * **Nenhum caso toca em rota, e isso é o assunto do arquivo.** O contrato do
 * front não declara tesouraria, então não há operação, não há handler e não há
 * `Dto`. O que existe é tabela (`0065`), invariante e regra — e o módulo é a
 * camada entre elas e a rota que ainda não foi aberta.
 *
 * Quem mede política de RLS é `tests/isolamento.test.ts`, e é lá que o recorte
 * das cinco tabelas da `0065` mora. Os dois casos de recorte que aparecem aqui
 * são sobre o que o MÓDULO devolve quando a política esconde a linha —
 * `false` e lista vazia, nunca erro que revele a existência dela.
 */

import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import type { ContaDeDinheiro } from '../src/modules/tesouraria/conta.ts'
import {
  FechamentoRetroativo,
  fecharPeriodo,
  PeriodoFechado,
  ultimoDiaFechado,
} from '../src/modules/tesouraria/fechamento.ts'
import { extrato, fluxoRealizado } from '../src/modules/tesouraria/fluxo.ts'
import {
  conciliar,
  lancar,
  OrdinalInvalido,
  ValorInvalido,
} from '../src/modules/tesouraria/movimento.ts'
import { TransferenciaCircular, transferir } from '../src/modules/tesouraria/transferencia.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

/** As contas do cenário. Sufixo por empresa para o recorte ficar legível. */
let contaA: ContaDeDinheiro
let caixaA: ContaDeDinheiro
let caixa2A: ContaDeDinheiro
let contaA2: ContaDeDinheiro
let contaB: ContaDeDinheiro
let agencia: string
let funcionario: string

/**
 * Datas FIXAS, e não `CURRENT_DATE`. O assunto de metade do arquivo é comparação
 * de dia — fechar até X e lançar em X-1 —, e data relativa faria o caso que roda
 * à meia-noite medir outra coisa.
 */
const HOJE = '2026-08-20'
const ONTEM = '2026-08-19'
const AMANHA = '2026-08-21'

beforeAll(async () => {
  banco = await subirBanco()
  funcionario = banco.cenario.funcionario

  // Banco e agência são da ORGANIZAÇÃO: uma vez só, para as duas empresas. O
  // `code` é sorteado porque `uq_banks_code` é global — código fixo colidiria
  // com o que outro arquivo (ou a semente) já tenha posto na mesma lista.
  const marca = randomUUID().replaceAll('-', '').slice(0, 6)
  agencia = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows: bancos } = await cliente.query<{ id: string }>(
      `INSERT INTO banks (code, name) VALUES ($1, $2) RETURNING id`,
      [marca, `Banco ${marca}`],
    )
    const bancoId = bancos[0]?.id
    if (bancoId === undefined) throw new Error('banco não semeado')
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO bank_branches (bank_id, number, digit, name)
       VALUES ($1, $2, '5', 'Centro') RETURNING id`,
      [bancoId, marca.slice(0, 4)],
    )
    const agenciaId = rows[0]?.id
    if (agenciaId === undefined) throw new Error('agência não semeada')
    return agenciaId
  })

  contaA = { tipo: 'banco', id: await semearConta(banco.cenario.abacaxi, '11111', 100_000) }
  contaA2 = { tipo: 'banco', id: await semearConta(banco.cenario.abacaxi, '22222', 0) }
  contaB = { tipo: 'banco', id: await semearConta(banco.cenario.uva, '33333', 0) }
  caixaA = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'FRENTE', 50_000) }
  caixa2A = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'FUNDOS', 0) }
}, 180_000)

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. a transferência é um PAR, nas quatro direções --------------------------

describe('1. a transferência é um PAR, nas quatro direções', () => {
  const direcoes: ReadonlyArray<[string, () => [ContaDeDinheiro, ContaDeDinheiro]]> = [
    ['caixa → caixa', () => [caixaA, caixa2A]],
    ['caixa → banco', () => [caixaA, contaA]],
    ['banco → caixa', () => [contaA, caixaA]],
    ['banco → banco', () => [contaA, contaA2]],
  ]

  for (const [nome, contas] of direcoes) {
    it(`${nome}: grava saída e entrada, ligadas ao mesmo cabeçalho`, async () => {
      // As quatro são o mesmo código, e é essa a razão de `ContaDeDinheiro` ser
      // união em vez de dois parâmetros opcionais: sem ela, `transferir` teria
      // quatro assinaturas e a quarta seria a que ninguém testa.
      const [de, para] = contas()
      const feito = await naEmpresaA(async (cliente) =>
        transferir(cliente, banco.cenario.abacaxi, {
          de,
          para,
          valorEmCentavos: 1_000,
          dia: HOJE,
          descricao: `teste ${nome}`,
          colaboradorId: funcionario,
        }),
      )

      const lados = await naEmpresaA(async (cliente) => {
        const { rows } = await cliente.query<{
          id: string
          direction: string
          source_type: string
          amount_cents: string
        }>(
          `SELECT id, direction, source_type, amount_cents::text AS amount_cents
             FROM cash_movements WHERE transfer_id = $1 ORDER BY direction`,
          [feito.id],
        )
        return rows
      })

      expect(lados).toHaveLength(2)
      expect(lados.map((l) => l.direction)).toEqual(['in', 'out'])
      // A origem sai TIPADA, e não como lançamento manual: é o que permite ao
      // estorno achar as duas pernas sem casar texto de descrição.
      expect(lados.every((l) => l.source_type === 'transfer')).toBe(true)
      expect(lados.every((l) => l.amount_cents === '1000')).toBe(true)
      expect(new Set([feito.saidaId, feito.entradaId])).toEqual(new Set(lados.map((l) => l.id)))
    })
  }

  it('transferir para a MESMA conta é recusado antes de gravar qualquer coisa', async () => {
    // O par que o banco ACEITARIA — saída e entrada, mesmo valor, mesmo dia — e
    // que não move dinheiro nenhum, só papelada. É recusa de domínio, e por isso
    // ela mora no módulo: nenhum CHECK da `0065` a pega.
    await expect(
      naEmpresaA(async (cliente) =>
        transferir(cliente, banco.cenario.abacaxi, {
          de: caixaA,
          para: { tipo: 'caixa', id: caixaA.id },
          valorEmCentavos: 500,
          dia: HOJE,
          descricao: 'circular',
        }),
      ),
    ).rejects.toBeInstanceOf(TransferenciaCircular)
  })

  it('valor zero ou fracionado não é dinheiro', async () => {
    // `10.5` é o que o CHECK do banco NÃO pega: `amount_cents > 0` aceita, e o
    // `bigint` arredonda calado. Centavo com fração é arredondamento adiado, e
    // ele reaparece na conciliação como diferença de um centavo.
    for (const valor of [0, -100, 10.5]) {
      await expect(
        naEmpresaA(async (cliente) =>
          transferir(cliente, banco.cenario.abacaxi, {
            de: caixaA,
            para: contaA,
            valorEmCentavos: valor,
            dia: HOJE,
            descricao: 'valor torto',
          }),
        ),
      ).rejects.toBeInstanceOf(ValorInvalido)
    }
  })
})

// --- 2. atomicidade pelo caminho normal ----------------------------------------

describe('2. falhando no SEGUNDO movimento, o primeiro não fica', () => {
  /**
   * A falha é injetada onde ela acontece de verdade: a conta de DESTINO é da
   * outra empresa, então a FK composta `fk_cash_movements_conta` recusa a segunda
   * perna — depois de o cabeçalho e a primeira perna já terem sido escritos na
   * transação.
   *
   * O que se mede não é o erro (ele é esperado); é o que sobrou depois dele.
   */
  it('o cabeçalho e a saída somem junto com a entrada que não entrou', async () => {
    const antes = await naEmpresaA(async (cliente) => contarTudo(cliente))

    await expect(
      naEmpresaA(async (cliente) =>
        transferir(cliente, banco.cenario.abacaxi, {
          de: caixaA,
          // Conta da empresa B: existe no banco, não existe DESTA empresa.
          para: contaB,
          valorEmCentavos: 7_777,
          dia: HOJE,
          descricao: 'a que não pode ficar pela metade',
        }),
      ),
    ).rejects.toThrow()

    const depois = await naEmpresaA(async (cliente) => contarTudo(cliente))
    expect(depois).toEqual(antes)

    // E, explicitamente: nenhum movimento com o valor da tentativa sobrou.
    const sobrou = await naEmpresaA(async (cliente) => {
      const { rows } = await cliente.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM cash_movements WHERE amount_cents = 7777`,
      )
      return Number(rows[0]?.n ?? '0')
    })
    expect(sobrou).toBe(0)
  })
})

// --- 3. o período fechado, pelo módulo -----------------------------------------

describe('3. o período fechado recusa lançamento retroativo', () => {
  it('fechar a conta trava o dia fechado e todos os anteriores', async () => {
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F1', 0) } as const

    await naEmpresaA(async (cliente) => {
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 1_000,
        dia: ONTEM,
        descricao: 'antes de fechar',
      })
      const feito = await fecharPeriodo(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        ate: HOJE,
        colaboradorId: funcionario,
      })
      expect(feito.fechadoAte).toBe(HOJE)
    })

    // O próprio dia fechado: `<=`, não `<`. Fechar "até 20/08" inclui o 20, que
    // é a leitura que o operador faz da tela.
    await expect(
      naEmpresaA(async (cliente) =>
        lancar(cliente, banco.cenario.abacaxi, {
          conta: caixa,
          sentido: 'in',
          valorEmCentavos: 100,
          dia: HOJE,
          descricao: 'no dia fechado',
        }),
      ),
    ).rejects.toBeInstanceOf(PeriodoFechado)

    // E um dia anterior a ele.
    await expect(
      naEmpresaA(async (cliente) =>
        lancar(cliente, banco.cenario.abacaxi, {
          conta: caixa,
          sentido: 'out',
          valorEmCentavos: 100,
          dia: ONTEM,
          descricao: 'retroativo',
        }),
      ),
    ).rejects.toBeInstanceOf(PeriodoFechado)

    // O dia seguinte segue aberto — fechar não é congelar a conta.
    const depois = await naEmpresaA(async (cliente) =>
      lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 100,
        dia: AMANHA,
        descricao: 'depois do fechamento',
      }),
    )
    expect(depois).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('o erro carrega a data pedida e a última fechada, não só a frase', async () => {
    // É por isto que o módulo confere ANTES do trigger, e não é redundância: o
    // trigger devolve `PostgresError` com uma frase de banco, e a tela precisa
    // dos dois dias em campo próprio para oferecer "lançar no primeiro dia
    // aberto" em vez de deixar o operador achar o limite por tentativa.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F2', 0) } as const
    await naEmpresaA(async (cliente) =>
      fecharPeriodo(cliente, banco.cenario.abacaxi, { conta: caixa, ate: HOJE }),
    )

    const erro = await naEmpresaA(async (cliente) =>
      lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 100,
        dia: ONTEM,
        descricao: 'x',
      }),
    ).catch((e: unknown) => e)

    expect(erro).toBeInstanceOf(PeriodoFechado)
    const problema = erro as PeriodoFechado
    expect(problema.diaPedido).toBe(ONTEM)
    expect(problema.fechadoAte).toBe(HOJE)
    expect(problema.conta.id).toBe(caixa.id)
  })

  it('o fechamento é POR CONTA — fechar o caixa não trava o banco', async () => {
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F5', 0) } as const
    const conta = {
      tipo: 'banco',
      id: await semearConta(banco.cenario.abacaxi, '99999', 0),
    } as const

    await naEmpresaA(async (cliente) =>
      fecharPeriodo(cliente, banco.cenario.abacaxi, { conta: caixa, ate: HOJE }),
    )

    const naOutra = await naEmpresaA(async (cliente) =>
      lancar(cliente, banco.cenario.abacaxi, {
        conta,
        sentido: 'in',
        valorEmCentavos: 100,
        dia: ONTEM,
        descricao: 'outra conta, outro fechamento',
      }),
    )
    expect(naOutra).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('a transferência confere as DUAS pontas contra o fechamento', async () => {
    // A ponta em que ninguém pensa: quem transfere está olhando para a conta de
    // onde o dinheiro SAI. Conferir só a origem deixaria entrar dinheiro em
    // conta já conferida — o mesmo lançamento retroativo por outra porta.
    const origem = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F6', 0) } as const
    const destino = {
      tipo: 'caixa',
      id: await semearCaixa(banco.cenario.abacaxi, 'F7', 0),
    } as const

    await naEmpresaA(async (cliente) =>
      fecharPeriodo(cliente, banco.cenario.abacaxi, { conta: destino, ate: HOJE }),
    )

    await expect(
      naEmpresaA(async (cliente) =>
        transferir(cliente, banco.cenario.abacaxi, {
          de: origem,
          para: destino,
          valorEmCentavos: 500,
          dia: ONTEM,
          descricao: 'entrando em conta fechada',
        }),
      ),
    ).rejects.toBeInstanceOf(PeriodoFechado)
  })

  it('fechar para trás do que já está fechado é recusado', async () => {
    // Fechamento é APPEND — a `0065` não dá `UPDATE` nem `DELETE` em
    // `treasury_closings`. Uma linha para trás não muda o `max()` e daria ao
    // operador a impressão de ter desfeito o fechamento anterior.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F8', 0) } as const
    await naEmpresaA(async (cliente) =>
      fecharPeriodo(cliente, banco.cenario.abacaxi, { conta: caixa, ate: HOJE }),
    )
    await expect(
      naEmpresaA(async (cliente) =>
        fecharPeriodo(cliente, banco.cenario.abacaxi, { conta: caixa, ate: ONTEM }),
      ),
    ).rejects.toBeInstanceOf(FechamentoRetroativo)

    // E o limite continua onde estava.
    const limite = await naEmpresaA(async (cliente) => ultimoDiaFechado(cliente, caixa))
    expect(limite).toBe(HOJE)
  })

  it('conta nunca fechada não tem limite nenhum', async () => {
    // `null`, e não a data de hoje nem o começo dos tempos: é `null` que faz
    // `exigirPeriodoAberto` sair sem comparar nada.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'F9', 0) } as const
    const limite = await naEmpresaA(async (cliente) => ultimoDiaFechado(cliente, caixa))
    expect(limite).toBeNull()
  })
})

// --- 4. a origem do lançamento -------------------------------------------------

describe('4. de onde o dinheiro veio, escrito no TIPO', () => {
  it('a parcela grava documento e ORDINAL; a baixa grava só o documento', async () => {
    // As parcelas do documento não têm `id` próprio (a PK de `order_installments`
    // é `(tenant_id, order_id, number)`), então "recebi a 3ª de 6" só é
    // representável com o par documento + ordinal. As outras origens não têm
    // linha numerada, e o `ck_cash_movements_parcela` recusa ordinal fora dali.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'O1', 0) } as const
    const documento = randomUUID()

    const [parcela, baixa] = await naEmpresaA(async (cliente) => [
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 3_000,
        dia: HOJE,
        descricao: '3ª de 6',
        origem: { tipo: 'installment', documentoId: documento, parcela: 3 },
      }),
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 4_000,
        dia: HOJE,
        descricao: 'baixa de título',
        origem: { tipo: 'settlement', documentoId: documento },
      }),
    ])

    const linhas = await naEmpresaA(async (cliente) => {
      const { rows } = await cliente.query<{
        id: string
        source_type: string
        source_id: string | null
        source_number: number | null
      }>(
        `SELECT id, source_type, source_id, source_number
           FROM cash_movements WHERE id = ANY($1::uuid[]) ORDER BY amount_cents`,
        [[parcela, baixa]],
      )
      return rows
    })

    expect(linhas).toEqual([
      { id: parcela, source_type: 'installment', source_id: documento, source_number: 3 },
      { id: baixa, source_type: 'settlement', source_id: documento, source_number: null },
    ])
  })

  it('parcela zero ou fracionada não é ordinal', async () => {
    // O CHECK do banco (`ck_cash_movements_parcela_positiva`) pega o zero e
    // arredonda a fração calado. Quem recusa a fração é o módulo — e a mensagem
    // fala de parcela, não de constraint.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'O2', 0) } as const
    for (const ordinal of [0, -1, 1.5]) {
      await expect(
        naEmpresaA(async (cliente) =>
          lancar(cliente, banco.cenario.abacaxi, {
            conta: caixa,
            sentido: 'in',
            valorEmCentavos: 100,
            dia: HOJE,
            descricao: 'ordinal torto',
            origem: { tipo: 'installment', documentoId: randomUUID(), parcela: ordinal },
          }),
        ),
      ).rejects.toBeInstanceOf(OrdinalInvalido)
    }
  })
})

// --- 5. conciliação ------------------------------------------------------------

describe('5. conciliação', () => {
  it('marca conferido uma vez, e a segunda não reescreve quem conferiu', async () => {
    // O `WHERE reconciled_at IS NULL` é o que faz disto um passo que só acontece
    // uma vez. Sem ele, conciliar em lote sobrescreveria a autoria de tudo o que
    // já estava conferido.
    const caixa = { tipo: 'caixa', id: await semearCaixa(banco.cenario.abacaxi, 'C1', 0) } as const
    const movimento = await naEmpresaA(async (cliente) =>
      lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 300,
        dia: HOJE,
        descricao: 'a conferir',
      }),
    )

    const primeira = await naEmpresaA(async (cliente) => conciliar(cliente, movimento, funcionario))
    const segunda = await naEmpresaA(async (cliente) => conciliar(cliente, movimento, funcionario))

    expect(primeira).toBe(true)
    expect(segunda).toBe(false)
  })

  it('movimento de outra empresa não se deixa conciliar — nem se sabe que existe', async () => {
    // `false`, e não erro: "movimento de outra empresa" e "movimento que não
    // existe" merecem a mesma resposta. Quem pergunta por um id que não enxerga
    // não deve descobrir pela mensagem que ele existe em outro lugar.
    const daOutra = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) =>
      lancar(cliente, banco.cenario.uva, {
        conta: contaB,
        sentido: 'in',
        valorEmCentavos: 400,
        dia: HOJE,
        descricao: 'da empresa B',
      }),
    )

    const daqui = await naEmpresaA(async (cliente) => conciliar(cliente, daOutra, funcionario))
    expect(daqui).toBe(false)
  })
})

// --- 6. extrato e fluxo realizado ----------------------------------------------

describe('6. extrato e fluxo realizado', () => {
  it('o extrato parte do saldo de abertura e soma o que veio antes do período', async () => {
    // Saldo é CONTA, não coluna: `opening_balance_cents` mais a soma dos
    // movimentos. O caso mede as duas pontas do "antes" — a abertura (10.000) e
    // o que se moveu fora do período pedido (5.000).
    const caixa = {
      tipo: 'caixa',
      id: await semearCaixa(banco.cenario.abacaxi, 'E1', 10_000),
    } as const

    await naEmpresaA(async (cliente) => {
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 5_000,
        dia: ONTEM,
        descricao: 'antes do período',
      })
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'in',
        valorEmCentavos: 2_000,
        dia: HOJE,
        descricao: 'dentro',
      })
      await lancar(cliente, banco.cenario.abacaxi, {
        conta: caixa,
        sentido: 'out',
        valorEmCentavos: 500,
        dia: HOJE,
        descricao: 'dentro, saindo',
      })
    })

    const lido = await naEmpresaA(async (cliente) =>
      extrato(cliente, caixa, { de: HOJE, ate: AMANHA }),
    )

    expect(lido.saldoAnteriorEmCentavos).toBe(15_000)
    expect(lido.linhas).toHaveLength(2)
    expect(lido.saldoFinalEmCentavos).toBe(16_500)
  })

  it('o fluxo agrega por mês e o líquido zera a transferência interna', async () => {
    // Julho de 2026, na empresa B, que não é usada por mais nenhum caso de fluxo
    // — período próprio para o agregado medir só o que este teste semeou.
    const empresa = banco.cenario.uva
    const caixa1 = { tipo: 'caixa', id: await semearCaixa(empresa, 'X1', 0) } as const
    const caixa2 = { tipo: 'caixa', id: await semearCaixa(empresa, 'X2', 0) } as const

    await comEmpresa(banco.runtime, empresa, async (cliente) => {
      await lancar(cliente, empresa, {
        conta: caixa1,
        sentido: 'in',
        valorEmCentavos: 90_000,
        dia: '2026-07-15',
        descricao: 'venda de julho',
      })
      await transferir(cliente, empresa, {
        de: caixa1,
        para: caixa2,
        valorEmCentavos: 30_000,
        dia: '2026-07-20',
        descricao: 'sangria',
      })
    })

    const linhas = await comEmpresa(banco.runtime, empresa, async (cliente) =>
      fluxoRealizado(cliente, { de: '2026-07-01', ate: '2026-07-31' }, 'mes'),
    )

    expect(linhas).toHaveLength(1)
    const julho = linhas[0]
    expect(julho?.periodo).toBe('2026-07-01')
    // A transferência aparece dos dois lados — e é por isso que o líquido é a
    // venda, e não a venda mais a sangria. Filtrá-la fora faria a soma das
    // colunas parar de bater com o extrato.
    expect(julho?.entradasEmCentavos).toBe(120_000)
    expect(julho?.saidasEmCentavos).toBe(30_000)
    expect(julho?.liquidoEmCentavos).toBe(90_000)
  })

  it('o extrato de uma empresa não enxerga o movimento da outra', async () => {
    // Nenhuma das consultas de `fluxo.ts` leva `WHERE tenant_id`: quem recorta é
    // a política. Pedir o extrato de uma conta da empresa B de dentro da A tem de
    // devolver vazio, e não a linha dela.
    const lido = await naEmpresaA(async (cliente) =>
      extrato(cliente, contaB, { de: '2000-01-01', ate: '2100-01-01' }),
    )
    expect(lido.linhas).toEqual([])
    expect(lido.saldoAnteriorEmCentavos).toBe(0)
  })
})

// --- apoio ---------------------------------------------------------------------

/** Roda o trabalho na empresa A, que é onde quase tudo acontece. */
async function naEmpresaA<T>(trabalho: (cliente: PoolClient) => Promise<T>): Promise<T> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, trabalho)
}

async function semearConta(empresa: string, numero: string, abertura: number): Promise<string> {
  return await comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO bank_accounts (tenant_id, branch_id, number, name, opening_balance_cents)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [empresa, agencia, numero, `Conta ${numero}`, abertura],
    )
    const id = rows[0]?.id
    if (id === undefined) throw new Error('conta não semeada')
    return id
  })
}

async function semearCaixa(empresa: string, codigo: string, abertura: number): Promise<string> {
  return await comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cash_registers (tenant_id, code, name, opening_balance_cents)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [empresa, codigo, `Caixa ${codigo}`, abertura],
    )
    const id = rows[0]?.id
    if (id === undefined) throw new Error('caixa não semeado')
    return id
  })
}

async function contarTudo(cliente: PoolClient): Promise<Record<string, number>> {
  const saida: Record<string, number> = {}
  for (const tabela of ['cash_transfers', 'cash_movements']) {
    const { rows } = await cliente.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${tabela}`)
    saida[tabela] = Number(rows[0]?.n ?? '0')
  }
  return saida
}
