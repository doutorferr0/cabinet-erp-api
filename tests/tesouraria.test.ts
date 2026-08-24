/**
 * As invariantes da tesouraria (`0065`, trilho G7 / issue api#112).
 *
 * Nenhum caso aqui passa por rota, e não é omissão: o contrato do front não
 * declara tesouraria, então rota não existe. O que se prova é o que o contrato
 * NÃO decide — que o BANCO recusa os dois estados impossíveis do módulo:
 *
 *   1. transferência pela metade (um lançamento sem o outro);
 *   2. lançamento retroativo dentro de período já fechado.
 *
 * As duas moram no banco de propósito. A transação da borda já desfaz tudo
 * quando o segundo INSERT estoura — é o caminho normal, e ele funciona. O que
 * ela não cobre é o caminho que ainda não existe: importação, carga do legado, o
 * handler que amanhã alguém escreve sem envolver os dois lados. Por isso os
 * casos abaixo escrevem SQL cru: eles exercitam exatamente o chamador que não
 * passa pelo módulo.
 *
 * O outro nível está em `tests/tesouraria-modulo.test.ts`, e os dois não se
 * substituem: aqui se prova que o BANCO recusa; lá, que o módulo recusa ANTES e
 * com a mensagem que a tela vai ler.
 *
 * Todo teste conecta com a identidade de RUNTIME, como a bateria de isolamento —
 * contra o dono, `FORCE ROW LEVEL SECURITY` não estaria sendo exercido.
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco()
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. a transferência é um par, e par não tem metade -------------------------

describe('1. o par da transferência', () => {
  it('as duas pernas juntas COMMITAM', async () => {
    // O positivo vem primeiro, e é ele que faz o negativo significar alguma
    // coisa: sem este caso, uma conferência que recusasse TODA transferência
    // passaria nos quatro testes seguintes.
    const { abacaxi } = banco.cenario
    const origem = await conta(abacaxi)
    const destino = await caixa(abacaxi)

    const id = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const transferencia = await criarTransferencia(cliente, abacaxi, 25000)
      await perna(cliente, abacaxi, transferencia, { conta: origem, sentido: 'out', valor: 25000 })
      await perna(cliente, abacaxi, transferencia, { caixa: destino, sentido: 'in', valor: 25000 })
      return transferencia
    })

    const pernas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM cash_movements WHERE transfer_id = $1',
        [id],
      )
      return rows[0]?.n
    })
    expect(pernas).toBe(2)
  })

  it('só a saída: o COMMIT é recusado', async () => {
    // **É no COMMIT que a recusa aparece, e é esse o ponto do
    // `DEFERRABLE INITIALLY DEFERRED`.** Um trigger normal rodaria no INSERT do
    // cabeçalho, quando nenhuma perna existe ainda, e recusaria toda
    // transferência — inclusive a do caso acima.
    const { abacaxi } = banco.cenario
    const origem = await conta(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 10000)
        await perna(cliente, abacaxi, transferencia, {
          conta: origem,
          sentido: 'out',
          valor: 10000,
        })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('exatamente uma saída e uma entrada')
  })

  it('o cabeçalho sozinho, sem perna nenhuma, também é recusado', async () => {
    // O caso que o próprio setup de um teste de FK produziu quando este módulo
    // foi escrito: gravar o cabeçalho e esquecer as duas pernas. A conferência
    // adiada derrubou o COMMIT — a garantia funcionou contra quem a escreveu
    // antes de funcionar contra qualquer outra coisa.
    const { abacaxi } = banco.cenario
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) => criarTransferencia(cliente, abacaxi, 700)),
    )
    expect(erro.code).toBe('CB001')
  })

  it('duas saídas não formam par', async () => {
    // Dois lançamentos existem, a contagem bate em 2, e mesmo assim o dinheiro
    // sumiu das duas contas. Contar pernas sem olhar o SENTIDO deixaria isto
    // passar.
    const { abacaxi } = banco.cenario
    const a = await conta(abacaxi)
    const b = await caixa(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 4000)
        await perna(cliente, abacaxi, transferencia, { conta: a, sentido: 'out', valor: 4000 })
        await perna(cliente, abacaxi, transferencia, { caixa: b, sentido: 'out', valor: 4000 })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('exatamente uma saída e uma entrada')
  })

  it('as duas pernas têm de mover o MESMO valor', async () => {
    // Par formado, sentidos certos, e a diferença entre as duas pernas é dinheiro
    // criado do nada. É o defeito que a conferência existe para impedir, escrito
    // de outro jeito.
    const { abacaxi } = banco.cenario
    const a = await conta(abacaxi)
    const b = await caixa(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 4000)
        await perna(cliente, abacaxi, transferencia, { conta: a, sentido: 'out', valor: 4000 })
        await perna(cliente, abacaxi, transferencia, { caixa: b, sentido: 'in', valor: 3999 })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('mesmo valor')
  })

  it('só a ENTRADA é o meio par que CRIA dinheiro, e ele também não fica', async () => {
    // Espelho do caso da saída solta, e o pior dos dois: meio par com só a saída
    // faz o dinheiro sumir, e alguém abre chamado no mesmo dia; meio par com só a
    // entrada faz o dinheiro APARECER no destino sem ter saído de lugar nenhum, e
    // o extrato fecha bonito nos dois lugares em que alguém olha. `entradas <> 1`
    // pelo lado que nenhum caso media.
    const { abacaxi } = banco.cenario
    const destino = await caixa(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 2222)
        await perna(cliente, abacaxi, transferencia, {
          caixa: destino,
          sentido: 'in',
          valor: 2222,
        })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('exatamente uma saída e uma entrada')
  })

  it('a saída gravada DUAS vezes não vira par, mesmo com a entrada no lugar', async () => {
    // `saidas <> 1` pelo lado de cima: a importação que reprocessa o arquivo, ou
    // o retry que grava a perna de novo. O par "existe", os dois sentidos estão
    // lá, e o dinheiro sai duas vezes — a conferência CONTA as pernas em vez de
    // perguntar se elas existem, e é essa diferença que este caso segura.
    const { abacaxi } = banco.cenario
    const origem = await conta(abacaxi)
    const destino = await caixa(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 4444)
        await perna(cliente, abacaxi, transferencia, { conta: origem, sentido: 'out', valor: 4444 })
        await perna(cliente, abacaxi, transferencia, { conta: origem, sentido: 'out', valor: 4444 })
        await perna(cliente, abacaxi, transferencia, { caixa: destino, sentido: 'in', valor: 4444 })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('exatamente uma saída e uma entrada')
  })

  it('par com o mesmo valor em DIAS diferentes morre no COMMIT', async () => {
    // A outra metade de `fora > 0`, e a que nenhum caso exercitava: os dois lados
    // com o valor certo, em dias diferentes. O par fecha na soma do MÊS e mente
    // no DIA — entre a saída e a entrada o dinheiro não está em conta nenhuma —,
    // e dia de caixa é justamente a grandeza que o fechamento confere. Sem este
    // caso, apagar `m.occurred_on <> NEW.occurred_on` do trigger deixa a bateria
    // verde.
    const { abacaxi } = banco.cenario
    const origem = await conta(abacaxi)
    const destino = await caixa(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 3333)
        await perna(cliente, abacaxi, transferencia, { conta: origem, sentido: 'out', valor: 3333 })
        await perna(cliente, abacaxi, transferencia, {
          caixa: destino,
          sentido: 'in',
          valor: 3333,
          diasDepois: 1,
        })
      }),
    )
    expect(erro.code).toBe('CB001')
    expect(erro.message).toContain('mesma data')
  })

  it('a transferência nas QUATRO direções é aceita', async () => {
    // caixa→caixa, caixa→banco, banco→caixa, banco→banco. O par exclusivo de
    // `cash_movements` tem de aceitar as quatro combinações — uma trava que só
    // soubesse lidar com banco de um lado recusaria metade do uso real.
    const { abacaxi } = banco.cenario
    const contaA = await conta(abacaxi)
    const contaB = await conta(abacaxi)
    const caixaA = await caixa(abacaxi)
    const caixaB = await caixa(abacaxi)

    const direcoes = [
      [{ caixa: caixaA }, { caixa: caixaB }],
      [{ caixa: caixaA }, { conta: contaA }],
      [{ conta: contaA }, { caixa: caixaA }],
      [{ conta: contaA }, { conta: contaB }],
    ] as const

    for (const [de, para] of direcoes) {
      const id = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        const transferencia = await criarTransferencia(cliente, abacaxi, 1500)
        await perna(cliente, abacaxi, transferencia, { ...de, sentido: 'out', valor: 1500 })
        await perna(cliente, abacaxi, transferencia, { ...para, sentido: 'in', valor: 1500 })
        return transferencia
      })
      expect(id).toBeTruthy()
    }
  })
})

// --- 2. período fechado não recebe lançamento ---------------------------------

describe('2. a trava do período fechado', () => {
  it('lançamento DEPOIS da data fechada passa', async () => {
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    await fechar(abacaxi, { conta: alvo }, '2026-01-31')

    const id = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_movements
           (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
         VALUES ($1, $2, 'in', 100, DATE '2026-02-01', 'Dia seguinte') RETURNING id`,
        [abacaxi, alvo],
      )
      return rows[0]?.id
    })
    expect(id).toBeTruthy()
  })

  it('lançamento DENTRO do período fechado é recusado', async () => {
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    await fechar(abacaxi, { conta: alvo }, '2026-01-31')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
           VALUES ($1, $2, 'in', 100, DATE '2026-01-15', 'Retroativo')`,
          [abacaxi, alvo],
        ),
      ),
    )
    // `55000`, e não o `CB001` do par: a saída da tela é outra. Período fechado
    // se resolve mudando a DATA; par incompleto, corrigindo o CÓDIGO.
    expect(erro.code).toBe('55000')
    expect(erro.message).toContain('fechada até')
  })

  it('o PRÓPRIO dia fechado é recusado — a trava é inclusiva', async () => {
    // `closed_through` é o último dia CONFERIDO. Um `<` no lugar do `<=` deixaria
    // entrar lançamento no exato dia que o contador acabou de fechar, e a
    // diferença apareceria no relatório do dia seguinte.
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    await fechar(abacaxi, { conta: alvo }, '2026-03-31')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
           VALUES ($1, $2, 'out', 100, DATE '2026-03-31', 'No dia do fechamento')`,
          [abacaxi, alvo],
        ),
      ),
    )
    expect(erro.code).toBe('55000')
  })

  it('MOVER um lançamento para dentro do período fechado é recusado', async () => {
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const movimento = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_movements
           (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
         VALUES ($1, $2, 'in', 100, DATE '2026-05-10', 'Depois') RETURNING id`,
        [abacaxi, alvo],
      )
      return rows[0]?.id as string
    })
    await fechar(abacaxi, { conta: alvo }, '2026-04-30')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(`UPDATE cash_movements SET occurred_on = DATE '2026-04-01' WHERE id = $1`, [
          movimento,
        ]),
      ),
    )
    expect(erro.code).toBe('55000')
  })

  it('TIRAR um lançamento de dentro do período fechado também é recusado', async () => {
    // A metade que um trigger ingênuo esqueceria: conferir só `NEW.occurred_on`
    // deixaria o caminho de arrastar para fora do mês já conferido o lançamento
    // que estava lá. A conferência de ontem passaria a somar diferente, e nada
    // teria dado erro.
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const movimento = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_movements
           (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
         VALUES ($1, $2, 'in', 100, DATE '2026-06-10', 'Dentro do que será fechado')
         RETURNING id`,
        [abacaxi, alvo],
      )
      return rows[0]?.id as string
    })
    await fechar(abacaxi, { conta: alvo }, '2026-06-30')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(`UPDATE cash_movements SET occurred_on = DATE '2026-07-01' WHERE id = $1`, [
          movimento,
        ]),
      ),
    )
    expect(erro.code).toBe('55000')
  })

  it('o fechamento de UMA conta não trava a outra', async () => {
    // Fechar é por conta, não por empresa. Se a trava lesse o fechamento de
    // qualquer conta, fechar o caixa pararia o banco — e o operador veria uma
    // recusa que nada do que ele fez explica.
    const { abacaxi } = banco.cenario
    const fechada = await conta(abacaxi)
    const aberta = await conta(abacaxi)
    await fechar(abacaxi, { conta: fechada }, '2026-08-31')

    const id = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_movements
           (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
         VALUES ($1, $2, 'in', 100, DATE '2026-08-01', 'Na conta aberta') RETURNING id`,
        [abacaxi, aberta],
      )
      return rows[0]?.id
    })
    expect(id).toBeTruthy()
  })
})

// --- 3. a origem do lançamento -------------------------------------------------

describe('3. de onde o dinheiro veio', () => {
  it('a parcela do documento é alcançável pelo ORDINAL', async () => {
    // **A correção que a conferência contra a `0048` tornou obrigatória.** As
    // parcelas do documento não têm `id` próprio: a PK de `order_installments` é
    // `(tenant_id, order_id, number)`. Com `source_id` sozinho, "recebi a 3ª de
    // 6" seria indistinguível de "entrou dinheiro do pedido X" — e num documento
    // parcelado essa é a única pergunta que importa.
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const documento = randomUUID()

    const lidos = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      for (const numero of [1, 2, 3]) {
        await cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, source_id, source_number, description)
           VALUES ($1, $2, 'in', 5000, CURRENT_DATE, 'installment', $3, $4, $5)`,
          [abacaxi, alvo, documento, numero, `Parcela ${numero}`],
        )
      }
      const { rows } = await cliente.query<{ source_number: number }>(
        `SELECT source_number FROM cash_movements
          WHERE source_type = 'installment' AND source_id = $1 AND source_number = 3`,
        [documento],
      )
      return rows
    })
    expect(lidos).toHaveLength(1)
    expect(lidos[0]?.source_number).toBe(3)
  })

  it('ordinal fora de `installment` é recusado', async () => {
    // Número solto ao lado de um documento que não tem linha numerada é o tipo de
    // coluna que alguém preenche "porque estava lá".
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, source_id, source_number, description)
           VALUES ($1, $2, 'in', 100, CURRENT_DATE, 'sale', $3, 2, 'Venda com ordinal')`,
          [abacaxi, alvo, randomUUID()],
        ),
      ),
    )
    expect(erro.message).toContain('ck_cash_movements_parcela')
  })

  it('`installment` SEM ordinal é recusado', async () => {
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, source_id, description)
           VALUES ($1, $2, 'in', 100, CURRENT_DATE, 'installment', $3, 'Sem ordinal')`,
          [abacaxi, alvo, randomUUID()],
        ),
      ),
    )
    expect(erro.message).toContain('ck_cash_movements_parcela')
  })

  it('`commission` é termo do vocabulário', async () => {
    // A `0044` fez o fechamento de comissão gerar conta a pagar. Sem este termo o
    // pagamento dela cairia em `manual` — que é o termo que declara "ninguém sabe
    // de onde veio".
    const { abacaxi } = banco.cenario
    const alvo = await caixa(abacaxi)
    const id = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_movements
           (tenant_id, cash_register_id, direction, amount_cents, occurred_on,
            source_type, source_id, description)
         VALUES ($1, $2, 'out', 90000, CURRENT_DATE, 'commission', $3, 'Fechamento pago')
         RETURNING id`,
        [abacaxi, alvo, randomUUID()],
      )
      return rows[0]?.id
    })
    expect(id).toBeTruthy()
  })

  it('origem sem documento, e documento sem origem, são os dois recusados', async () => {
    // O par tipado da `0035`: `sale` sem dizer QUAL venda é o buraco de antes com
    // um rótulo por cima, e `manual` com documento é origem inventada.
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)

    const semDocumento = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, description)
           VALUES ($1, $2, 'in', 100, CURRENT_DATE, 'sale', 'Venda sem venda')`,
          [abacaxi, alvo],
        ),
      ),
    )
    expect(semDocumento.message).toContain('ck_cash_movements_origem_completa')

    const manualComDocumento = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, source_id, description)
           VALUES ($1, $2, 'in', 100, CURRENT_DATE, 'manual', $3, 'Manual com documento')`,
          [abacaxi, alvo, randomUUID()],
        ),
      ),
    )
    expect(manualComDocumento.message).toContain('ck_cash_movements_origem_completa')
  })

  it('o movimento é de UMA conta — nem nenhuma, nem as duas', async () => {
    const { abacaxi } = banco.cenario
    const umaConta = await conta(abacaxi)
    const umCaixa = await caixa(abacaxi)

    const nenhuma = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, direction, amount_cents, occurred_on, description)
           VALUES ($1, 'in', 100, CURRENT_DATE, 'Sem conta')`,
          [abacaxi],
        ),
      ),
    )
    expect(nenhuma.message).toContain('ck_cash_movements_uma_conta')

    const asDuas = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, cash_register_id, direction, amount_cents,
              occurred_on, description)
           VALUES ($1, $2, $3, 'in', 100, CURRENT_DATE, 'Nas duas')`,
          [abacaxi, umaConta, umCaixa],
        ),
      ),
    )
    expect(asDuas.message).toContain('ck_cash_movements_uma_conta')
  })

  it('valor zero ou negativo não é lançamento', async () => {
    // O sinal mora em `direction`. Valor negativo faria o mesmo dinheiro aparecer
    // duas vezes na soma, com sinais que se cancelam num relatório e não no outro.
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    for (const valor of [0, -100]) {
      const erro = await capturar(() =>
        comEmpresa(banco.runtime, abacaxi, (cliente) =>
          cliente.query(
            `INSERT INTO cash_movements
               (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
             VALUES ($1, $2, 'in', $3, CURRENT_DATE, 'Valor impossível')`,
            [abacaxi, alvo, valor],
          ),
        ),
      )
      expect(erro.message).toContain('ck_cash_movements_valor')
    }
  })

  it('conciliação pela metade é recusada', async () => {
    const { abacaxi } = banco.cenario
    const alvo = await conta(abacaxi)
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              reconciled_at, description)
           VALUES ($1, $2, 'in', 100, CURRENT_DATE, now(), 'Conferido por ninguém')`,
          [abacaxi, alvo],
        ),
      ),
    )
    expect(erro.message).toContain('ck_cash_movements_conciliacao')
  })
})

// --- apoio ---------------------------------------------------------------------

type Erro = Error & { code?: string }

async function capturar(trabalho: () => Promise<unknown>): Promise<Erro> {
  try {
    await trabalho()
  } catch (erro) {
    return erro as Erro
  }
  throw new Error('esperava erro, e a operação passou')
}

/** Banco e agência são da ORGANIZAÇÃO — sem `tenant_id`, sem `comEmpresa`. */
async function agencia(): Promise<string> {
  const marca = randomUUID().replaceAll('-', '').slice(0, 6)
  const { rows: bancos } = await banco.dono.query<{ id: string }>(
    `INSERT INTO banks (code, name) VALUES ($1, $2) RETURNING id`,
    [`T${marca}`, `Banco ${marca}`],
  )
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO bank_branches (bank_id, number, name) VALUES ($1, $2, $3) RETURNING id`,
    [bancos[0]?.id, marca.slice(0, 4), `Agência ${marca}`],
  )
  return rows[0]?.id as string
}

async function conta(empresa: string): Promise<string> {
  const branch = await agencia()
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO bank_accounts (tenant_id, branch_id, number, name)
       VALUES ($1, $2, $3, 'Conta') RETURNING id`,
      [empresa, branch, randomUUID().slice(0, 8)],
    )
    return rows[0]?.id as string
  })
}

