/**
 * Participação e comissão — o motor, a apuração e o fechamento.
 *
 * A metade de cima é aritmética pura e não toca banco: é onde a regra medida na
 * issue #118 fica legível. A metade de baixo conecta com a identidade de RUNTIME,
 * como toda a bateria, e prova o que só o banco pode provar — o congelamento e a
 * idempotência do refechamento.
 *
 * **O que este arquivo NÃO prova, e está dito na issue #118:** o operador
 * comparando o desconto da venda vem da FORMA do legado (PK que inclui o
 * percentual · o join com `Ven_DescontoPorc` · o irmão `ComPreCond_SimbDesc`),
 * confiança MÉDIA. O caso real conferido pelo user é o item do DoD que a fecha.
 * Os números daqui são sintéticos e exercitam a MECÂNICA, não um caso de
 * produção — quando o caso real chegar, ele entra como mais um `it`, e se
 * discordar, quem muda é linha de tabela: `operator` é dado.
 */

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { apurarPeriodo, somarPorPessoa } from '../src/modules/comissoes/apuracao.ts'
import {
  apurarParticipante,
  type Faixa,
  faixaCasa,
  percentualDoItem,
  valorDaParticipacao,
} from '../src/modules/comissoes/faixas.ts'
import { fecharPeriodo } from '../src/modules/comissoes/fechamento.ts'
import { porParticipante } from '../src/modules/comissoes/participacao.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

/** 1% na escala de 4 casas do contrato. */
const UM_PORCENTO = 10_000

const faixa = (
  grupo: string,
  operador: Faixa['operador'],
  desconto: number,
  percentual: number,
): Faixa => ({
  productGroup: grupo,
  operador,
  descontoDaFaixa: desconto,
  percentual,
})

// --- 1. o motor: qual faixa vale ---------------------------------------------

describe('1. a faixa casa contra o DESCONTO da venda', () => {
  it('os cinco operadores do vocabulário fechado comparam o que dizem', () => {
    const dez = 10 * UM_PORCENTO
    expect(faixaCasa(faixa('LUM', '<=', dez, 0), 5 * UM_PORCENTO)).toBe(true)
    expect(faixaCasa(faixa('LUM', '<=', dez, 0), 15 * UM_PORCENTO)).toBe(false)
    expect(faixaCasa(faixa('LUM', '>=', dez, 0), 15 * UM_PORCENTO)).toBe(true)
    expect(faixaCasa(faixa('LUM', '>', dez, 0), dez)).toBe(false)
    expect(faixaCasa(faixa('LUM', '<', dez, 0), dez)).toBe(false)
    expect(faixaCasa(faixa('LUM', '=', dez, 0), dez)).toBe(true)
  })

  it('MAIS DESCONTO, MENOS PARTICIPAÇÃO — a leitura da issue #118 §5.1', () => {
    // Duas faixas do mesmo grupo, que é a razão de `VendaIndicacaoGrupProd` ter
    // 232.415 linhas: até 10% de desconto o profissional leva 5%; acima disso,
    // 2%. É a regra que o caso real do DoD tem de reproduzir.
    const faixas = [
      faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 5 * UM_PORCENTO),
      faixa('LUMINARIA', '>', 10 * UM_PORCENTO, 2 * UM_PORCENTO),
    ]
    expect(percentualDoItem(faixas, 'LUMINARIA', 5 * UM_PORCENTO, 0)).toBe(5 * UM_PORCENTO)
    expect(percentualDoItem(faixas, 'LUMINARIA', 20 * UM_PORCENTO, 0)).toBe(2 * UM_PORCENTO)
  })

  it('grupo SEM faixa cai no percentual geral, e não em zero', () => {
    // O modo de falha mais caro possível seria pagar zero: grupo novo no catálogo
    // faria o profissional deixar de receber, sem erro nenhum em lugar nenhum.
    const faixas = [faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 5 * UM_PORCENTO)]
    expect(percentualDoItem(faixas, 'MATERIAL', 5 * UM_PORCENTO, 3 * UM_PORCENTO)).toBe(
      3 * UM_PORCENTO,
    )
    // Item sem grupo nenhum (a linha de serviço) também.
    expect(percentualDoItem(faixas, null, 5 * UM_PORCENTO, 3 * UM_PORCENTO)).toBe(3 * UM_PORCENTO)
  })

  it('entre faixas que casam, vale a DESENHADA para este desconto', () => {
    // `<= 10` e `<= 30` casam as duas com uma venda a 5%. O legado deixava isso
    // por conta da ordem de leitura — aqui a regra é explícita: a de menor
    // distância até o desconto da venda.
    const faixas = [
      faixa('LUMINARIA', '<=', 30 * UM_PORCENTO, 1 * UM_PORCENTO),
      faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 5 * UM_PORCENTO),
    ]
    expect(percentualDoItem(faixas, 'LUMINARIA', 5 * UM_PORCENTO, 0)).toBe(5 * UM_PORCENTO)
  })

  it('empate na distância paga o MENOR percentual', () => {
    // `>= 10` e `<= 10` com a venda em exatamente 10%: as duas casam e as duas
    // estão à distância zero. A casa não paga a mais por cadastro ambíguo.
    const faixas = [
      faixa('LUMINARIA', '>=', 10 * UM_PORCENTO, 5 * UM_PORCENTO),
      faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 2 * UM_PORCENTO),
    ]
    expect(percentualDoItem(faixas, 'LUMINARIA', 10 * UM_PORCENTO, 0)).toBe(2 * UM_PORCENTO)
  })
})

// --- 2. o motor: quanto isso vale em centavos ---------------------------------

describe('2. o valor, em centavos, arredondado meio-para-cima', () => {
  it('a metade sobe — como no orçamento, e pelo mesmo motivo', () => {
    // 333 centavos a 5% = 16,65 → 17. Truncar daria 16, e divergiria do
    // `Math.round` do front em um centavo por linha: a tela mostrando um número
    // e o banco outro, sem erro nenhum.
    expect(valorDaParticipacao(333n, 5 * UM_PORCENTO)).toBe(17n)
    expect(valorDaParticipacao(100_00n, 5 * UM_PORCENTO)).toBe(500n)
    expect(valorDaParticipacao(0n, 5 * UM_PORCENTO)).toBe(0n)
  })

  it('base grande não perde centavo — a conta anda em BigInt', () => {
    // 2 milhões de reais a 3,3333%: em `Number`, o produto intermediário
    // (200_000_000 × 33_333) passa de 2^53 e o resultado sai errado sem avisar.
    expect(valorDaParticipacao(200_000_000n, 33_333)).toBe(6_666_600n)
  })

  it('base negativa não tem leitura, e estoura em vez de pagar', () => {
    expect(() => valorDaParticipacao(-1n, UM_PORCENTO)).toThrow(RangeError)
  })
})

// --- 3. o motor: o documento inteiro, item a item -----------------------------