async function caixa(empresa: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cash_registers (tenant_id, code, name) VALUES ($1, $2, 'Caixa') RETURNING id`,
      [empresa, randomUUID().slice(0, 8)],
    )
    return rows[0]?.id as string
  })
}

async function fechar(
  empresa: string,
  alvo: { conta?: string; caixa?: string },
  ate: string,
): Promise<void> {
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO treasury_closings
         (tenant_id, bank_account_id, cash_register_id, closed_through)
       VALUES ($1, $2, $3, $4::date)`,
      [empresa, alvo.conta ?? null, alvo.caixa ?? null, ate],
    )
  })
}

type Cliente = { query: (texto: string, valores?: unknown[]) => Promise<{ rows: unknown[] }> }

async function criarTransferencia(
  cliente: Cliente,
  empresa: string,
  valor: number,
): Promise<string> {
  const { rows } = (await cliente.query(
    `INSERT INTO cash_transfers (tenant_id, occurred_on, amount_cents, description)
     VALUES ($1, CURRENT_DATE, $2, 'Transferência') RETURNING id`,
    [empresa, valor],
  )) as { rows: Array<{ id: string }> }
  return rows[0]?.id as string
}

async function perna(
  cliente: Cliente,
  empresa: string,
  transferencia: string,
  lado: {
    conta?: string
    caixa?: string
    sentido: 'in' | 'out'
    valor: number
    /** Dias de distância do cabeçalho. Zero — o padrão — é o par bem formado. */
    diasDepois?: number
  },
): Promise<void> {
  await cliente.query(
    `INSERT INTO cash_movements
       (tenant_id, bank_account_id, cash_register_id, direction, amount_cents,
        occurred_on, source_type, transfer_id, description)
     VALUES ($1, $2, $3, $4, $5, CURRENT_DATE + $7::int, 'transfer', $6, 'Perna')`,
    [
      empresa,
      lado.conta ?? null,
      lado.caixa ?? null,
      lado.sentido,
      lado.valor,
      transferencia,
      lado.diasDepois ?? 0,
    ],
  )
}