describe('3. a apuração é ITEM A ITEM, não sobre o total', () => {
  it('grupos diferentes no mesmo documento pagam percentuais diferentes', () => {
    // É a consequência direta de o percentual ser por grupo, e o motivo de o
    // legado ter 6,7 faixas por (documento × profissional). Um percentual médio
    // sobre o total daria outro número em todo documento misto.
    const faixas = [
      faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 5 * UM_PORCENTO),
      faixa('MATERIAL', '<=', 10 * UM_PORCENTO, 1 * UM_PORCENTO),
    ]
    const itens = [
      { productGroup: 'LUMINARIA', totalCents: 100_000n },
      { productGroup: 'MATERIAL', totalCents: 100_000n },
      // Serviço: sem grupo, cai no geral (2%).
      { productGroup: null, totalCents: 100_000n },
    ]
    const apurado = apurarParticipante(itens, faixas, 5 * UM_PORCENTO, 2 * UM_PORCENTO)

    expect(apurado.baseCents).toBe(300_000n)
    // 5.000 + 1.000 + 2.000
    expect(apurado.valorCents).toBe(8_000n)
    // E o efetivo é derivado: 8.000/300.000 = 2,6667%
    expect(apurado.percentualEfetivo).toBe(26_667)
  })

  it('o MESMO documento com mais desconto paga menos ao profissional', () => {
    const faixas = [
      faixa('LUMINARIA', '<=', 10 * UM_PORCENTO, 5 * UM_PORCENTO),
      faixa('LUMINARIA', '>', 10 * UM_PORCENTO, 2 * UM_PORCENTO),
    ]
    const itens = [{ productGroup: 'LUMINARIA', totalCents: 1_000_000n }]

    const pouco = apurarParticipante(itens, faixas, 5 * UM_PORCENTO, 0)
    const muito = apurarParticipante(itens, faixas, 20 * UM_PORCENTO, 0)

    expect(pouco.valorCents).toBe(50_000n)
    expect(muito.valorCents).toBe(20_000n)
    expect(muito.valorCents).toBeLessThan(pouco.valorCents)
  })

  it('documento sem item nenhum apura zero, e não estoura', () => {
    const vazio = apurarParticipante([], [], 0, 5 * UM_PORCENTO)
    expect(vazio.baseCents).toBe(0n)
    expect(vazio.valorCents).toBe(0n)
    // Sem base, o efetivo é o geral — dividir por zero seria o outro caminho.
    expect(vazio.percentualEfetivo).toBe(5 * UM_PORCENTO)
  })
})

// --- 4. contra o banco: congelamento, apuração e fechamento -------------------

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco()
})

afterAll(async () => {
  await banco?.encerrar()
})

describe('4. o perfil CONGELA no documento', () => {
  it('a faixa do cadastro vira cópia dentro do pedido', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoComDoisGrupos(abacaxi, '2026-03-10')

    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await perfilDoProfissional(cliente, abacaxi, parceiroAbacaxi)
    })

    const criado = await comEmpresa(banco.runtime, abacaxi, (cliente) =>
      porParticipante(cliente, abacaxi, pedido, {
        papel: 'professional',
        partnerId: parceiroAbacaxi,
      }),
    )

    // O perfil tinha DUAS faixas por grupo e uma geral; só as por grupo entram na
    // cópia — a geral virou o `percent` do participante.
    expect(criado.faixas).toBe(2)

    const gravado = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const p = await cliente.query<{ percent: number }>(
        'SELECT percent FROM order_participants WHERE id = $1',
        [criado.participantId],
      )
      const t = await cliente.query<{ product_group: string; percent: number }>(
        'SELECT product_group, percent FROM order_participant_tiers WHERE participant_id = $1 ORDER BY product_group',
        [criado.participantId],
      )
      return { geral: p.rows[0]?.percent, faixas: t.rows }
    })

    expect(gravado.geral).toBe(2 * UM_PORCENTO)
    expect(gravado.faixas).toEqual([
      { product_group: 'LUMINARIA', percent: 5 * UM_PORCENTO },
      { product_group: 'MATERIAL', percent: 1 * UM_PORCENTO },
    ])

    // **E o congelamento é congelamento:** mexer no cadastro depois não move o
    // documento. É o que impede o relatório de um período pago de mudar sozinho.
    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await cliente.query(
        `UPDATE commission_tiers SET percent = $1
          WHERE tenant_id = $2 AND partner_id = $3 AND product_group = 'LUMINARIA'`,
        [90 * UM_PORCENTO, abacaxi, parceiroAbacaxi],
      )
    })

    const depois = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const t = await cliente.query<{ percent: number }>(
        `SELECT percent FROM order_participant_tiers
          WHERE participant_id = $1 AND product_group = 'LUMINARIA'`,
        [criado.participantId],
      )
      return t.rows[0]?.percent
    })
    expect(depois).toBe(5 * UM_PORCENTO)
  })
})

describe('5. a apuração lê o que está congelado', () => {
  it('soma por pessoa o período pedido, e ignora venda cancelada', async () => {
    const { uva, parceiroUva, funcionario } = banco.cenario
    const dentro = await pedidoComDoisGrupos(uva, '2026-04-15')
    const fora = await pedidoComDoisGrupos(uva, '2026-05-20')
    const cancelado = await pedidoComDoisGrupos(uva, '2026-04-16')

    await comEmpresa(banco.dono, uva, async (cliente) => {
      await cliente.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [cancelado])
      await perfilDoProfissional(cliente, uva, parceiroUva)
    })

    for (const pedido of [dentro, fora, cancelado]) {
      await comEmpresa(banco.runtime, uva, (cliente) =>
        porParticipante(cliente, uva, pedido, { papel: 'professional', partnerId: parceiroUva }),
      )
      // O atendente entra com percentual explícito — o operador dizendo "nesta
      // venda é 1%" —, e é o que prova que os dois papéis apuram juntos.
      await comEmpresa(banco.runtime, uva, (cliente) =>
        porParticipante(
          cliente,
          uva,
          pedido,
          { papel: 'attendant', employeeId: funcionario },
          { percentualExplicito: UM_PORCENTO, principal: true },
        ),
      )
    }

    const ganhos = await comEmpresa(banco.runtime, uva, (cliente) =>
      apurarPeriodo(cliente, { de: '2026-04-01', ate: '2026-04-30' }),
    )

    // Só o documento de abril e não cancelado — dois participantes nele.
    expect(ganhos).toHaveLength(2)
    expect(ganhos.every((g) => g.orderId === dentro)).toBe(true)

    const profissional = ganhos.find((g) => g.papel === 'professional')
    // Base: 100.000 (luminária) + 100.000 (material) + 90.000 (serviço).
    expect(profissional?.baseCents).toBe(290_000n)
    // 5% + 1% + 2% (o serviço cai no geral) = 5.000 + 1.000 + 1.800
    expect(profissional?.valorCents).toBe(7_800n)

    const atendente = ganhos.find((g) => g.papel === 'attendant')
    // Sem faixa nenhuma: 1% sobre tudo, item a item.
    expect(atendente?.valorCents).toBe(2_900n)

    const porPessoa = somarPorPessoa(ganhos)
    expect(porPessoa).toHaveLength(2)
    expect(porPessoa.every((p) => p.documentos === 1)).toBe(true)
  })
})

describe('6. o fechamento não paga duas vezes', () => {
  it('fecha, refecha e recusa período sobreposto', async () => {
    const { abacaxi, parceiroAbacaxi, funcionario } = banco.cenario
    const pedido = await pedidoComDoisGrupos(abacaxi, '2026-06-10')

    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await perfilDoProfissional(cliente, abacaxi, parceiroAbacaxi)
    })
    await comEmpresa(banco.runtime, abacaxi, (cliente) =>
      porParticipante(cliente, abacaxi, pedido, {
        papel: 'professional',
        partnerId: parceiroAbacaxi,
      }),
    )

    const junho = { de: '2026-06-01', ate: '2026-06-30' }
    const primeiro = await comEmpresa(banco.runtime, abacaxi, (cliente) =>
      fecharPeriodo(cliente, abacaxi, junho, funcionario),
    )
    expect(primeiro.tipo).toBe('fechado')
    if (primeiro.tipo !== 'fechado') throw new Error('inalcançável')
    expect(primeiro.linhas).toBe(1)
    expect(primeiro.totalCents).toBe(7_800n)

    // 1. Refechar o MESMO período responde `ja-fechado` — nunca duplica.
    const segundo = await comEmpresa(banco.runtime, abacaxi, (cliente) =>
      fecharPeriodo(cliente, abacaxi, junho, funcionario),
    )
    expect(segundo.tipo).toBe('ja-fechado')

    // 2. E o período SOBREPOSTO, que é o acidente de verdade: datas diferentes,
    //    mesmo documento dentro. Quem recusa é o índice único da origem, não o
    //    código — e nada fica gravado, porque a transação inteira desfaz.
    const sobreposto = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await fecharPeriodo(
        cliente,
        abacaxi,
        { de: '2026-06-05', ate: '2026-07-05' },
        funcionario,
      )
      // Desfaz o que a tentativa gravou — é o que a borda faria com o request.
      await cliente.query('ROLLBACK')
      await cliente.query('BEGIN')
      return r
    })
    expect(sobreposto.tipo).toBe('origem-ja-paga')

    const linhas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ n: string }>(
        'SELECT count(*) AS n FROM commission_closing_entries',
      )
      return Number(rows[0]?.n)
    })
    expect(linhas).toBe(1)
  })

  it('período sem venda não vira fechamento vazio', async () => {
    const { uva, funcionario } = banco.cenario
    const resultado = await comEmpresa(banco.runtime, uva, (cliente) =>
      fecharPeriodo(cliente, uva, { de: '2019-01-01', ate: '2019-01-31' }, funcionario),
    )
    expect(resultado.tipo).toBe('nada-a-fechar')
  })

  it('onde há RT lançada, é ELA que paga — não o documento', async () => {
    const { uva, parceiroUva, funcionario } = banco.cenario
    const pedido = await pedidoComDoisGrupos(uva, '2026-08-10')

    await comEmpresa(banco.dono, uva, async (cliente) => {
      await perfilDoProfissional(cliente, uva, parceiroUva)
    })
    await comEmpresa(banco.runtime, uva, (cliente) =>
      porParticipante(cliente, uva, pedido, { papel: 'professional', partnerId: parceiroUva }),
    )

    // O lançamento com valor COMBINADO, diferente do apurado: é o ato humano que
    // a issue #118 mediu em 10,9% dos pedidos.
    const reserva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO technical_reserves
           (tenant_id, order_id, partner_id, product_cents, service_cents, total_cents, issued_at)
         VALUES ($1, $2, $3, 6000, 4000, 10000, '2026-08-10')
         RETURNING id`,
        [uva, pedido, parceiroUva],
      )
      return rows[0]?.id as string
    })

    const fechado = await comEmpresa(banco.runtime, uva, (cliente) =>
      fecharPeriodo(cliente, uva, { de: '2026-08-01', ate: '2026-08-31' }, funcionario),
    )
    expect(fechado.tipo).toBe('fechado')
    if (fechado.tipo !== 'fechado') throw new Error('inalcançável')
    // O valor é o do LANÇAMENTO (10.000), não o apurado (7.800).
    expect(fechado.totalCents).toBe(10_000n)

    const origem = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ source_type: string; source_id: string }>(
        'SELECT source_type, source_id FROM commission_closing_entries WHERE closing_id = $1',
        [fechado.closingId],
      )
      return rows[0]
    })
    expect(origem).toEqual({ source_type: 'technical_reserve', source_id: reserva })
  })
})

// --- 7. as guardas do banco ---------------------------------------------------

describe('7. o banco recusa o que não tem leitura no mundo', () => {
  it('atendente é COLABORADOR e profissional é PARCEIRO — nunca o contrário', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoComDoisGrupos(abacaxi, '2026-09-01')

    await expect(
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO order_participants (tenant_id, order_id, role, partner_id, percent)
           VALUES ($1, $2, 'attendant', $3, 0)`,
          [abacaxi, pedido, parceiroAbacaxi],
        ),
      ),
    ).rejects.toThrow(/ck_order_participants_pessoa_do_papel/)
  })

  it('a MESMA pessoa não entra duas vezes no mesmo papel do mesmo documento', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoComDoisGrupos(abacaxi, '2026-09-02')

    await comEmpresa(banco.runtime, abacaxi, (cliente) =>
      porParticipante(cliente, abacaxi, pedido, {
        papel: 'professional',
        partnerId: parceiroAbacaxi,
      }),
    )
    await expect(
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        porParticipante(cliente, abacaxi, pedido, {
          papel: 'professional',
          partnerId: parceiroAbacaxi,
        }),
      ),
    ).rejects.toThrow(/ux_order_participants_pessoa/)
  })

  it('o total da RT tem de fechar com as partes', async () => {
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const pedido = await pedidoComDoisGrupos(abacaxi, '2026-09-03')

    await expect(
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO technical_reserves
             (tenant_id, order_id, partner_id, product_cents, service_cents, total_cents)
           VALUES ($1, $2, $3, 100, 100, 999)`,
          [abacaxi, pedido, parceiroAbacaxi],
        ),
      ),
    ).rejects.toThrow(/ck_technical_reserves_total/)
  })

  it('a linha do fechamento é APPEND-ONLY para o runtime', async () => {
    // Mesma escolha de `audit_log`: registro de que alguém foi pago não se
    // reescreve. Quem tentar corrigir por `UPDATE` esbarra no GRANT, não numa
    // convenção de revisão.
    const runtime = new Pool({ connectionString: banco.urlRuntime })
    try {
      const { rows } = await runtime.query<{ privilege_type: string }>(
        `SELECT privilege_type FROM information_schema.role_table_grants
          WHERE table_name = 'commission_closing_entries' AND grantee = 'cabinet_app'
          ORDER BY privilege_type`,
      )
      expect(rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT'])
    } finally {
      await runtime.end()
    }
  })
})

// --- apoio --------------------------------------------------------------------

/**
 * Um pedido com DOIS grupos de produto e uma linha de serviço.
 *
 * Os três valores são o que a apuração precisa para mostrar percentual diferente
 * por natureza: 100.000 de luminária, 100.000 de material, 90.000 de serviço.
 * Semeado pelo DONO, como o resto da bateria — e ainda assim sob a política.
 */
async function pedidoComDoisGrupos(empresa: string, emissao: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, issued_at, discount_percent)
       VALUES ($1, $2, 'Cliente de Teste', $3::date, $4) RETURNING id`,
      [empresa, banco.cenario.parceiroAbacaxi, emissao, 5 * UM_PORCENTO],
    )
    const pedido = rows[0]?.id as string

    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, description,
                                quantity, unit_price_cents, total_cents, product_group)
       VALUES ($1, $2, 1, 'Pendente', 1, 100000, 100000, 'LUMINARIA'),
              ($1, $2, 2, 'Fita LED', 1, 100000, 100000, 'MATERIAL')`,
      [empresa, pedido],
    )
    await cliente.query(
      `INSERT INTO order_service_items (tenant_id, order_id, line_number, service_id,
                                        description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Instalação', 3, 30000, 90000)`,
      // O cadastro de serviço é POR EMPRESA desde a `0075`: citar o id da outra
      // faria a FK composta recusar, e o helper falharia por um motivo que nada
      // tem a ver com comissão.
      [
        empresa,
        pedido,
        empresa === banco.cenario.abacaxi ? banco.cenario.servicoAbacaxi : banco.cenario.servicoUva,
      ],
    )
    return pedido
  })
}

/**
 * O perfil do profissional: uma faixa geral e duas por grupo.
 *
 * **`DO UPDATE`, e não `DO NOTHING`** — o `it` do congelamento mexe no cadastro
 * de propósito (é como ele prova que o documento não se move junto), e um helper
 * que só insere deixaria esse valor de 90% vazando para os testes seguintes. Foi
 * o que aconteceu: o fechamento apurou 92.800 em vez de 7.800, com a bateria
 * inteira "correta". Helper de cenário que não é idempotente mede a ordem dos
 * testes, não o código.
 */
async function perfilDoProfissional(
  cliente: import('pg').PoolClient,
  empresa: string,
  parceiro: string,
): Promise<void> {
  await cliente.query(
    `INSERT INTO commission_tiers (tenant_id, partner_id, product_group, percent, discount_percent, operator)
     VALUES ($1, $2, NULL,        $3, 0, '<='),
            ($1, $2, 'LUMINARIA', $4, $6, '<='),
            ($1, $2, 'MATERIAL',  $5, $6, '<=')
     ON CONFLICT (tenant_id, employee_id, partner_id, product_group, operator, discount_percent)
       DO UPDATE SET percent = EXCLUDED.percent, active = true`,
    [empresa, parceiro, 2 * UM_PORCENTO, 5 * UM_PORCENTO, 1 * UM_PORCENTO, 10 * UM_PORCENTO],
  )
}
