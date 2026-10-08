/**
 * A bateria de isolamento. Roda ANTES de existir rota, e é o que autoriza tudo o
 * que vier depois.
 *
 * Todo teste aqui conecta com a identidade de RUNTIME — membro de `cabinet_app`,
 * não dono das tabelas, sem `BYPASSRLS`. Contra um dublê, ou conectado como dono,
 * eles passariam sem provar nada.
 *
 * Todo teste prova o caso POSITIVO antes do negativo. É o que faz um cenário
 * vazio reprovar em vez de passar por acidente — o modo de falha silenciosa mais
 * comum em teste de isolamento.
 *
 * E a bateria inteira é falsificável: `pnpm test:prova-negativa` desliga o RLS de
 * propósito e exige que ela fique VERMELHA. Bateria verde que não sabe ficar
 * vermelha não mede nada.
 *
 * **Caso novo aqui mexe no piso daquele script — e nem todo caso mexe.** Só sobe
 * o piso o que depende da POLÍTICA: FK composta, índice único e append-only por
 * `GRANT` continuam recusando com o RLS desligado, e por isso ficam verdes sob
 * sabotagem. Antes de escrever o caso e depois de mudá-lo, o protocolo é
 * `docs/prova-negativa-piso.md`.
 *
 * **O sujeito mudou na migração `0005` e vale saber por quê.** Antes os casos
 * usavam `products`, que era por empresa. Hoje o catálogo é da ORGANIZAÇÃO e o
 * que varia entre empresas é `product_tenant` — preço, estoque, mínimo. Os casos
 * seguem os mesmos; o que eles recortam é que passou a ser o dado que de fato é
 * de uma empresa só. Testar isolamento sobre dado compartilhado provaria o
 * contrário do desenho.
 */

import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa, declararEmpresa } from '../src/core/tenancy/contexto.ts'
import { TABELAS_POR_EMPRESA } from '../src/core/tenancy/tabelas.ts'
import {
  type Banco,
  type CenarioFiscal,
  semearFiscal,
  subirBanco,
  vincular,
} from './apoio/banco.ts'

let banco: Banco
/** Semeado aqui, e não no cenário base — ver `CenarioFiscal` em `apoio/banco.ts`. */
let fiscal: CenarioFiscal

beforeAll(async () => {
  banco = await subirBanco()
  fiscal = await semearFiscal(banco.dono, banco.cenario.abacaxi, banco.cenario.uva)
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. uma empresa não enxerga a outra ---------------------------------------

describe('1. recorte entre empresas', () => {
  it('consulta sem WHERE no código só vê a empresa declarada', async () => {
    const { abacaxi, uva, varianteAbacaxi, varianteUva } = banco.cenario

    // Repare que a consulta NÃO tem `WHERE tenant_id`. Quem recorta é o banco.
    const daAbacaxi = await precos(abacaxi)
    const daUva = await precos(uva)

    // Positivo: cada uma vê o que é dela.
    expect(daAbacaxi).toContainEqual({ variante: varianteAbacaxi, preco: '49900' })
    expect(daUva).toContainEqual({ variante: varianteUva, preco: '39900' })
    // Negativo: e só isso. A MESMA variante tem preço diferente nas duas, e
    // nenhuma enxerga o preço da outra — que é a forma mais direta de mostrar
    // que o recorte é por linha, não por tabela.
    expect(daAbacaxi).toContainEqual({ variante: varianteUva, preco: '51900' })
    expect(daUva).not.toContainEqual({ variante: varianteUva, preco: '51900' })
    expect(daUva.map((p) => p.variante)).not.toContain(varianteAbacaxi)
  })

  it('o CATÁLOGO, ao contrário, é compartilhado — e isso é o desenho', async () => {
    // Produto e variante são da ORGANIZAÇÃO desde a `0005`: o contrato não tem
    // campo de empresa em `ProductWriteRequest`, e `POST /api/partners/{id}/link`
    // não tem equivalente em produto porque não é preciso. Se alguém "consertar"
    // isto pondo `tenant_id` de volta, as duas empresas do grupo passam a digitar
    // o mesmo catálogo duas vezes — e este teste avisa.
    const { abacaxi, uva, produtoAbacaxi, produtoUva } = banco.cenario

    for (const empresa of [abacaxi, uva]) {
      const vistos = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>(
          'SELECT id FROM products WHERE id = ANY($1)',
          [[produtoAbacaxi, produtoUva]],
        )
        return rows.map((r) => r.id).sort()
      })
      expect(vistos).toEqual([produtoAbacaxi, produtoUva].sort())
    }
  })

  it('UPDATE não alcança linha de outra empresa', async () => {
    const { abacaxi, uva, varianteUva } = banco.cenario

    // Não dá erro: simplesmente não encontra linha. Testar separado do SELECT
    // importa porque uma política `FOR SELECT` sozinha deixaria a escrita passar.
    const { proprio, alheio } = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const p = await cliente.query(
        'UPDATE product_tenant SET stock_qty = 7 WHERE variant_id = $1',
        [varianteUva],
      )
      const a = await cliente.query(
        'UPDATE product_tenant SET stock_qty = 99 WHERE tenant_id = $1 AND variant_id = $2',
        [uva, varianteUva],
      )
      return { proprio: p.rowCount, alheio: a.rowCount }
    })

    // A linha da ABACAXI para essa variante existe e foi alcançada; a da UVA,
    // pedida pelo id da empresa dela, não — a política some com ela antes.
    expect(proprio).toBe(1)
    expect(alheio).toBe(0)
  })

  it('DELETE não alcança linha de outra empresa', async () => {
    const { abacaxi, uva, varianteUva } = banco.cenario

    const removidas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('DELETE FROM product_tenant WHERE tenant_id = $1', [uva])
      return r.rowCount
    })
    expect(removidas).toBe(0)

    // Positivo, e ao mesmo tempo a prova de que a linha da UVA continua lá.
    const sobrou = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const r = await cliente.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM product_tenant WHERE variant_id = $1',
        [varianteUva],
      )
      return r.rows[0]?.n
    })
    expect(sobrou).toBe(1)
  })

  it('movimento de estoque é da empresa que o fez, e só dela', async () => {
    // O kardex é por empresa desde a `0018`: a variante é do grupo, o movimento
    // não. É o caso de recorte da tabela nova — sem ele, `stock_movements`
    // entraria na prova negativa sem nunca ter ficado vermelha por si.
    const { abacaxi, uva, varianteUva, depositoAbacaxi } = banco.cenario

    await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      await cliente.query(
        `INSERT INTO stock_movements (tenant_id, variant_id, location_id, delta,
                                      balance_after, reason)
         VALUES ($1, $2, $3, 5, 15, 'caso de isolamento')`,
        [abacaxi, varianteUva, depositoAbacaxi],
      )
    })

    const daAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM stock_movements WHERE variant_id = $1',
        [varianteUva],
      )
      return rows[0]?.n
    })
    const daUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM stock_movements WHERE variant_id = $1',
        [varianteUva],
      )
      return rows[0]?.n
    })

    expect(daAbacaxi).toBe(1)
    expect(daUva).toBe(0)
  })

  it('o DEPÓSITO não atravessa — nem a árvore, nem o saldo que pende dela', async () => {
    // A `0030` trouxe duas tabelas por empresa de uma vez, e as duas precisam do
    // caso próprio: sem ele, entrariam na prova negativa sem nunca ter ficado
    // vermelhas por si — que é a diferença entre estar coberto e estar na lista.
    //
    // Positivo antes do negativo: cada empresa enxerga o SEU `PRINCIPAL` e o
    // saldo dele. As duas usam o MESMO código (`PRINCIPAL`) de propósito — a
    // unicidade de `uq_stock_locations_code` é por empresa, e um recorte que
    // falhasse apareceria aqui como dois depósitos com o mesmo código.
    const { abacaxi, uva, depositoAbacaxi, depositoUva } = banco.cenario

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const locais = await cliente.query<{ id: string; code: string }>(
          'SELECT id, code FROM stock_locations',
        )
        const saldos = await cliente.query<{ location_id: string }>(
          'SELECT location_id FROM stock_balances',
        )
        return {
          locais: locais.rows.map((r) => r.id),
          codigos: locais.rows.map((r) => r.code),
          saldosEm: [...new Set(saldos.rows.map((r) => r.location_id))],
        }
      })

    const daAbacaxi = await vistos(abacaxi)
    const daUva = await vistos(uva)

    expect(daAbacaxi.locais).toEqual([depositoAbacaxi])
    expect(daUva.locais).toEqual([depositoUva])
    expect(daAbacaxi.codigos).toEqual(['PRINCIPAL'])
    expect(daUva.codigos).toEqual(['PRINCIPAL'])
    // O saldo semeado é o das variantes precificadas: as duas empresas têm
    // linha, e cada uma só no depósito dela.
    expect(daAbacaxi.saldosEm).toEqual([depositoAbacaxi])
    expect(daUva.saldosEm).toEqual([depositoUva])
  })

  it('o TÍTULO não atravessa — cabeçalho, parcela e baixa, os três degraus', async () => {
    // A `0038` traz três tabelas de uma vez e as três precisam de caso próprio:
    // sem ele entrariam na prova negativa sem nunca ter ficado vermelhas por si,
    // que é a diferença entre estar coberto e estar na lista.
    //
    // **Dinheiro é o dado onde vazar é pior.** Enxergar o título da outra
    // empresa é saber quanto ela fatura, de quem cobra e o que ainda não pagou.
    const { abacaxi, uva, financeiroAbacaxi, financeiroUva } = banco.cenario

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const titulos = await cliente.query<{ id: string; total_cents: string }>(
          'SELECT id, total_cents FROM financial_titles',
        )
        const parcelas = await cliente.query<{ id: string }>(
          'SELECT id FROM financial_installments',
        )
        const baixas = await cliente.query<{ installment_id: string; amount_cents: string }>(
          'SELECT installment_id, amount_cents FROM financial_settlements',
        )
        return {
          titulos: titulos.rows.map((r) => r.id),
          parcelas: parcelas.rows.map((r) => r.id).sort(),
          baixasEm: baixas.rows.map((r) => r.installment_id),
        }
      })

    const daAbacaxi = await vistos(abacaxi)
    const daUva = await vistos(uva)

    expect(daAbacaxi.titulos).toEqual([financeiroAbacaxi.titulo])
    expect(daUva.titulos).toEqual([financeiroUva.titulo])
    expect(daAbacaxi.parcelas).toEqual([...financeiroAbacaxi.parcelas].sort())
    expect(daUva.parcelas).toEqual([...financeiroUva.parcelas].sort())
    // A baixa é o terceiro degrau, e o que ela revela é o mais sensível: QUANDO
    // e QUANTO a outra empresa recebeu.
    expect(daAbacaxi.baixasEm).toEqual([financeiroAbacaxi.parcelas[0]])
    expect(daUva.baixasEm).toEqual([financeiroUva.parcelas[0]])
    expect(daAbacaxi.parcelas).not.toContain(financeiroUva.parcelas[0])
  })

  it('os cadastros de APOIO não atravessam — inclusive a árvore do plano de contas', async () => {
    // SEIS tabelas, de TRÊS migrações, e a mistura é o ponto: as três da `0070`
    // (espécie de documento, modo de pagamento, plano de contas), `cost_centers`
    // da `0058` e as duas de condição de pagamento da `0048`. O financeiro
    // CONSOME as três últimas em vez de recriá-las, e o recorte tem de valer
    // igual para as seis — a política é da tabela, não de quem a criou.
    //
    // O plano de contas ganha atenção extra porque é a SEGUNDA tabela por
    // empresa que aponta para si mesma: aqui o que se prova é o recorte da
    // árvore INTEIRA — raiz e folha —, e não só da linha.
    const { abacaxi, uva, financeiroAbacaxi, financeiroUva } = banco.cenario

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const consulta = async (tabela: string) => {
          const { rows } = await cliente.query<{ id: string }>(`SELECT id FROM ${tabela}`)
          return rows.map((r) => r.id).sort()
        }
        // `payment_term_installments` é da `0048` e tem PK NATURAL
        // (`tenant_id, payment_term_id, number`) — não há coluna `id` para
        // pedir, e é isso que a distingue das outras cinco. A chave visível é o
        // par, e é ele que serve de identidade aqui.
        const linhasDaCondicao = async () => {
          const { rows } = await cliente.query<{ chave: string }>(
            `SELECT payment_term_id || ':' || number AS chave FROM payment_term_installments`,
          )
          return rows.map((r) => r.chave).sort()
        }
        return {
          tiposDeDocumento: await consulta('document_types'),
          modos: await consulta('payment_modes'),
          contas: await consulta('chart_of_accounts'),
          centros: await consulta('cost_centers'),
          condicoes: await consulta('payment_terms'),
          linhasDaCondicao: await linhasDaCondicao(),
        }
      })

    const daAbacaxi = await vistos(abacaxi)
    const daUva = await vistos(uva)

    expect(daAbacaxi.tiposDeDocumento).toEqual([financeiroAbacaxi.tipoDocumento])
    expect(daUva.tiposDeDocumento).toEqual([financeiroUva.tipoDocumento])
    // Dois modos por empresa (o de quitar e o de uso interno), e nenhum da outra.
    expect(daAbacaxi.modos).toEqual([financeiroAbacaxi.modo, financeiroAbacaxi.modoInterno].sort())
    expect(daAbacaxi.modos).not.toContain(financeiroUva.modo)
    // A árvore inteira: sintética e analítica, as duas de quem consulta.
    expect(daAbacaxi.contas).toEqual([financeiroAbacaxi.contaPai, financeiroAbacaxi.conta].sort())
    expect(daUva.contas).toEqual([financeiroUva.contaPai, financeiroUva.conta].sort())
    expect(daAbacaxi.centros).toEqual([financeiroAbacaxi.centroDeCusto])
    expect(daUva.centros).toEqual([financeiroUva.centroDeCusto])
    expect(daAbacaxi.condicoes).toEqual([financeiroAbacaxi.condicao])
    // Três linhas de condição por empresa, e não seis.
    expect(daAbacaxi.linhasDaCondicao).toHaveLength(3)
    expect(daUva.linhasDaCondicao).toHaveLength(3)
  })

  it('UPDATE não quita a parcela da outra empresa', async () => {
    // `financial_installments` tem UPDATE no GRANT — é por ele que a baixa
    // amortiza —, e é justamente por isso que o `USING` da política precisa de
    // caso próprio: quem pode escrever é quem pode escrever DEMAIS. Se passasse,
    // a abacaxi daria por paga uma cobrança da uva, e a uva pararia de cobrar.
    const { abacaxi, uva, financeiroUva } = banco.cenario
    const alvo = financeiroUva.parcelas[1] ?? ''

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        'UPDATE financial_installments SET settled_cents = amount_cents WHERE id = $1',
        [alvo],
      )
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaAberta = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ status: string }>(
        'SELECT status FROM financial_installments WHERE id = $1',
        [alvo],
      )
      return rows[0]?.status
    })
    expect(aindaAberta).toBe('open')
  })

  it('UPDATE não desativa o depósito da outra empresa', async () => {
    // `stock_locations` tem UPDATE no GRANT — depósito se desativa, não se apaga
    // —, e é justamente por isso que o `USING` da política de UPDATE precisa de
    // caso próprio: quem pode escrever é quem pode escrever DEMAIS.
    const { abacaxi, uva, depositoUva } = banco.cenario

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('UPDATE stock_locations SET active = false WHERE id = $1', [
        depositoUva,
      ])
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaAtivo = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ active: boolean }>(
        'SELECT active FROM stock_locations WHERE id = $1',
        [depositoUva],
      )
      return rows[0]?.active
    })
    expect(aindaAtivo).toBe(true)
  })

  it('documento de estoque (0042) é da empresa que o emitiu, e só dela', async () => {
    // **Este caso mora DEPOIS dos dois de depósito de propósito**, e o
    // acoplamento está escrito para não ser descoberto por acidente: a
    // transferência precisa de um SEGUNDO depósito na abacaxi (origem e destino
    // são distintos por CHECK), e criá-lo faz o caso "cada empresa vê os
    // depósitos dela" enumerar dois onde ele espera um. Mover este bloco para
    // cima deixa aquele vermelho — o que é o comportamento certo dele, porque a
    // enumeração exata é a medida.
    //
    // Os quatro da `0042` entram na prova negativa, então precisam ter ficado
    // vermelhos por si — o teste de catálogo prova que TÊM política, e este
    // prova que a política MORDE. São coisas diferentes: uma política presente
    // com predicado errado passa no catálogo e vaza aqui.
    //
    // A transferência é o caso mais interessante do arquivo inteiro, porque ela
    // é o parente próximo da transferência ENTRE EMPRESAS que a issue #115
    // discute: aqui as duas pontas são da mesma empresa e o recorte é o de
    // sempre. Lá as pontas são de empresas diferentes, e é exatamente por isso
    // que `tenant_id = GUC` deixa de bastar.
    const { abacaxi, uva, varianteUva, depositoAbacaxi } = banco.cenario

    const documentos = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const local = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'ISOLAMENTO', 'Depósito do caso') RETURNING id`,
        [abacaxi],
      )
      const destino = local.rows[0]?.id as string

      const transferencia = await cliente.query<{ id: string }>(
        `INSERT INTO stock_transfers (tenant_id, origin_location_id,
                                      destination_location_id, reason)
         VALUES ($1, $2, $3, 'caso de isolamento') RETURNING id`,
        [abacaxi, depositoAbacaxi, destino],
      )
      const transferId = transferencia.rows[0]?.id as string
      await cliente.query(
        `INSERT INTO stock_transfer_items (tenant_id, transfer_id, line_number,
                                           variant_id, quantity)
         VALUES ($1, $2, 1, $3, 2)`,
        [abacaxi, transferId, varianteUva],
      )

      const contagem = await cliente.query<{ id: string }>(
        `INSERT INTO inventory_counts (tenant_id, location_id)
         VALUES ($1, $2) RETURNING id`,
        [abacaxi, destino],
      )
      const countId = contagem.rows[0]?.id as string
      await cliente.query(
        `INSERT INTO inventory_count_items (tenant_id, count_id, variant_id, expected_qty)
         VALUES ($1, $2, $3, 7)`,
        [abacaxi, countId, varianteUva],
      )
      return { transferId, countId }
    })

    const contar = async (empresa: string) =>
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{
          transferencias: number
          linhas: number
          contagens: number
          itens: number
        }>(
          `SELECT (SELECT count(*)::int FROM stock_transfers      WHERE id = $1) AS transferencias,
                  (SELECT count(*)::int FROM stock_transfer_items WHERE transfer_id = $1) AS linhas,
                  (SELECT count(*)::int FROM inventory_counts     WHERE id = $2) AS contagens,
                  (SELECT count(*)::int FROM inventory_count_items WHERE count_id = $2) AS itens`,
          [documentos.transferId, documentos.countId],
        )
        return rows[0]
      })

    expect(await contar(abacaxi)).toEqual({
      transferencias: 1,
      linhas: 1,
      contagens: 1,
      itens: 1,
    })
    // A empresa vizinha não vê NENHUMA das quatro linhas — e é esta a metade da
    // DoD que este trilho alcança: "invisível numa terceira".
    expect(await contar(uva)).toEqual({
      transferencias: 0,
      linhas: 0,
      contagens: 0,
      itens: 0,
    })
  })

  it('ajuste em lote e requisição (0069) também não atravessam', async () => {
    // As quatro tabelas da `0069` entram na prova negativa, então precisam ter
    // ficado vermelhas por si. Este caso NÃO cria depósito — usa o `PRINCIPAL`
    // da abacaxi —, e por isso pode morar em qualquer lugar do arquivo sem
    // derrubar a enumeração de depósitos, ao contrário do caso da `0042`.
    const { abacaxi, uva, varianteUva, depositoAbacaxi } = banco.cenario

    const docs = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const ajuste = await cliente.query<{ id: string }>(
        `INSERT INTO stock_adjustments (tenant_id, location_id, reason)
         VALUES ($1, $2, 'caso de isolamento') RETURNING id`,
        [abacaxi, depositoAbacaxi],
      )
      const ajusteId = ajuste.rows[0]?.id as string
      await cliente.query(
        `INSERT INTO stock_adjustment_items (tenant_id, adjustment_id, line_number, variant_id, delta)
         VALUES ($1, $2, 1, $3, -2)`,
        [abacaxi, ajusteId, varianteUva],
      )

      const req = await cliente.query<{ id: string }>(
        `INSERT INTO stock_requisitions (tenant_id, location_id, purpose)
         VALUES ($1, $2, 'caso de isolamento') RETURNING id`,
        [abacaxi, depositoAbacaxi],
      )
      const reqId = req.rows[0]?.id as string
      await cliente.query(
        `INSERT INTO stock_requisition_items (tenant_id, requisition_id, line_number, variant_id, quantity)
         VALUES ($1, $2, 1, $3, 3)`,
        [abacaxi, reqId, varianteUva],
      )
      return { ajusteId, reqId }
    })

    const contar = async (empresa: string) =>
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{
          ajustes: number
          ajusteItens: number
          requisicoes: number
          reqItens: number
        }>(
          `SELECT (SELECT count(*)::int FROM stock_adjustments       WHERE id = $1) AS ajustes,
                  (SELECT count(*)::int FROM stock_adjustment_items  WHERE adjustment_id = $1) AS "ajusteItens",
                  (SELECT count(*)::int FROM stock_requisitions      WHERE id = $2) AS requisicoes,
                  (SELECT count(*)::int FROM stock_requisition_items WHERE requisition_id = $2) AS "reqItens"`,
          [docs.ajusteId, docs.reqId],
        )
        return rows[0]
      })

    expect(await contar(abacaxi)).toEqual({
      ajustes: 1,
      ajusteItens: 1,
      requisicoes: 1,
      reqItens: 1,
    })
    expect(await contar(uva)).toEqual({
      ajustes: 0,
      ajusteItens: 0,
      requisicoes: 0,
      reqItens: 0,
    })
  })

  it('o CADASTRO de serviço não atravessa, e o mesmo código vive nas duas', async () => {
    // A `0034` desenhou serviço como `products` — catálogo do grupo, preço por
    // empresa — e a `0075` desfez a analogia: `Servicos` do legado tem
    // `Emp_codigo`, e o contrato diz que a empresa "vem da SESSÃO". Este caso é a
    // metade que MUDOU de sinal: onde antes se provava que as duas empresas viam
    // o MESMO cadastro, agora se prova que nenhuma vê o da outra.
    const { abacaxi, uva, servicoAbacaxi, servicoUva } = banco.cenario

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        // Sem `WHERE tenant_id`: é a política que recorta, e é isso que o caso
        // mede. A consulta pede a tabela inteira de propósito.
        const { rows } = await cliente.query<{ id: string; price_cents: string }>(
          'SELECT id, price_cents FROM services',
        )
        return rows.map((r) => `${r.id}:${r.price_cents}`)
      })

    expect(await vistos(abacaxi)).toEqual([`${servicoAbacaxi}:30000`])
    expect(await vistos(uva)).toEqual([`${servicoUva}:45000`])

    // E o id da vizinha não vira detalhe nem quando alguém já o tem em mãos —
    // é a diferença entre "a lista não mostra" e "a linha não existe para você".
    const espiado = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rowCount } = await cliente.query('SELECT 1 FROM services WHERE id = $1', [servicoUva])
      return rowCount
    })
    expect(espiado).toBe(0)
  })

  it('UPDATE não repreça o serviço da outra empresa', async () => {
    // `services` tem UPDATE no GRANT — preço muda —, e é por isso que o `USING`
    // da política de UPDATE precisa de caso próprio: quem pode escrever é quem
    // pode escrever DEMAIS. Sem ele, a abacaxi baixaria o preço da uva.
    const { abacaxi, uva, servicoUva } = banco.cenario

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('UPDATE services SET price_cents = 1 WHERE id = $1', [
        servicoUva,
      ])
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaVale = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ price_cents: string }>(
        'SELECT price_cents FROM services WHERE id = $1',
        [servicoUva],
      )
      return rows[0]?.price_cents
    })
    expect(aindaVale).toBe('45000')
  })

  it('a TRILHA de indicação não atravessa — quem indicou o pedido do vizinho', async () => {
    // `order_professional_assignments` (`0060`) é a tabela nova do ciclo de vida,
    // e ela precisa do caso PRÓPRIO pelo mesmo motivo da grade de serviço: sem
    // ele, entraria na prova negativa sem nunca ter ficado vermelha por si.
    //
    // O que vaza aqui é diferente do que vaza no documento: a trilha diz QUEM
    // indicou e QUANDO deixou de indicar. É o dado de comissão — quem lê a
    // trilha da outra empresa lê a carteira de clientes do profissional dela,
    // com data, sem tocar em `orders`.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Obra com trilha da Abacaxi')
    const daUva = await pedidoDeTeste(uva, 'Obra com trilha da Uva')

    for (const [empresa, pedido] of [
      [abacaxi, daAbacaxi.pedido],
      [uva, daUva.pedido],
    ] as const) {
      await comEmpresa(banco.dono, empresa, async (cliente) => {
        await cliente.query(
          `INSERT INTO order_professional_assignments (tenant_id, order_id, professional_id, note)
           VALUES ($1, $2, $3, 'indicação de teste')`,
          [empresa, pedido, banco.cenario.parceiroAbacaxi],
        )
      })
    }

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ order_id: string }>(
          'SELECT order_id FROM order_professional_assignments',
        )
        return rows.map((r) => r.order_id)
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê a trilha do pedido dela.
    expect(naAbacaxi).toContain(daAbacaxi.pedido)
    expect(naUva).toContain(daUva.pedido)
    // E não vê a do vizinho — é esta a asserção que fica VERMELHA sem política.
    expect(naAbacaxi).not.toContain(daUva.pedido)
    expect(naUva).not.toContain(daAbacaxi.pedido)
  })

  it('UPDATE não fecha a vigência de indicação da outra empresa', async () => {
    // A trilha tem UPDATE no GRANT — é assim que a vigência corrente se FECHA —,
    // e por isso o `USING` da política de UPDATE precisa de caso próprio: quem
    // pode escrever é quem pode escrever DEMAIS. Sem ele, a abacaxi encerraria a
    // indicação vigente da uva, e a comissão de lá mudaria de dono sem que
    // ninguém de lá tivesse pedido.
    const { abacaxi, uva } = banco.cenario
    const daUva = await pedidoDeTeste(uva, 'Obra com vigência da Uva')
    await comEmpresa(banco.dono, uva, async (cliente) => {
      await cliente.query(
        `INSERT INTO order_professional_assignments (tenant_id, order_id, professional_id)
         VALUES ($1, $2, $3)`,
        [uva, daUva.pedido, banco.cenario.parceiroAbacaxi],
      )
    })

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        'UPDATE order_professional_assignments SET ended_at = now() WHERE order_id = $1',
        [daUva.pedido],
      )
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaAberta = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ ended_at: Date | null }>(
        'SELECT ended_at FROM order_professional_assignments WHERE order_id = $1',
        [daUva.pedido],
      )
      return rows[0]?.ended_at
    })
    expect(aindaAberta).toBeNull()
  })

  it('a linha de SERVIÇO do documento não atravessa — no orçamento e no pedido', async () => {
    // A `0034` trouxe duas tabelas por empresa de uma vez, e as duas precisam do
    // caso próprio: sem ele, entrariam na prova negativa sem nunca ter ficado
    // vermelhas por si — que é a diferença entre estar coberto e estar na lista.
    //
    // O documento já tinha cabeçalho, ambiente e item recortados. A grade de
    // serviço é uma QUARTA porta para o mesmo documento: uma consulta que nem
    // cita `quotes` lê descrição, quantidade e preço do que o vizinho vendeu.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Obra com serviço da Abacaxi')
    const daUva = await pedidoDeTeste(uva, 'Obra com serviço da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const noOrcamento = await cliente.query<{ quote_id: string }>(
          'SELECT quote_id FROM quote_service_items',
        )
        const noPedido = await cliente.query<{ order_id: string }>(
          'SELECT order_id FROM order_service_items',
        )
        return {
          orcamentos: noOrcamento.rows.map((r) => r.quote_id),
          pedidos: noPedido.rows.map((r) => r.order_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê a grade de serviço do documento dela.
    expect(naAbacaxi.orcamentos).toContain(daAbacaxi.orcamento)
    expect(naAbacaxi.pedidos).toContain(daAbacaxi.pedido)
    expect(naUva.orcamentos).toContain(daUva.orcamento)
    expect(naUva.pedidos).toContain(daUva.pedido)

    // Negativo: e só isso.
    expect(naAbacaxi.orcamentos).not.toContain(daUva.orcamento)
    expect(naAbacaxi.pedidos).not.toContain(daUva.pedido)
    expect(naUva.orcamentos).not.toContain(daAbacaxi.orcamento)
    expect(naUva.pedidos).not.toContain(daAbacaxi.pedido)
  })

  it('o DESCONTO POR GRUPO não atravessa — no orçamento e no pedido', async () => {
    // A `0091` trouxe duas tabelas por empresa de uma vez, e as duas precisam do
    // caso próprio: sem ele entrariam na prova negativa sem nunca ter ficado
    // vermelhas por si — que é a diferença entre estar coberto e estar na lista.
    //
    // O que vaza aqui não é detalhe de rodapé: `subtotal_cents` por grupo é
    // quanto o vizinho vendeu de cada família de produto, e `discount_percent` é
    // a margem que ele pratica. Uma consulta que nem cita `quotes` responde as
    // duas coisas.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Obra com desconto da Abacaxi')
    const daUva = await pedidoDeTeste(uva, 'Obra com desconto da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const noOrcamento = await cliente.query<{ quote_id: string }>(
          'SELECT quote_id FROM quote_group_discounts',
        )
        const noPedido = await cliente.query<{ order_id: string }>(
          'SELECT order_id FROM order_group_discounts',
        )
        return {
          orcamentos: noOrcamento.rows.map((r) => r.quote_id),
          pedidos: noPedido.rows.map((r) => r.order_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o rodapé do documento dela.
    expect(naAbacaxi.orcamentos).toContain(daAbacaxi.orcamento)
    expect(naAbacaxi.pedidos).toContain(daAbacaxi.pedido)
    expect(naUva.orcamentos).toContain(daUva.orcamento)
    expect(naUva.pedidos).toContain(daUva.pedido)

    // Negativo: e só isso.
    expect(naAbacaxi.orcamentos).not.toContain(daUva.orcamento)
    expect(naAbacaxi.pedidos).not.toContain(daUva.pedido)
    expect(naUva.orcamentos).not.toContain(daAbacaxi.orcamento)
    expect(naUva.pedidos).not.toContain(daAbacaxi.pedido)
  })

  it('a DEVOLUÇÃO não atravessa — cabeçalho, as duas grades e o deságio', async () => {
    // A `0063` trouxe QUATRO tabelas por empresa de uma vez, e cada uma é uma
    // porta para o mesmo documento: quem lesse só o cabeçalho descobriria pelo
    // deságio quanto a vizinha abateu por grupo de produto, e pelos itens o que
    // voltou da venda dela.
    //
    // Repare no que a devolução deixa vazar se o recorte falhar: ela é o único
    // documento daqui que aponta para uma VENDA, então a lista de `order_id`
    // dela é a lista de vendas que deram errado na empresa ao lado.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await devolucaoDeTeste(abacaxi, 'Devolução da Abacaxi')
    const daUva = await devolucaoDeTeste(uva, 'Devolução da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const documentos = await cliente.query<{ id: string; order_id: string | null }>(
          'SELECT id, order_id FROM sales_returns',
        )
        const itens = await cliente.query<{ return_id: string }>(
          'SELECT return_id FROM sales_return_items',
        )
        const servicos = await cliente.query<{ return_id: string }>(
          'SELECT return_id FROM sales_return_service_items',
        )
        const desagios = await cliente.query<{ return_id: string }>(
          'SELECT return_id FROM sales_return_group_rebates',
        )
        return {
          documentos: documentos.rows.map((r) => r.id),
          origens: documentos.rows.map((r) => r.order_id),
          itens: itens.rows.map((r) => r.return_id),
          servicos: servicos.rows.map((r) => r.return_id),
          desagios: desagios.rows.map((r) => r.return_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê a devolução dela, nas quatro tabelas.
    expect(naAbacaxi.documentos).toContain(daAbacaxi.devolucao)
    expect(naAbacaxi.itens).toContain(daAbacaxi.devolucao)
    expect(naAbacaxi.servicos).toContain(daAbacaxi.devolucao)
    expect(naAbacaxi.desagios).toContain(daAbacaxi.devolucao)
    expect(naAbacaxi.origens).toContain(daAbacaxi.pedido)
    expect(naUva.documentos).toContain(daUva.devolucao)

    // Negativo: e só isso — inclusive a venda de origem.
    expect(naAbacaxi.documentos).not.toContain(daUva.devolucao)
    expect(naAbacaxi.itens).not.toContain(daUva.devolucao)
    expect(naAbacaxi.servicos).not.toContain(daUva.devolucao)
    expect(naAbacaxi.desagios).not.toContain(daUva.devolucao)
    expect(naAbacaxi.origens).not.toContain(daUva.pedido)
    expect(naUva.documentos).not.toContain(daAbacaxi.devolucao)
    expect(naUva.origens).not.toContain(daAbacaxi.pedido)
  })

  it('a REGRA FISCAL não atravessa, e o CFOP é compartilhado de propósito', async () => {
    // O par da `0073`, e ele mede duas coisas opostas de uma vez.
    //
    // `tax_rules` é por empresa porque a regra depende do REGIME de quem vende:
    // a mesma peça, com o mesmo NCM (`94051000`), sai a 18% numa e 12% na outra.
    // Uma linha que vazasse aqui não daria erro em lugar nenhum — daria imposto
    // errado num documento plausível, que é o defeito que só aparece na
    // apuração do mês.
    //
    // `cfop` é o contrário: tabela NACIONAL, sem `tenant_id`, e as duas empresas
    // TÊM de enxergar a mesma "5102". Provar isso junto importa porque o reflexo
    // ao ver a bateria de isolamento é pôr `tenant_id` em tudo — e aí a mesma
    // codificação nacional passaria a ter N verdades.
    const { abacaxi, uva } = banco.cenario
    const { regraAbacaxi, regraUva } = fiscal

    const regrasDe = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string; icms_rate: number }>(
          'SELECT id, icms_rate FROM tax_rules',
        )
        return rows.map((r) => `${r.id}:${r.icms_rate}`)
      })

    // Positivo primeiro: cada uma vê a SUA, com a alíquota dela.
    expect(await regrasDe(abacaxi)).toEqual([`${regraAbacaxi}:180000`])
    expect(await regrasDe(uva)).toEqual([`${regraUva}:120000`])

    // O CFOP atravessa, e é o desenho: as duas leem a mesma linha nacional.
    const cfopDe = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ code: string }>(
          "SELECT code FROM cfop WHERE code = '5102'",
        )
        return rows.map((r) => r.code)
      })
    expect(await cfopDe(abacaxi)).toEqual(['5102'])
    expect(await cfopDe(uva)).toEqual(['5102'])
  })

  it('UPDATE não reescreve a alíquota da outra empresa', async () => {
    // `tax_rules` tem UPDATE no GRANT — alíquota muda quando a norma muda —, e
    // por isso o `USING` da política de UPDATE precisa de caso próprio: quem
    // pode escrever é quem pode escrever DEMAIS. Sem ele, a abacaxi zeraria o
    // imposto da uva e nada acusaria: `UPDATE` que alcança zero linhas e
    // `UPDATE` que alcança a linha errada têm a mesma cara no log.
    const { abacaxi, uva } = banco.cenario
    const { regraUva } = fiscal

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        'UPDATE tax_rules SET icms_rate = 0 WHERE tenant_id = $1 AND id = $2',
        [uva, regraUva],
      )
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaVale = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ icms_rate: number }>(
        'SELECT icms_rate FROM tax_rules WHERE id = $1',
        [regraUva],
      )
      return rows[0]?.icms_rate
    })
    expect(aindaVale).toBe(120_000)
  })

  it('vínculo de parceiro não atravessa empresa, e o CADASTRO é compartilhado', async () => {
    // Parceiro tem a mesma forma de produto — cadastro no grupo, vínculo na
    // empresa — e as duas metades têm de valer ao mesmo tempo.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ partner_id: string }>(
        'SELECT partner_id FROM partner_tenant',
      )
      return rows.map((r) => r.partner_id)
    })

    expect(vistosPelaAbacaxi).toContain(parceiroAbacaxi)
    expect(vistosPelaAbacaxi).not.toContain(parceiroUva)

    const cadastros = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        'SELECT id FROM partners WHERE id = ANY($1)',
        [[parceiroAbacaxi, parceiroUva]],
      )
      return rows.map((r) => r.id)
    })
    expect(cadastros.sort()).toEqual([parceiroAbacaxi, parceiroUva].sort())
  })

  it('a MESMA pessoa tem cargo diferente em cada empresa, e nenhuma vê o da outra', async () => {
    // A forma mais direta de mostrar que o recorte é por LINHA, igual ao caso do
    // preço da mesma variante: um cadastro só, dois vínculos, e o dado de um
    // invisível para o outro.
    //
    // É também a decisão de modelagem de 2026-08-18 posta à prova no BANCO, e não
    // só na borda: cargo, setor e datas moram em `employee_company` desde a
    // `0014` justamente para que a pessoa possa ser vendedora aqui e gerente lá.
    // Se alguém mover essas colunas para `employees` "para simplificar", este
    // caso reprova — e reprova antes de a ficha da vizinha aparecer numa tela.
    const { abacaxi, uva } = banco.cenario
    const pessoa = await pessoaDeTeste('Dois Cargos, Um Cadastro')
    const naAbacaxi = await cargoDeTeste('Vendedora na Abacaxi')
    const naUva = await cargoDeTeste('Gerente na Uva')
    await vincularComCargo(abacaxi, pessoa, naAbacaxi, '2026-01-05')
    await vincularComCargo(uva, pessoa, naUva, '2026-07-20')

    const vinculosVistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ job_title_id: string; hired_at: string }>(
          `SELECT job_title_id, hired_at::text AS hired_at
             FROM employee_company WHERE employee_id = $1`,
          [pessoa],
        )
        return rows
      })

    // Positivo primeiro: cada empresa vê UM vínculo, o seu, com o cargo e a
    // admissão dela. `toEqual` sobre a lista inteira é de propósito — um
    // `toContainEqual` passaria mesmo com as duas linhas visíveis, que é
    // exatamente o vazamento que este caso existe para pegar.
    expect(await vinculosVistos(abacaxi)).toEqual([
      { job_title_id: naAbacaxi, hired_at: '2026-01-05' },
    ])
    expect(await vinculosVistos(uva)).toEqual([{ job_title_id: naUva, hired_at: '2026-07-20' }])

    // E o CADASTRO é compartilhado, como em parceiro: a pessoa é uma só. As duas
    // metades têm de valer ao mesmo tempo, senão o caso passaria também contra um
    // schema que duplica pessoa por empresa — o oposto do desenho.
    for (const empresa of [abacaxi, uva]) {
      const achados = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query('SELECT id FROM employees WHERE id = $1', [pessoa])
        return rows.length
      })
      expect(achados, `cadastro visto pela empresa ${empresa}`).toBe(1)
    }
  })

  it('o PLANO não atravessa — projeto, fase e barra, os três degraus', async () => {
    // O Planner é o segundo agregado do schema e o primeiro com TRÊS degraus
    // encadeados. Recortar só o projeto deixaria as barras de uma empresa
    // legíveis pela outra por uma consulta que nem cita `projects` — e o gantt
    // não precisa do projeto para desenhar a linha, só da fase.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await planoDeTeste(abacaxi, 'Obra da Abacaxi')
    const daUva = await planoDeTeste(uva, 'Obra da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const projetos = await cliente.query<{ id: string }>('SELECT id FROM projects')
        const fases = await cliente.query<{ id: string }>('SELECT id FROM plan_phases')
        const barras = await cliente.query<{ id: string }>('SELECT id FROM plan_items')
        return {
          projetos: projetos.rows.map((r) => r.id),
          fases: fases.rows.map((r) => r.id),
          barras: barras.rows.map((r) => r.id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o seu, nos três degraus.
    expect(naAbacaxi.projetos).toContain(daAbacaxi.projeto)
    expect(naAbacaxi.fases).toContain(daAbacaxi.fase)
    expect(naAbacaxi.barras).toContain(daAbacaxi.barra)

    // Negativo: e só isso. As três asserções são separadas de propósito — uma
    // política esquecida em `plan_items` passaria despercebida se o caso olhasse
    // só o projeto, que é o degrau que a rota consulta primeiro.
    expect(naAbacaxi.projetos).not.toContain(daUva.projeto)
    expect(naAbacaxi.fases).not.toContain(daUva.fase)
    expect(naAbacaxi.barras).not.toContain(daUva.barra)
    expect(naUva.barras).not.toContain(daAbacaxi.barra)
  })

  it('o PEDIDO não atravessa, e a ORIGEM dele também não', async () => {
    // O pedido é o segundo agregado de três tabelas, e traz um degrau que o
    // orçamento não tem: `quote_id`. Recortar o cabeçalho e esquecer a origem
    // deixaria a empresa vizinha descobrir QUAIS orçamentos viraram venda — que
    // é informação comercial, mesmo sem o conteúdo deles.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Venda da Abacaxi')
    const daUva = await pedidoDeTeste(uva, 'Venda da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const docs = await cliente.query<{ id: string; quote_id: string | null }>(
          'SELECT id, quote_id FROM orders',
        )
        const ambientes = await cliente.query<{ order_id: string }>(
          'SELECT order_id FROM order_environments',
        )
        const itens = await cliente.query<{ order_id: string }>('SELECT order_id FROM order_items')
        return {
          documentos: docs.rows.map((r) => r.id),
          origens: docs.rows.map((r) => r.quote_id),
          ambientes: ambientes.rows.map((r) => r.order_id),
          itens: itens.rows.map((r) => r.order_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o seu, nas três tabelas.
    expect(naAbacaxi.documentos).toContain(daAbacaxi.pedido)
    expect(naAbacaxi.ambientes).toContain(daAbacaxi.pedido)
    expect(naAbacaxi.itens).toContain(daAbacaxi.pedido)
    expect(naAbacaxi.origens).toContain(daAbacaxi.orcamento)

    // Negativo: e só isso — inclusive a origem.
    expect(naAbacaxi.documentos).not.toContain(daUva.pedido)
    expect(naAbacaxi.ambientes).not.toContain(daUva.pedido)
    expect(naAbacaxi.itens).not.toContain(daUva.pedido)
    expect(naAbacaxi.origens).not.toContain(daUva.orcamento)
    expect(naUva.itens).not.toContain(daAbacaxi.pedido)
  })

  it('o DOCUMENTO não atravessa — cabeçalho, ambiente e item, os três', async () => {
    // Orçamento é o primeiro agregado do schema, e por isso o caso confere as
    // TRÊS tabelas. Recortar só o cabeçalho deixaria a grade de itens de uma
    // empresa legível pela outra por uma consulta que nem cita `quotes`.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await orcamentoDeTeste(abacaxi, 'Obra da Abacaxi')
    const daUva = await orcamentoDeTeste(uva, 'Obra da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const documentos = await cliente.query<{ id: string }>('SELECT id FROM quotes')
        const ambientes = await cliente.query<{ quote_id: string }>(
          'SELECT quote_id FROM quote_environments',
        )
        const itens = await cliente.query<{ quote_id: string }>('SELECT quote_id FROM quote_items')
        return {
          documentos: documentos.rows.map((r) => r.id),
          ambientes: ambientes.rows.map((r) => r.quote_id),
          itens: itens.rows.map((r) => r.quote_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o seu, nas três tabelas.
    expect(naAbacaxi.documentos).toContain(daAbacaxi)
    expect(naAbacaxi.ambientes).toContain(daAbacaxi)
    expect(naAbacaxi.itens).toContain(daAbacaxi)
    // Negativo: e nada da outra.
    expect(naAbacaxi.documentos).not.toContain(daUva)
    expect(naAbacaxi.ambientes).not.toContain(daUva)
    expect(naAbacaxi.itens).not.toContain(daUva)
    expect(naUva.documentos).not.toContain(daAbacaxi)
    expect(naUva.itens).not.toContain(daAbacaxi)
  })

  it('quadro de tarefas e lista "A fazer" não atravessam', async () => {
    // As duas tabelas da `0009`. O quadro é a tela mais compartilhada do produto
    // — todo mundo abre —, e é exatamente o tipo de recurso em que "aparecer um
    // cartão a mais" não levanta suspeita nenhuma de quem olha.
    const { abacaxi, uva } = banco.cenario
    const cartaoAbacaxi = await tarefaDeTeste(abacaxi, 'Cartão da abacaxi')
    const cartaoUva = await tarefaDeTeste(uva, 'Cartão da uva')
    const lembreteAbacaxi = await lembreteDeTeste(abacaxi, 'Lembrete da abacaxi')
    const lembreteUva = await lembreteDeTeste(uva, 'Lembrete da uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const cartoes = await cliente.query<{ id: string }>('SELECT id FROM tasks')
        const lembretes = await cliente.query<{ id: string }>('SELECT id FROM todos')
        return {
          cartoes: cartoes.rows.map((r) => r.id),
          lembretes: lembretes.rows.map((r) => r.id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    expect(naAbacaxi.cartoes).toContain(cartaoAbacaxi)
    expect(naAbacaxi.lembretes).toContain(lembreteAbacaxi)
    expect(naAbacaxi.cartoes).not.toContain(cartaoUva)
    expect(naAbacaxi.lembretes).not.toContain(lembreteUva)
    expect(naUva.cartoes).not.toContain(cartaoAbacaxi)
    expect(naUva.lembretes).not.toContain(lembreteAbacaxi)
  })

  it('a OBRA não atravessa — nem na leitura, nem pelo UPDATE, nem mudando de dona', async () => {
    // A tabela da `0027`. O cliente dela (`partners`) é do GRUPO e as duas
    // empresas o enxergam — é a obra que é da empresa, e é só o recorte que
    // impede o endereço da casa do cliente da abacaxi de aparecer na tela da uva.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario
    const daAbacaxi = await obraDeTeste(abacaxi, parceiroAbacaxi, 'CASA DA ABACAXI')
    const daUva = await obraDeTeste(uva, parceiroUva, 'CASA DA UVA')

    const vistas = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>('SELECT id FROM works')
        return rows.map((r) => r.id)
      })

    // Positivo primeiro: cada uma vê a sua. Sem isto, uma bateria que só olha o
    // negativo passaria contra uma tabela vazia.
    expect(await vistas(abacaxi)).toContain(daAbacaxi)
    expect(await vistas(uva)).toContain(daUva)
    expect(await vistas(abacaxi)).not.toContain(daUva)
    expect(await vistas(uva)).not.toContain(daAbacaxi)

    // O UPDATE não alcança: desativar a obra da vizinha afeta zero linhas.
    const alcancadas = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rowCount } = await cliente.query('UPDATE works SET active = false WHERE id = $1', [
        daAbacaxi,
      ])
      return rowCount
    })
    expect(alcancadas).toBe(0)

    // E o `WITH CHECK` impede MOVER a obra para a outra empresa — o modo de falha
    // que o `USING` sozinho não pega, porque a linha É visível para quem a move.
    await expect(
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE works SET tenant_id = $2 WHERE id = $1', [daAbacaxi, uva])
      }),
    ).rejects.toThrow()
  })

  it('atividade não atravessa empresa, nem pelo UPDATE', async () => {
    // A tabela polimórfica da `0011`. O alvo não tem FK — então o recorte é o
    // único lugar que impede a atividade da abacaxi de aparecer no painel da
    // uva, e é exatamente o tipo de linha a mais que ninguém nota num painel.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario
    const daAbacaxi = await atividadeDeTeste(abacaxi, parceiroAbacaxi, 'Atividade da abacaxi')
    const daUva = await atividadeDeTeste(uva, parceiroUva, 'Atividade da uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>('SELECT id FROM activities')
        return rows.map((r) => r.id)
      })

    // Positivo primeiro: cada uma vê a sua.
    expect(await vistos(abacaxi)).toContain(daAbacaxi)
    expect(await vistos(uva)).toContain(daUva)
    // Negativo: e nada da outra.
    expect(await vistos(abacaxi)).not.toContain(daUva)
    expect(await vistos(uva)).not.toContain(daAbacaxi)

    // E o UPDATE não alcança: concluir a atividade da vizinha afeta zero linhas.
    const alcancadas = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rowCount } = await cliente.query(
        'UPDATE activities SET done_at = now() WHERE id = $1',
        [daAbacaxi],
      )
      return rowCount
    })
    expect(alcancadas).toBe(0)
  })

  it('funil e estágio do CRM não atravessam', async () => {
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await funilDeTeste(abacaxi, 'Funil da abacaxi')
    const daUva = await funilDeTeste(uva, 'Funil da uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const funis = await cliente.query<{ id: string }>('SELECT id FROM crm_pipelines')
        const estagios = await cliente.query<{ pipeline_id: string }>(
          'SELECT pipeline_id FROM crm_stages',
        )
        return {
          funis: funis.rows.map((r) => r.id),
          estagios: estagios.rows.map((r) => r.pipeline_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    expect(naAbacaxi.funis).toContain(daAbacaxi)
    expect(naAbacaxi.estagios).toContain(daAbacaxi)
    expect(naAbacaxi.funis).not.toContain(daUva)
    expect(naAbacaxi.estagios).not.toContain(daUva)
    expect(naUva.funis).not.toContain(daAbacaxi)
  })

  it('UPDATE de tarefa não alcança o cartão da outra empresa', async () => {
    // Mover cartão de coluna é a operação mais frequente do quadro, e é `UPDATE`
    // sem `WHERE tenant_id` — o `USING` da política é quem impede que ela pegue
    // o cartão da vizinha. Sem ele, arrastar um cartão mudaria o quadro alheio.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await tarefaDeTeste(abacaxi, 'Alvo do vizinho')

    const alcancadas = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rowCount } = await cliente.query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [
        daAbacaxi,
      ])
      return rowCount
    })
    expect(alcancadas).toBe(0)

    const status = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ status: string }>(
        'SELECT status FROM tasks WHERE id = $1',
        [daAbacaxi],
      )
      return rows[0]?.status
    })
    expect(status).toBe('todo')
  })

  it('oportunidade e motivo de perda não atravessam', async () => {
    // As duas tabelas da `0019`. A oportunidade é o registro mais sensível do
    // CRM: carrega valor previsto e contato do cliente, e é o que a concorrente
    // do grupo não pode ler.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await oportunidadeDeTeste(abacaxi, 'Negócio da abacaxi')
    const daUva = await oportunidadeDeTeste(uva, 'Negócio da uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const negocios = await cliente.query<{ id: string }>('SELECT id FROM crm_opportunities')
        const motivos = await cliente.query<{ id: string }>('SELECT id FROM crm_lost_reasons')
        return {
          negocios: negocios.rows.map((r) => r.id),
          motivos: motivos.rows.map((r) => r.id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    expect(naAbacaxi.negocios).toContain(daAbacaxi.oportunidade)
    expect(naAbacaxi.motivos).toContain(daAbacaxi.motivo)
    expect(naAbacaxi.negocios).not.toContain(daUva.oportunidade)
    expect(naAbacaxi.motivos).not.toContain(daUva.motivo)
    expect(naUva.negocios).not.toContain(daAbacaxi.oportunidade)
  })

  it('cartão NÃO pende de estágio de outro funil — a FK leva o funil junto', async () => {
    // A garantia que o contrato pede pelo nome ("sempre do MESMO funil, FK
    // composta no banco"). O ataque: apontar o cartão para uma coluna que existe,
    // é da MESMA empresa, e pertence a outro quadro. A política aprova — a linha
    // é legitimamente da empresa —, e quem recusa é a chave composta.
    const { abacaxi } = banco.cenario
    const primeiro = await oportunidadeDeTeste(abacaxi, 'No funil A')
    const segundo = await oportunidadeDeTeste(abacaxi, 'No funil B')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE crm_opportunities SET stage_id = $2 WHERE id = $1', [
          primeiro.oportunidade,
          segundo.estagio,
        ])
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_crm_opportunities_estagio')
  })

  it('o funil PADRÃO é único por empresa — e as duas podem ter o seu', async () => {
    // O índice único parcial `(tenant_id) WHERE is_default` tem de ser POR
    // EMPRESA. Um índice global sobre `is_default` deixaria a segunda empresa do
    // grupo sem poder marcar o padrão dela — e o sintoma seria "erro ao salvar"
    // numa tela que funciona na outra empresa.
    const { abacaxi, uva } = banco.cenario
    await funilDeTeste(abacaxi, 'Padrão da abacaxi', true)
    await funilDeTeste(uva, 'Padrão da uva', true)

    for (const empresa of [abacaxi, uva]) {
      const padroes = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM crm_pipelines WHERE is_default',
        )
        return rows[0]?.n
      })
      expect(padroes).toBe(1)
    }

    // E a segunda marcação na MESMA empresa é recusada pelo banco, não pelo
    // código: é isso que faz a promessa do servidor ser verificável.
    const erro = await capturar(() => funilDeTeste(abacaxi, 'Segundo padrão', true))
    expect(erro.code).toBe('23505')
    expect(erro.message).toContain('uq_crm_pipelines_padrao')
  })

  it('a PARTICIPAÇÃO não atravessa — quem ganha, quanto, e o que já foi pago', async () => {
    // As quatro tabelas da `0044` que carregam dinheiro de pessoa. Recortar o
    // participante e esquecer a FAIXA deixaria a empresa vizinha ler o percentual
    // combinado com a arquiteta — que é informação comercial mais sensível que o
    // documento em si. E `commission_closing_entries` é o pior dos quatro: é a
    // lista de quem recebeu quanto, por nome.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await participacaoDeTeste(abacaxi)
    const daUva = await participacaoDeTeste(uva)

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const participantes = await cliente.query<{ id: string }>(
          'SELECT id FROM order_participants',
        )
        const faixas = await cliente.query<{ participant_id: string }>(
          'SELECT participant_id FROM order_participant_tiers',
        )
        const reservas = await cliente.query<{ id: string }>('SELECT id FROM technical_reserves')
        const linhas = await cliente.query<{ amount_cents: string }>(
          'SELECT amount_cents FROM commission_closing_entries',
        )
        return {
          participantes: participantes.rows.map((r) => r.id),
          faixas: faixas.rows.map((r) => r.participant_id),
          reservas: reservas.rows.map((r) => r.id),
          valores: linhas.rows.map((r) => r.amount_cents),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o que é dela, nas quatro.
    expect(naAbacaxi.participantes).toContain(daAbacaxi.participante)
    expect(naAbacaxi.faixas).toContain(daAbacaxi.participante)
    expect(naAbacaxi.reservas).toContain(daAbacaxi.reserva)
    expect(naAbacaxi.valores).toContain(daAbacaxi.valorPago)

    // Negativo: e só isso.
    expect(naAbacaxi.participantes).not.toContain(daUva.participante)
    expect(naAbacaxi.faixas).not.toContain(daUva.participante)
    expect(naAbacaxi.reservas).not.toContain(daUva.reserva)
    expect(naAbacaxi.valores).not.toContain(daUva.valorPago)
    expect(naUva.participantes).not.toContain(daAbacaxi.participante)
    expect(naUva.valores).not.toContain(daAbacaxi.valorPago)
  })

  it('o PERFIL de comissão não atravessa — nem pelo UPDATE', async () => {
    // `commission_tiers` é o cadastro, e ele é POR EMPRESA de propósito: a mesma
    // arquiteta vale 5% numa praça e 3% na outra. Um UPDATE que alcançasse a
    // linha da vizinha mudaria quanto ELA paga.
    const { abacaxi, uva, parceiroAbacaxi } = banco.cenario

    for (const empresa of [abacaxi, uva]) {
      await comEmpresa(banco.dono, empresa, (cliente) =>
        cliente.query(
          `INSERT INTO commission_tiers (tenant_id, partner_id, product_group, percent)
           VALUES ($1, $2, 'ISOLAMENTO', $3)
           ON CONFLICT (tenant_id, employee_id, partner_id, product_group, operator, discount_percent)
             DO UPDATE SET percent = EXCLUDED.percent`,
          [empresa, parceiroAbacaxi, empresa === abacaxi ? 50_000 : 30_000],
        ),
      )
    }

    const { proprio, alheio, sobrou } = await comEmpresa(
      banco.runtime,
      abacaxi,
      async (cliente) => {
        const p = await cliente.query(
          `UPDATE commission_tiers SET percent = 10000 WHERE product_group = 'ISOLAMENTO'`,
        )
        const a = await cliente.query(
          `UPDATE commission_tiers SET percent = 999999
            WHERE tenant_id = $1 AND product_group = 'ISOLAMENTO'`,
          [uva],
        )
        const s = await cliente.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM commission_tiers WHERE product_group = 'ISOLAMENTO'`,
        )
        return { proprio: p.rowCount, alheio: a.rowCount, sobrou: s.rows[0]?.n }
      },
    )

    expect(proprio).toBe(1)
    expect(alheio).toBe(0)
    expect(sobrou).toBe(1)

    // E a da UVA continua valendo o que valia.
    const naUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ percent: number }>(
        `SELECT percent FROM commission_tiers WHERE product_group = 'ISOLAMENTO'`,
      )
      return rows[0]?.percent
    })
    expect(naUva).toBe(30_000)
  })

  it('o RECEBIMENTO não atravessa — nem o cabeçalho, nem a grade conferida', async () => {
    // A `0047` trouxe duas tabelas por empresa de uma vez, e as duas precisam do
    // caso próprio pela mesma razão da `0034`: entrar na prova negativa sem
    // nunca ter ficado vermelha por si é a diferença entre estar coberto e estar
    // na lista.
    //
    // O que vaza aqui, se vazar, é o preço da concorrência: quem entrega para a
    // vizinha, com que nota e o que veio a menos. A grade é a SEGUNDA porta —
    // uma consulta que nem cita `goods_receipts` lê quantidade e divergência da
    // compra alheia.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await recebimentoDeTeste(abacaxi)
    const daUva = await recebimentoDeTeste(uva)

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const cabecalhos = await cliente.query<{ id: string }>('SELECT id FROM goods_receipts')
        const grade = await cliente.query<{ receipt_id: string }>(
          'SELECT receipt_id FROM goods_receipt_items',
        )
        return {
          notas: cabecalhos.rows.map((r) => r.id),
          linhas: grade.rows.map((r) => r.receipt_id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê a compra dela.
    expect(naAbacaxi.notas).toContain(daAbacaxi)
    expect(naAbacaxi.linhas).toContain(daAbacaxi)
    expect(naUva.notas).toContain(daUva)
    expect(naUva.linhas).toContain(daUva)

    // Negativo: e só isso.
    expect(naAbacaxi.notas).not.toContain(daUva)
    expect(naAbacaxi.linhas).not.toContain(daUva)
    expect(naUva.notas).not.toContain(daAbacaxi)
    expect(naUva.linhas).not.toContain(daAbacaxi)
  })

  it('a ENTREGA não atravessa — o romaneio e o FATO físico, os dois', async () => {
    // A `0048` acrescentou duas tabelas por empresa, e as duas contam coisa que
    // a vizinha não pode ver por razões diferentes: `deliveries` diz o ENDEREÇO
    // da obra e quem assinou; `order_fulfillments` diz o RITMO da loja — quanto
    // ela separa por dia, e quanto está atrasado. Recortar uma e esquecer a
    // outra deixaria o ritmo legível por uma consulta que nem cita o romaneio.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await entregaDeTeste(abacaxi, 'Obra da Abacaxi')
    const daUva = await entregaDeTeste(uva, 'Obra da Uva')

    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const romaneios = await cliente.query<{ id: string }>('SELECT id FROM deliveries')
        const fatos = await cliente.query<{ id: string }>('SELECT id FROM order_fulfillments')
        return {
          romaneios: romaneios.rows.map((r) => r.id),
          fatos: fatos.rows.map((r) => r.id),
        }
      })

    const naAbacaxi = await vistos(abacaxi)
    const naUva = await vistos(uva)

    // Positivo primeiro: cada uma vê o seu, nas duas tabelas.
    expect(naAbacaxi.romaneios).toContain(daAbacaxi.entrega)
    expect(naAbacaxi.fatos).toContain(daAbacaxi.fato)
    expect(naUva.romaneios).toContain(daUva.entrega)

    // Negativo: e só isso.
    expect(naAbacaxi.romaneios).not.toContain(daUva.entrega)
    expect(naAbacaxi.fatos).not.toContain(daUva.fato)
    expect(naUva.romaneios).not.toContain(daAbacaxi.entrega)
    expect(naUva.fatos).not.toContain(daAbacaxi.fato)
  })

  it('UPDATE não fecha o romaneio da outra empresa', async () => {
    // Fechar entrega alheia não é só ver dado alheio: é AFIRMAR que o cliente da
    // vizinha recebeu. A política de UPDATE é o que recusa, e ela recusa em
    // silêncio — zero linhas afetadas, sem erro.
    const { abacaxi, uva } = banco.cenario
    const daUva = await entregaDeTeste(uva, 'Obra da Uva')

    const afetadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        `UPDATE deliveries SET status = 'closed', closed_at = now(),
                delivered_at = now(), received_by = 'invasor' WHERE id = $1`,
        [daUva.entrega],
      )
      return r.rowCount
    })
    expect(afetadas).toBe(0)

    const continua = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ status: string }>(
        'SELECT status FROM deliveries WHERE id = $1',
        [daUva.entrega],
      )
      return rows[0]?.status
    })
    expect(continua).toBe('open')
  })
})

// --- 2. sem empresa declarada: zero linhas, sem erro --------------------------

describe('2. omissão devolve vazio, nunca dado alheio', () => {
  it('sem SET LOCAL a consulta volta vazia e não estoura', async () => {
    const { abacaxi } = banco.cenario

    // Positivo: com empresa, vem coisa. Sem esta metade o teste passaria contra
    // um banco vazio, contra uma tabela inexistente, contra qualquer coisa.
    expect((await precos(abacaxi)).length).toBeGreaterThan(0)

    const cliente = await banco.runtime.connect()
    try {
      const { rows } = await cliente.query('SELECT variant_id FROM product_tenant')
      expect(rows).toEqual([])
    } finally {
      cliente.release()
    }
  })

  it('GUC vazio não estoura o cast para uuid', async () => {
    // O que o `NULLIF` do predicado compra, isolado. Sem ele, `''::uuid` levanta
    // `invalid input syntax for type uuid` e a listagem devolve 500 em vez de
    // vazio — numa conexão de pool que ainda não recebeu a empresa, ou seja, de
    // forma intermitente e difícil de reproduzir.
    const cliente = await banco.runtime.connect()
    try {
      await cliente.query('BEGIN')
      await declararEmpresa(cliente, '')
      const { rows } = await cliente.query('SELECT variant_id FROM product_tenant')
      await cliente.query('COMMIT')
      expect(rows).toEqual([])
    } finally {
      cliente.release()
    }
  })

  it('conexão reciclada do pool não carrega a empresa anterior', async () => {
    // O caso que justifica `SET LOCAL` em vez de `SET`. Um único slot: o segundo
    // uso é garantidamente a MESMA conexão física, não sorteio. Se o segundo
    // pedido enxergasse a empresa do primeiro, o vazamento aconteceria sem
    // ninguém escrever uma linha de código errada.
    const pool = new Pool({ connectionString: banco.urlRuntime, max: 1 })
    try {
      const comEmpresaDeclarada = await comEmpresa(pool, banco.cenario.abacaxi, async (c) => {
        const r = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM product_tenant')
        return r.rows[0]?.n as number
      })
      expect(comEmpresaDeclarada).toBeGreaterThan(0)

      const cliente = await pool.connect()
      try {
        const { rows } = await cliente.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM product_tenant',
        )
        expect(rows[0]?.n).toBe(0)
      } finally {
        cliente.release()
      }
    } finally {
      await pool.end()
    }
  })
})

describe('1b. as listas de apoio da 0058 — uma recortada, quatro compartilhadas', () => {
  it('o CENTRO DE CUSTO não atravessa — nem na leitura, nem pelo UPDATE', async () => {
    // O positivo antes do negativo: sem ele, um cenário vazio passaria por
    // acidente, que é o modo de falha silenciosa desta bateria.
    const { abacaxi, uva } = banco.cenario
    const daUva = await centroDeCustoDeTeste(uva, 'Administrativo da uva')

    const vistosPelaUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cost_centers')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaUva).toContain(daUva)

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cost_centers')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaAbacaxi).not.toContain(daUva)

    // `USING` da política de UPDATE. Desativar o centro de custo alheio tiraria
    // do financeiro da outra empresa a conta para onde a despesa vai.
    const alcancados = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('UPDATE cost_centers SET active = false WHERE id = $1', [daUva])
      return r.rowCount
    })
    expect(alcancados).toBe(0)

    const aindaAtivo = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ active: boolean }>(
        'SELECT active FROM cost_centers WHERE id = $1',
        [daUva],
      )
      return rows[0]?.active
    })
    expect(aindaAtivo).toBe(true)
  })

  it('o DELETE também não alcança o centro de custo da outra empresa', async () => {
    const { abacaxi, uva } = banco.cenario
    const daUva = await centroDeCustoDeTeste(uva, 'Só a uva apaga o que é dela')

    const apagados = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('DELETE FROM cost_centers WHERE id = $1', [daUva])
      return r.rowCount
    })
    expect(apagados).toBe(0)

    const sobreviveu = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query('SELECT 1 FROM cost_centers WHERE id = $1', [daUva])
      return rows.length
    })
    expect(sobreviveu).toBe(1)
  })

  it('as outras QUATRO listas são compartilhadas — e isso é o desenho', async () => {
    // O contraponto, e ele mede tanto quanto os negativos: município, banco,
    // unidade e acabamento são dado do GRUPO. Se alguém lhes der `tenant_id`
    // amanhã "por simetria", a lista some para quem não a cadastrou e o combo do
    // cadastro de produto fica vazio na segunda empresa — com o RLS parecendo
    // estar fazendo o certo. É o caso que reprova essa mudança.
    const { abacaxi, uva } = banco.cenario
    // Seis caracteres, porque `banks.code` é varchar(8) e o prefixo come um.
    const marca = randomUUID().replaceAll('-', '').slice(0, 6)
    // `ck_cities_ibge_code` exige SETE dígitos — a marca hexadecimal não serve.
    const ibge = `9${Number.parseInt(marca, 16).toString().padStart(6, '0').slice(-6)}`

    await banco.dono.query(`INSERT INTO cities (ibge_code, name, state) VALUES ($1, $2, 'SP')`, [
      ibge,
      `Cidade ${marca}`,
    ])
    await banco.dono.query(`INSERT INTO banks (code, name) VALUES ($1, $2)`, [
      `B${marca}`,
      `Banco ${marca}`,
    ])
    await banco.dono.query(
      `INSERT INTO units_of_measure (code, name, is_length) VALUES ($1, $2, true)`,
      [`U${marca}`, `Unidade ${marca}`],
    )
    await banco.dono.query(
      `INSERT INTO finishes (code, name, application) VALUES ($1, $2, 'both')`,
      [`A${marca}`, `Acabamento ${marca}`],
    )

    for (const empresa of [abacaxi, uva]) {
      const contagens = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{
          cidades: number
          bancos: number
          unidades: number
          acabamentos: number
        }>(
          `SELECT (SELECT count(*)::int FROM cities            WHERE name LIKE $1) AS cidades,
                  (SELECT count(*)::int FROM banks             WHERE name LIKE $1) AS bancos,
                  (SELECT count(*)::int FROM units_of_measure  WHERE name LIKE $1) AS unidades,
                  (SELECT count(*)::int FROM finishes          WHERE name LIKE $1) AS acabamentos`,
          [`%${marca}`],
        )
        return rows[0]
      })
      expect(contagens).toEqual({ cidades: 1, bancos: 1, unidades: 1, acabamentos: 1 })
    }
  })
})

// --- 3. escrita em nome de outra empresa ---------------------------------------

describe('3. escrita não atravessa a fronteira', () => {
  it('INSERT com tenant_id de outra empresa é recusado pelo WITH CHECK', async () => {
    const { abacaxi, uva, produtoAbacaxi } = banco.cenario
    const nova = await varianteNova(produtoAbacaxi)

    // Positivo: o mesmo INSERT, na própria empresa, funciona.
    await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      await cliente.query(
        'INSERT INTO product_tenant (tenant_id, variant_id, price_cents) VALUES ($1,$2,1000)',
        [abacaxi, nova],
      )
    })

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'INSERT INTO product_tenant (tenant_id, variant_id, price_cents) VALUES ($1,$2,1000)',
          [uva, nova],
        )
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('UPDATE não consegue MOVER a linha para outra empresa', async () => {
    // O `WITH CHECK` da política de UPDATE, isolado: sem ele, `USING` deixaria
    // ler e alterar a própria linha — inclusive trocando o dono dela.
    const { abacaxi, uva, varianteAbacaxi } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE product_tenant SET tenant_id = $1 WHERE variant_id = $2', [
          uva,
          varianteAbacaxi,
        ])
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('não dá para MOVER um vínculo de colaborador para a outra empresa', async () => {
    // O mesmo `WITH CHECK` do caso acima, agora sobre a tabela onde ele decide
    // PERMISSÃO e não preço. Sem ele, quem já opera a abacaxi se muda para a uva
    // com um UPDATE de uma coluna — e chega lá com o papel que tem aqui, sem que
    // ninguém da uva tenha concedido nada.
    const { abacaxi, uva } = banco.cenario
    const pessoa = await pessoaDeTeste('Tenta Se Mudar Sozinha')
    await vincularComCargo(abacaxi, pessoa, null, null)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE employee_company SET tenant_id = $1 WHERE employee_id = $2', [
          uva,
          pessoa,
        ])
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('pedido NÃO nasce do orçamento de outra empresa — a FK composta na ORIGEM', async () => {
    // A variação mais perigosa do ataque, porque o alvo não é uma linha filha: é
    // a ORIGEM. A uva grava um pedido dela apontando `quote_id` para o orçamento
    // da abacaxi. O `tenant_id` da linha é o dela, então o `WITH CHECK` APROVA —
    // o pedido é legitimamente da uva. Quem recusa é a chave composta, que não
    // encontra `(uva, orçamento-da-abacaxi)` em `quotes`.
    //
    // Sem ela, a uva teria um pedido cujo `quoteNumber` resolve para um
    // documento que ela não pode ler — e a tela mostraria "veio do orçamento
    // 1234" apontando para o orçamento da vizinha.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Origem alvo do vizinho')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO orders (tenant_id, quote_id, customer_id, customer_name)
           VALUES ($1, $2, $3, 'Pedido intruso')`,
          [uva, daAbacaxi.orcamento, banco.cenario.parceiroUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_orders_quote')
  })

  it('preço só existe para variante que existe — a FK segue valendo', async () => {
    // Depois da `0005` esta FK é SIMPLES, e não composta: a variante não pertence
    // a empresa nenhuma, então não há cruzamento a proibir. O que ela ainda
    // impede é preço órfão, e isso continua sendo garantia do banco.
    const { abacaxi } = banco.cenario
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'INSERT INTO product_tenant (tenant_id, variant_id, price_cents) VALUES ($1,$2,100)',
          [abacaxi, '00000000-0000-4000-8000-000000000000'],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_product_tenant_variant')
  })

  it('item NÃO pende do orçamento de outra empresa — a FK composta voltou', async () => {
    // A `0005` deixou o schema sem nenhuma FK composta e avisou que a primeira
    // tabela por empresa apontando para outra teria de trazê-la de volta. É esta.
    //
    // O ataque que ela barra: a empresa uva grava um item apontando para o
    // orçamento da abacaxi. O `tenant_id` da linha é o dela — então o `WITH
    // CHECK` da política APROVA, porque a linha é legitimamente sua. Quem recusa
    // é a chave composta, que não encontra `(uva, orçamento-da-abacaxi)` em
    // `quotes`. Sem ela, a grade de um documento teria linhas de duas empresas.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await orcamentoDeTeste(abacaxi, 'Alvo do vizinho')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO quote_items (tenant_id, quote_id, line_number, description,
                                    quantity, unit_price_cents)
           VALUES ($1, $2, 1, 'Item intruso', 1, 100)`,
          [uva, daAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_quote_items_quote')
  })

  it('linha de SERVIÇO não pende do documento de outra empresa — orçamento e pedido', async () => {
    // O mesmo ataque do item de produto, na grade que a `0034` abriu: a uva
    // grava uma linha de serviço apontando para o documento da abacaxi. O
    // `tenant_id` da linha é o DELA, então o `WITH CHECK` da política APROVA —
    // a linha é legitimamente sua. Quem recusa é a chave composta.
    //
    // Os dois documentos no MESMO caso de propósito: `quote_service_items` e
    // `order_service_items` nasceram na mesma migração, e uma delas ter esquecido
    // o `tenant_id` na FK é exatamente o erro que passa despercebido em revisão.
    const { abacaxi, uva, servicoUva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Alvo do vizinho, com serviço')

    const noOrcamento = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO quote_service_items (tenant_id, quote_id, line_number, service_id,
                                            description, quantity, unit_price_cents)
           VALUES ($1, $2, 9, $3, 'Serviço intruso', 1, 100)`,
          // O serviço é o DA UVA de propósito: com o da abacaxi, as duas FKs
          // recusariam e o caso mediria a que disparasse primeiro. Aqui só uma
          // pode falhar — a do DOCUMENTO, que é a deste caso.
          [uva, daAbacaxi.orcamento, servicoUva],
        )
      }),
    )
    expect(noOrcamento.code).toBe('23503')
    expect(noOrcamento.message).toContain('fk_quote_service_items_quote')

    const noPedido = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO order_service_items (tenant_id, order_id, line_number, service_id,
                                            description, quantity, unit_price_cents)
           VALUES ($1, $2, 9, $3, 'Serviço intruso', 1, 100)`,
          [uva, daAbacaxi.pedido, servicoUva],
        )
      }),
    )
    expect(noPedido.code).toBe('23503')
    expect(noPedido.message).toContain('fk_order_service_items_order')
  })

  it('o desconto por grupo não PENDE do documento do vizinho — a FK composta recusa', async () => {
    // O mesmo ataque das linhas de serviço, no rodapé que a `0091` abriu: a uva
    // grava um desconto apontando para o documento da abacaxi. O `tenant_id` da
    // linha é o DELA, então o `WITH CHECK` da política APROVA — a linha é
    // legitimamente sua. Quem recusa é a chave composta.
    //
    // Os dois documentos no MESMO caso de propósito: `quote_group_discounts` e
    // `order_group_discounts` nasceram na mesma migração, e uma delas ter
    // esquecido o `tenant_id` na FK é o erro que passa despercebido em revisão.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await pedidoDeTeste(abacaxi, 'Alvo do vizinho, com desconto')
    const grupo = await grupoDeTeste()

    const noOrcamento = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO quote_group_discounts (tenant_id, quote_id, product_group_id,
                                              product_group_name, discount_percent)
           VALUES ($1, $2, $3, 'Grupo intruso', 100000)`,
          [uva, daAbacaxi.orcamento, grupo],
        )
      }),
    )
    expect(noOrcamento.code).toBe('23503')
    expect(noOrcamento.message).toContain('fk_quote_group_discounts_quote')

    const noPedido = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO order_group_discounts (tenant_id, order_id, product_group_id,
                                              product_group_name, discount_percent)
           VALUES ($1, $2, $3, 'Grupo intruso', 100000)`,
          [uva, daAbacaxi.pedido, grupo],
        )
      }),
    )
    expect(noPedido.code).toBe('23503')
    expect(noPedido.message).toContain('fk_order_group_discounts_order')
  })

  it('COMPRAS não atravessa — pedido e ordem, na leitura e pelo UPDATE', async () => {
    // As duas cabeças do módulo (0037/0038) no mesmo caso, pela razão que já
    // valeu para as linhas de serviço: elas nasceram no mesmo trilho, e uma
    // delas ter esquecido uma das quatro políticas é o erro que passa em
    // revisão. A guarda que varre o catálogo pega política AUSENTE; ela não pega
    // política que existe e não recorta.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario
    const daAbacaxi = await compraDeTeste(abacaxi, parceiroAbacaxi, 'PC-ABA')
    const daUva = await compraDeTeste(uva, parceiroUva, 'PC-UVA')

    const pedidosVistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>('SELECT id FROM purchase_requests')
        return rows.map((r) => r.id)
      })
    const ordensVistas = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ id: string }>('SELECT id FROM purchase_orders')
        return rows.map((r) => r.id)
      })

    // Positivo primeiro: cada uma vê a sua. Sem isto, um recorte que esconde
    // TUDO passaria nos negativos abaixo e o caso não mediria nada.
    expect(await pedidosVistos(abacaxi)).toContain(daAbacaxi.pedido)
    expect(await ordensVistas(uva)).toContain(daUva.ordem)
    // Negativo: e nada da outra.
    expect(await pedidosVistos(abacaxi)).not.toContain(daUva.pedido)
    expect(await ordensVistas(uva)).not.toContain(daAbacaxi.ordem)

    // O UPDATE não alcança: cancelar a ordem da vizinha afeta zero linhas, em
    // SILÊNCIO — é o modo de falha que o `GRANT` não pega e a política pega.
    const alcancadas = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rowCount } = await cliente.query(
        "UPDATE purchase_orders SET status = 'cancelled' WHERE id = $1",
        [daAbacaxi.ordem],
      )
      return rowCount
    })
    expect(alcancadas).toBe(0)

    // E o `WITH CHECK` impede MOVER a ordem para a outra empresa — o modo que o
    // `USING` sozinho não pega, porque a linha É visível para quem a move.
    await expect(
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE purchase_orders SET tenant_id = $2 WHERE id = $1', [
          daAbacaxi.ordem,
          uva,
        ])
      }),
    ).rejects.toThrow()
  })

  it('linha de ORDEM não agrupa pedido de outra empresa — a FK de TRÊS colunas', async () => {
    // O ataque central deste módulo, e o que a chave composta existe para
    // recusar: a uva monta uma ordem SUA e nela agrupa uma linha do pedido da
    // abacaxi. O `tenant_id` da linha é o DELA, então o `WITH CHECK` da política
    // APROVA — a linha é legitimamente sua, e o RLS filtra linha, não valida
    // referência. Quem recusa é `fk_purchase_order_items_origem`.
    //
    // Esta FK é a de mais colunas do repo (tenant + pedido + número da linha),
    // e é assim porque a origem é a LINHA e não o documento: agrupar é o que
    // este módulo faz, e agrupar pela linha errada é o defeito que ele pode ter.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario
    const daAbacaxi = await compraDeTeste(abacaxi, parceiroAbacaxi, 'PC-ALVO')
    const daUva = await compraDeTeste(uva, parceiroUva, 'PC-LADRA')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO purchase_order_items (tenant_id, purchase_order_id, line_number,
                                             source_request_id, source_line_number,
                                             description, quantity, unit_cost_cents,
                                             total_cents, destination)
           VALUES ($1, $2, 9, $3, 1, 'Peça do vizinho', 1, 100, 100, 'stock')`,
          [uva, daUva.ordem, daAbacaxi.pedido],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_purchase_order_items_origem')
  })

  it('a mesma linha de pedido não entra em DUAS ordens — é o índice, não o handler', async () => {
    // `urn:cabinet:erro:item-ja-em-ordem` do contrato é uma CORRIDA: dois
    // compradores montando ordem ao mesmo tempo, cada um lendo que a linha está
    // aberta. Uma conferência de aplicação entre o SELECT e o INSERT não fecha
    // essa janela; o índice único fecha, no COMMIT.
    //
    // Dentro da MESMA empresa de propósito: o recorte entre empresas já foi
    // medido acima, e o que se prova aqui é a unicidade — que é a garantia que
    // sustenta a regra de negócio, não o isolamento.
    const { abacaxi, parceiroAbacaxi } = banco.cenario
    const primeira = await compraDeTeste(abacaxi, parceiroAbacaxi, 'PC-UNICA')
    const segunda = await compraDeTeste(abacaxi, parceiroAbacaxi, 'PC-SEGUNDA')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO purchase_order_items (tenant_id, purchase_order_id, line_number,
                                             source_request_id, source_line_number,
                                             description, quantity, unit_cost_cents,
                                             total_cents, destination)
           VALUES ($1, $2, 2, $3, 1, 'Mesma linha, outra ordem', 1, 100, 100, 'stock')`,
          // `line_number` 2 e não 1 DE PROPÓSITO: a segunda ordem já nasce com
          // a linha 1, e um 1 aqui bateria na PRIMARY KEY antes de chegar ao
          // índice de origem. O caso ficaria verde medindo a restrição errada —
          // foi o que ele acusou na segunda execução, apontando `pk_` no lugar
          // de `uq_`.
          [abacaxi, segunda.ordem, primeira.pedido],
        )
      }),
    )
    // 23505 = unique_violation. O código importa: é por ele que a borda
    // distingue esta recusa das outras e responde a URN certa.
    expect(erro.code).toBe('23505')
    expect(erro.message).toContain('uq_purchase_order_items_origem')
  })

  it('ordem de compra só aponta para condição de pagamento da própria empresa', async () => {
    const { abacaxi, uva, parceiroAbacaxi } = banco.cenario
    const { ordem } = await compraDeTeste(abacaxi, parceiroAbacaxi, 'PC-PAGAMENTO')
    const condicaoAlheia = await condicaoDeTeste(uva, 'Condição só da uva para compra')

    for (const [caso, paymentTermId] of [
      ['outra empresa', condicaoAlheia],
      ['inexistente', randomUUID()],
    ] as const) {
      const erro = await capturar(() =>
        comEmpresa(banco.dono, abacaxi, (cliente) =>
          cliente.query('UPDATE purchase_orders SET payment_term_id = $1 WHERE id = $2', [
            paymentTermId,
            ordem,
          ]),
        ),
      )
      expect(erro.code, caso).toBe('23503')
      expect(erro.message, caso).toContain('fk_purchase_orders_payment_term')
    }
  })

  it('devolução não nasce sobre a VENDA da vizinha, e item não pende do documento dela', async () => {
    // Os dois degraus da `0063` no mesmo caso, porque o erro que passa em
    // revisão é UMA das duas chaves ter esquecido o `tenant_id`:
    //
    //   1. o CABEÇALHO apontando para `orders` da outra empresa — seria a uva
    //      registrando a devolução de uma venda que não é dela, e o crédito
    //      saindo do bolso da vizinha;
    //   2. o ITEM apontando para a devolução da outra empresa — a linha entra
    //      com o `tenant_id` da uva, então o `WITH CHECK` da política APROVA.
    //      Quem recusa é a chave composta.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await devolucaoDeTeste(abacaxi, 'Alvo da vizinha')

    const noCabecalho = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO sales_returns (tenant_id, order_id, customer_id, customer_name)
           VALUES ($1, $2, $3, 'Cliente intruso')`,
          [uva, daAbacaxi.pedido, banco.cenario.parceiroUva],
        )
      }),
    )
    expect(noCabecalho.code).toBe('23503')
    expect(noCabecalho.message).toContain('fk_sales_returns_order')

    const noItem = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO sales_return_items (tenant_id, return_id, line_number,
                                           description, quantity, unit_price_cents)
           VALUES ($1, $2, 9, 'Peça intrusa', 1, 100)`,
          [uva, daAbacaxi.devolucao],
        )
      }),
    )
    expect(noItem.code).toBe('23503')
    expect(noItem.message).toContain('fk_sales_return_items_return')
  })

  it('linha de serviço NÃO pende do CADASTRO de outra empresa — a FK composta', async () => {
    // Era o caso do preço órfão, com FK SIMPLES, enquanto `services` era da
    // organização. A `0069` pôs empresa na tabela e a FK virou COMPOSTA — então
    // o que este caso mede mudou junto, e para um ataque mais forte: a uva grava
    // uma linha de serviço apontando para o CADASTRO da abacaxi.
    //
    // O `tenant_id` da linha é o dela, então o `WITH CHECK` da política APROVA —
    // a linha é legitimamente sua. Quem recusa é a chave composta, que não
    // encontra `(uva, servico-da-abacaxi)` em `services`. É a diferença que a
    // `0069` documenta: o RLS filtra LINHA e não valida REFERÊNCIA, e integridade
    // referencial ignora política SEMPRE.
    const { uva, servicoAbacaxi } = banco.cenario
    const daUva = await pedidoDeTeste(uva, 'Obra que tenta citar o serviço vizinho')

    // Linha 2: a 1 já é a que o helper semeia, e colidir na PK reprovaria por um
    // motivo que não é o deste caso.
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO quote_service_items
             (tenant_id, quote_id, line_number, service_id, description, quantity,
              unit_price_cents)
           VALUES ($1, $2, 2, $3, 'Instalação do vizinho', 1, 10000)`,
          [uva, daUva.orcamento, servicoAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_quote_service_items_service')
  })

  it('barra NÃO pende da fase de outra empresa — a FK composta, no segundo degrau', async () => {
    // O mesmo ataque do item de orçamento, agora com um degrau a mais: a uva
    // grava uma barra apontando para a FASE da abacaxi. O `tenant_id` da linha é
    // o dela, então o `WITH CHECK` da política APROVA — a linha é legitimamente
    // sua. Quem recusa é a chave composta, que não encontra
    // `(uva, fase-da-abacaxi)` em `plan_phases`.
    //
    // Sem ela, o gantt de um projeto teria barras de duas empresas na mesma
    // faixa, e nenhuma consulta do módulo perceberia: ele lê os itens PELA fase.
    const { abacaxi, uva } = banco.cenario
    const daAbacaxi = await planoDeTeste(abacaxi, 'Faixa alvo do vizinho')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO plan_items (tenant_id, phase_id, label, kind, starts_on, ends_on)
           VALUES ($1, $2, 'Barra intrusa', 'task', '2026-01-01', '2026-01-02')`,
          [uva, daAbacaxi.fase],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_plan_items_phase')
  })

  it('depósito NÃO pende do PAI de outra empresa — a FK composta, agora sobre si mesma', async () => {
    // `stock_locations` é a primeira tabela por empresa que aponta para SI
    // MESMA, e o ataque é o de sempre com uma volta a mais: a uva cadastra uma
    // "rua" pendurada no "prédio" da abacaxi. O `tenant_id` da linha é o dela,
    // então o `WITH CHECK` APROVA — a linha é legitimamente sua. Quem recusa é a
    // chave composta, que não encontra `(uva, deposito-da-abacaxi)`.
    //
    // Sem ela a árvore de depósitos de uma empresa teria galhos da outra, e o
    // `WITH RECURSIVE` que monta o caminho seguiria por eles sem notar nada: a
    // consulta lê o pai PELO id, e o id existe.
    const { uva, depositoAbacaxi } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO stock_locations (tenant_id, parent_id, code, name)
           VALUES ($1, $2, 'RUA-INTRUSA', 'Rua pendurada no vizinho')`,
          [uva, depositoAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_stock_locations_parent')
  })

  it('parcela NÃO pende do título de outra empresa, e a baixa não pende da parcela', async () => {
    // Os dois degraus da `0038`, e o dano de cada um é diferente:
    //
    //   parcela intrusa  → a uva cria uma cobrança dentro do título da abacaxi.
    //                      O total do título deixa de bater com a soma das
    //                      parcelas, e nenhuma das duas empresas enxerga as duas
    //                      metades para notar.
    //   baixa intrusa    → a uva dá por paga uma parcela da abacaxi. `settled_cents`
    //                      é UPDATE à parte, então a parcela continuaria em aberto
    //                      com uma baixa pendurada — e a conciliação nunca fecha.
    const { uva, financeiroAbacaxi, financeiroUva } = banco.cenario

    const daParcela = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO financial_installments (tenant_id, title_id, sequence, due_date, amount_cents)
           VALUES ($1, $2, 9, DATE '2026-12-01', 1000)`,
          [uva, financeiroAbacaxi.titulo],
        )
      }),
    )
    expect(daParcela.code).toBe('23503')
    expect(daParcela.message).toContain('fk_financial_installments_title')

    const daBaixa = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO financial_settlements
             (tenant_id, installment_id, amount_cents, payment_mode_id)
           VALUES ($1, $2, 1000, $3)`,
          [uva, financeiroAbacaxi.parcelas[1], financeiroUva.modo],
        )
      }),
    )
    expect(daBaixa.code).toBe('23503')
    expect(daBaixa.message).toContain('fk_financial_settlements_installment')
  })

  it('título NÃO classifica no plano de contas da outra empresa', async () => {
    // O `WITH CHECK` aprova — a linha é legitimamente da uva. Quem recusa é a
    // chave composta, que não acha `(uva, conta-da-abacaxi)`.
    //
    // Se passasse, o dano seria de LEITURA e silencioso: o gerencial da abacaxi
    // somaria uma receita que não é dela, e a linha que a explica está numa
    // empresa que ela não enxerga. Um relatório errado sem nenhuma linha errada
    // à vista.
    const { uva, financeiroAbacaxi, parceiroUva } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO financial_titles
             (tenant_id, direction, number, partner_id, partner_name, chart_account_id, total_cents)
           VALUES ($1, 'receivable', nextval('financial_receivable_number_seq'), $2,
                   'Cliente intruso', $3, 1000)`,
          [uva, parceiroUva, financeiroAbacaxi.conta],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_financial_titles_chart_account')
  })

  it('conta contábil NÃO pende do grupo de outra empresa — a árvore, de novo', async () => {
    // O mesmo ataque de `stock_locations`, na segunda tabela por empresa que
    // aponta para si mesma. Aqui o galho intruso faria a soma de um ramo do
    // plano incluir conta que a empresa não enxerga.
    const { uva, financeiroAbacaxi } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO chart_of_accounts (tenant_id, parent_id, code, name)
           VALUES ($1, $2, '9.9-INTRUSA', 'Conta pendurada no vizinho')`,
          [uva, financeiroAbacaxi.contaPai],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_chart_of_accounts_parent')
  })

  it('a BAIXA é append-only: o runtime não tem UPDATE nem DELETE nela', async () => {
    // A trava aqui não é política, é GRANT — o mesmo padrão de `stock_movements`
    // e `audit_log`. Baixa é fato consumado: corrigir é estornar, e reescrever
    // apagaria a evidência de que o erro aconteceu.
    //
    // O caso é POSITIVO antes de negativo: a leitura, que é concedida, funciona.
    const { abacaxi, financeiroAbacaxi } = banco.cenario

    const leu = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ n: string }>(
        'SELECT count(*) AS n FROM financial_settlements',
      )
      return Number(rows[0]?.n)
    })
    expect(leu).toBe(1)

    const doUpdate = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'UPDATE financial_settlements SET amount_cents = 1 WHERE id IS NOT NULL',
        )
      }),
    )
    // `42501` = insufficient_privilege. É o GRANT falando, não o RLS: sob RLS a
    // resposta seria zero linhas, em silêncio.
    expect(doUpdate.code).toBe('42501')

    const doDelete = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('DELETE FROM financial_settlements')
      }),
    )
    expect(doDelete.code).toBe('42501')

    // E a linha continua lá, com o valor que tinha.
    const intacta = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ amount_cents: string }>(
        'SELECT amount_cents FROM financial_settlements WHERE installment_id = $1',
        [financeiroAbacaxi.parcelas[0]],
      )
      return Number(rows[0]?.amount_cents)
    })
    expect(intacta).toBe(10_000)
  })

  it('saldo NÃO pende do depósito de outra empresa', async () => {
    // O mesmo ataque em `stock_balances`: a uva declara o saldo DELA dentro do
    // depósito da abacaxi. Se passasse, a soma por variante da abacaxi
    // continuaria certa (a linha é da uva e o RLS a esconde) e a da uva
    // apareceria num local que ela não enxerga — saldo invisível, que é pior do
    // que saldo errado.
    const { uva, depositoAbacaxi, varianteUva } = banco.cenario
    expect(depositoAbacaxi).not.toBe(banco.cenario.depositoUva)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty)
           VALUES ($1, $2, $3, 7)`,
          [uva, depositoAbacaxi, varianteUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_stock_balances_location')
  })

  it('movimento NÃO é lançado no depósito de outra empresa', async () => {
    // E o kardex, que ganhou o "onde" na `0030`. É o caso que fecha a trinca: a
    // coluna `location_id` sem FK composta deixaria a uva escrever no galpão da
    // abacaxi e o histórico apontaria para um lugar que ela não enxerga.
    const { uva, depositoAbacaxi, varianteUva } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO stock_movements (tenant_id, variant_id, location_id, delta,
                                        balance_after, reason)
           VALUES ($1, $2, $3, 1, 1, 'movimento intruso')`,
          [uva, varianteUva, depositoAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_stock_movements_location')
  })

  // --- pagamento (0048) -------------------------------------------------------

  it('INSERT de condição de pagamento para a OUTRA empresa é recusado', async () => {
    // `WITH CHECK` da política de INSERT. Sem ele, a abacaxi cadastraria uma
    // condição de 12× dentro da uva — e ninguém na uva saberia de onde veio.
    const { abacaxi, uva } = banco.cenario
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(`INSERT INTO payment_terms (tenant_id, name) VALUES ($1, 'Intrusa')`, [
          uva,
        ])
      }),
    )
    expect(erro.code).toBe('42501')
  })

  it('UPDATE não renomeia nem desativa a condição da outra empresa', async () => {
    // `USING` da política de UPDATE: quem pode escrever é quem pode escrever
    // DEMAIS. Desativar a condição alheia tira do combo dela uma forma de venda.
    const { abacaxi, uva } = banco.cenario
    const daUva = await condicaoDeTeste(uva, 'Condição só da uva')

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('UPDATE payment_terms SET active = false WHERE id = $1', [
        daUva,
      ])
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaAtiva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ active: boolean }>(
        'SELECT active FROM payment_terms WHERE id = $1',
        [daUva],
      )
      return rows[0]?.active
    })
    expect(aindaAtiva).toBe(true)
  })

  it('a condição da outra empresa não aparece na consulta sem WHERE', async () => {
    const { abacaxi, uva } = banco.cenario
    const daUva = await condicaoDeTeste(uva, 'Invisível para a abacaxi')

    const vistas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM payment_terms')
      return rows.map((r) => r.id)
    })
    expect(vistas).not.toContain(daUva)
  })

  it('as PARCELAS da condição alheia não vazam — a porta de baixo também fecha', async () => {
    // `payment_term_installments` guarda percentual e prazo: quem as lê sabe a
    // política comercial da outra empresa sem nunca tocar em `payment_terms`.
    const { abacaxi, uva } = banco.cenario
    const daUva = await condicaoDeTeste(uva, 'Com parcelas próprias')

    const vistas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ payment_term_id: string }>(
        'SELECT payment_term_id FROM payment_term_installments',
      )
      return rows.map((r) => r.payment_term_id)
    })
    expect(vistas).not.toContain(daUva)
  })

  // --- o ajuste por grupo de produto (0080) -----------------------------------

  it('o AJUSTE POR GRUPO da condição alheia não vaza — a terceira porta também fecha', async () => {
    // `payment_term_group_adjustments` guarda desconto e acréscimo por grupo:
    // quem o lê sabe a política de PREÇO da outra empresa por linha de produto,
    // sem nunca tocar em `payment_terms` nem nas parcelas. É a terceira porta da
    // mesma sala, e ela precisa de caso próprio pelo motivo que a memória já
    // pagou: a varredura confere POLÍTICA, não recorte — tabela sem caso passa
    // migrações inteiras com as duas guardas verdes.
    const { abacaxi, uva } = banco.cenario
    const grupo = await grupoDeProdutoDeTeste('PENDENTES DA PROVA')
    const daUva = await condicaoDeTeste(uva, 'Com ajuste por grupo')
    await ajusteDeTeste(uva, daUva, grupo, 50_000)

    const vistos = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ payment_term_id: string }>(
        'SELECT payment_term_id FROM payment_term_group_adjustments',
      )
      return rows.map((r) => r.payment_term_id)
    })
    expect(vistos).not.toContain(daUva)
  })

  it('INSERT de ajuste por grupo para a OUTRA empresa é recusado', async () => {
    // `WITH CHECK` da política de INSERT. Sem ele, a abacaxi penduraria um
    // desconto de 5% num grupo dentro da uva — e a uva venderia mais barato sem
    // ninguém lá ter decidido isso.
    const { abacaxi, uva } = banco.cenario
    const grupo = await grupoDeProdutoDeTeste('ARANDELAS DA PROVA')
    const daUva = await condicaoDeTeste(uva, 'Alvo do INSERT intruso')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO payment_term_group_adjustments
             (tenant_id, payment_term_id, product_group_id, discount_percent)
           VALUES ($1, $2, $3, 50000)`,
          [uva, daUva, grupo],
        )
      }),
    )
    expect(erro.code).toBe('42501')
  })

  it('UPDATE não muda o desconto por grupo da outra empresa', async () => {
    // `USING` da política de UPDATE — quem pode escrever é quem pode escrever
    // DEMAIS. Zerar o desconto alheio faz a outra empresa vender mais caro do
    // que prometeu, e o `rowCount` 0 é o que separa "recusado" de "não achei".
    const { abacaxi, uva } = banco.cenario
    const grupo = await grupoDeProdutoDeTeste('EMBUTIDOS DA PROVA')
    const daUva = await condicaoDeTeste(uva, 'Alvo do UPDATE intruso')
    await ajusteDeTeste(uva, daUva, grupo, 50_000)

    const alcancadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        'UPDATE payment_term_group_adjustments SET discount_percent = 0 WHERE payment_term_id = $1',
        [daUva],
      )
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaVale = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ discount_percent: number }>(
        'SELECT discount_percent FROM payment_term_group_adjustments WHERE payment_term_id = $1',
        [daUva],
      )
      return rows[0]?.discount_percent
    })
    expect(aindaVale).toBe(50_000)
  })

  it('DELETE não apaga o ajuste por grupo da outra empresa', async () => {
    // `USING` da política de DELETE, e ela tem caso próprio porque esta tabela
    // TEM `DELETE` no `GRANT` — ao contrário de `payment_terms`. O `PUT` integral
    // apaga e regrava, então a porta está aberta de propósito; o que a fecha para
    // o vizinho é só a política.
    const { abacaxi, uva } = banco.cenario
    const grupo = await grupoDeProdutoDeTeste('PLAFONS DA PROVA')
    const daUva = await condicaoDeTeste(uva, 'Alvo do DELETE intruso')
    await ajusteDeTeste(uva, daUva, grupo, 70_000)

    const apagadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        'DELETE FROM payment_term_group_adjustments WHERE payment_term_id = $1',
        [daUva],
      )
      return r.rowCount
    })
    expect(apagadas).toBe(0)

    const sobreviveu = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query(
        'SELECT 1 FROM payment_term_group_adjustments WHERE payment_term_id = $1',
        [daUva],
      )
      return rows.length
    })
    expect(sobreviveu).toBe(1)
  })

  it('ajuste da abacaxi não pende da condição da uva — a FK é COMPOSTA', async () => {
    // O que o RLS NÃO faz: ele filtra LINHA, não valida REFERÊNCIA, e integridade
    // referencial ignora política sempre. Com FK simples em `payment_term_id`, a
    // abacaxi penduraria o ajuste dela na condição da uva — linha legítima para o
    // RLS (o `tenant_id` é o dela) apontando para fora. Quem recusa é a chave
    // composta, e por isso ela tem caso próprio.
    const { abacaxi, uva } = banco.cenario
    const grupo = await grupoDeProdutoDeTeste('FITAS DA PROVA')
    const daUva = await condicaoDeTeste(uva, 'Condição de outra empresa')

    const erro = await capturar(() =>
      comEmpresa(banco.dono, abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO payment_term_group_adjustments
             (tenant_id, payment_term_id, product_group_id, discount_percent)
           VALUES ($1, $2, $3, 50000)`,
          [abacaxi, daUva, grupo],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_payment_term_group_adjustments_term')
  })

  it('a POLÍTICA de parcelamento não atravessa, e é singleton por empresa', async () => {
    // Uma linha por empresa (`PRIMARY KEY (tenant_id)`). Ler a da outra é ler o
    // limite de crédito que ela dá aos clientes dela.
    const { abacaxi, uva } = banco.cenario
    for (const [empresa, teto] of [
      [abacaxi, 3],
      [uva, 9],
    ] as const) {
      await comEmpresa(banco.dono, empresa, (cliente) =>
        cliente.query(
          `INSERT INTO installment_policy
             (tenant_id, min_total_to_install_cents, min_installment_cents, max_installments)
           VALUES ($1, 10000, 5000, $2)
           ON CONFLICT (tenant_id) DO UPDATE SET max_installments = EXCLUDED.max_installments`,
          [empresa, teto],
        ),
      )
    }

    for (const [empresa, esperado] of [
      [abacaxi, 3],
      [uva, 9],
    ] as const) {
      const linhas = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ max_installments: number }>(
          'SELECT max_installments FROM installment_policy',
        )
        return rows
      })
      // Uma linha só, e é a da empresa declarada — nunca as duas.
      expect(linhas).toHaveLength(1)
      expect(linhas[0]?.max_installments).toBe(esperado)
    }
  })

  it('o PLANO do documento alheio não vaza — quanto e quando o vizinho recebe', async () => {
    const { abacaxi, uva } = banco.cenario
    const daUva = await orcamentoDeTeste(uva, 'Obra com plano da Uva')

    const vistas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ quote_id: string }>(
        'SELECT quote_id FROM quote_installments',
      )
      return rows.map((r) => r.quote_id)
    })
    expect(vistas).not.toContain(daUva)
  })

  it('a FK do plano é COMPOSTA: parcela não pende de documento da outra empresa', async () => {
    // O RLS filtra LINHA e não valida REFERÊNCIA. Sem `tenant_id` nas duas pontas
    // da FK, a parcela da abacaxi penduraria no orçamento da uva — e a integridade
    // referencial ignora política SEMPRE, então nada mais pegaria isso.
    const { abacaxi, uva } = banco.cenario
    const daUva = await orcamentoDeTeste(uva, 'Obra alvo da FK composta')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO quote_installments (tenant_id, quote_id, number, due_date, amount_cents)
           VALUES ($1, $2, 9, DATE '2026-12-01', 1000)`,
          [abacaxi, daUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_quote_installments_quote')
  })

  it('o PLANO do PEDIDO alheio não vaza — o documento congelado tem a mesma porta', async () => {
    // Mesma porta do orçamento, do outro lado do congelamento: uma consulta que
    // nem cita `orders` diz quanto e quando o vizinho recebe pela venda fechada.
    const { abacaxi, uva } = banco.cenario
    const { pedido: daUva } = await pedidoDeTeste(uva, 'Venda com plano da Uva')

    const vistas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ order_id: string }>(
        'SELECT order_id FROM order_installments',
      )
      return rows.map((r) => r.order_id)
    })
    expect(vistas).not.toContain(daUva)
  })

  it('a FK do plano do pedido é COMPOSTA: parcela não pende de venda da outra empresa', async () => {
    // Não sobe o piso da prova negativa, e é o esperado: quem recusa aqui é a
    // chave estrangeira, que ignora política SEMPRE. Entra pela mesma razão dos
    // casos de FK do orçamento — mede a outra trava, a que o RLS não faz.
    const { abacaxi, uva } = banco.cenario
    const { pedido: daUva } = await pedidoDeTeste(uva, 'Venda alvo da FK composta')

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO order_installments (tenant_id, order_id, number, due_date, amount_cents)
           VALUES ($1, $2, 9, DATE '2026-12-01', 1000)`,
          [abacaxi, daUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_order_installments_order')
  })

  it('participante NÃO pende do pedido de outra empresa — a FK composta', async () => {
    // O RLS filtra LINHA e não valida REFERÊNCIA: sem `tenant_id` na chave
    // estrangeira, a abacaxi poderia pendurar um participante no pedido da uva e
    // o `WITH CHECK` não veria problema nenhum — a linha inserida é dela.
    const { abacaxi, uva, parceiroAbacaxi } = banco.cenario
    const daUva = await participacaoDeTeste(uva)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO order_participants (tenant_id, order_id, role, partner_id, percent)
           VALUES ($1, $2, 'professional', $3, 50000)`,
          [abacaxi, daUva.pedido, parceiroAbacaxi],
        ),
      ),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_order_participants_order')
  })

  it('faixa NÃO pende de participante de outra empresa — o segundo degrau', async () => {
    // Dois degraus, como o Planner: se só o primeiro levasse o tenant, o
    // percentual combinado numa empresa poderia ser lido pela consulta da outra
    // por um caminho que nem cita `orders`.
    const { abacaxi, uva } = banco.cenario
    const daUva = await participacaoDeTeste(uva)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO order_participant_tiers
             (tenant_id, participant_id, product_group, operator, discount_percent, percent)
           VALUES ($1, $2, 'LUMINARIA', '<=', 0, 50000)`,
          [abacaxi, daUva.participante],
        ),
      ),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_order_participant_tiers_participant')
  })

  it('linha de fechamento NÃO pende do fechamento de outra empresa', async () => {
    // A tabela é append-only e é a lista de quem recebeu. Gravar nela pendurado
    // no período da vizinha misturaria as duas folhas de pagamento.
    const { abacaxi, uva } = banco.cenario
    const daUva = await participacaoDeTeste(uva)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO commission_closing_entries
             (tenant_id, closing_id, partner_id, source_type, source_id,
              base_cents, percent, amount_cents)
           VALUES ($1, $2, $3, 'order', $4, 1000, 50000, 500)`,
          [abacaxi, daUva.fechamento, banco.cenario.parceiroAbacaxi, daUva.pedido],
        ),
      ),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_commission_closing_entries_closing')
  })

  it('o recebimento NÃO descarrega no depósito de outra empresa', async () => {
    // O cabeçalho da `0047` aponta para `stock_locations` com a chave composta.
    // Sem ela, a uva registraria a chegada da mercadoria dela num galpão que ela
    // não enxerga — e o lançamento que viesse depois escreveria saldo invisível,
    // que é pior do que saldo errado.
    const { uva, abacaxi, depositoAbacaxi, parceiroUva } = banco.cenario
    expect(depositoAbacaxi).not.toBe(banco.cenario.depositoUva)
    expect(abacaxi).not.toBe(uva)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO goods_receipts (tenant_id, supplier_id, location_id)
           VALUES ($1, $2, $3)`,
          [uva, parceiroUva, depositoAbacaxi],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_goods_receipts_location')
  })

  it('linha conferida NÃO pende do recebimento de outra empresa', async () => {
    // E a grade, no segundo degrau: a uva pendura a linha DELA na nota da
    // abacaxi. O RLS não pega isto — ele filtra LINHA e não valida REFERÊNCIA —,
    // e o efeito seria uma conferência que some da tela de quem a digitou.
    const { uva, abacaxi, varianteUva } = banco.cenario
    const daAbacaxi = await recebimentoDeTeste(abacaxi)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO goods_receipt_items
             (tenant_id, receipt_id, line_number, variant_id, description, quantity_received)
           VALUES ($1, $2, 1, $3, 'linha intrusa', 1)`,
          [uva, daAbacaxi, varianteUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_goods_receipt_items_receipt')
  })

  it('romaneio NÃO pende do pedido de outra empresa — a FK composta', async () => {
    // O RLS filtra LINHA e não valida REFERÊNCIA: sem `tenant_id` na chave, o
    // romaneio da Abacaxi poderia apontar para a venda da Uva, e a tela mostraria
    // "entrega do pedido 42" sobre um pedido que a empresa não tem.
    const { abacaxi, uva } = banco.cenario
    const daUva = await pedidoDeTeste(uva, 'Venda da Uva')

    const erro = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      return await capturar(() =>
        cliente.query('INSERT INTO deliveries (tenant_id, order_id) VALUES ($1, $2)', [
          abacaxi,
          daUva.pedido,
        ]),
      )
    })
    expect(erro.message.toLowerCase()).toContain('fk_deliveries_order')
  })

  it('fato físico NÃO pende do item de outra empresa — a FK de TRÊS colunas', async () => {
    // Três e não duas: o fato pende da LINHA daquele pedido. Sem `line_number` na
    // chave, o fato da linha 3 sobreviveria à renumeração da grade apontando para
    // a linha errada — e a peça separada mudaria de item sozinha.
    const { abacaxi, uva } = banco.cenario
    const daUva = await pedidoDeTeste(uva, 'Venda da Uva')

    const erro = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      return await capturar(() =>
        cliente.query(
          `INSERT INTO order_fulfillments (tenant_id, order_id, line_number, kind, quantity)
           VALUES ($1, $2, 1, 'release', 1)`,
          [abacaxi, daUva.pedido],
        ),
      )
    })
    expect(erro.message.toLowerCase()).toContain('fk_order_fulfillments_item')
  })

  it('INSERT de centro de custo para a OUTRA empresa é recusado', async () => {
    // `WITH CHECK` da política de INSERT. Sem ele a abacaxi criaria uma conta de
    // rateio dentro da uva, e a despesa da uva passaria a cair num centro que
    // ninguém lá cadastrou.
    const { abacaxi, uva } = banco.cenario
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(`INSERT INTO cost_centers (tenant_id, name) VALUES ($1, 'Intruso')`, [uva]),
      ),
    )
    expect(erro.code).toBe('42501')
  })

  it('o mesmo nome de centro de custo existe nas DUAS empresas', async () => {
    // O outro lado do índice único: ele leva `tenant_id` na frente, então
    // "Administrativo" é de cada uma. Único GLOBAL aqui recusaria à segunda o
    // nome que a primeira cadastrou — e a mensagem de erro contaria a ela que
    // existe dado alheio com aquele nome.
    const { abacaxi, uva } = banco.cenario
    const nome = `Rateio ${randomUUID().slice(0, 8)}`
    const naAbacaxi = await centroDeCustoDeTeste(abacaxi, nome)
    const naUva = await centroDeCustoDeTeste(uva, nome)
    expect(naAbacaxi).not.toBe(naUva)

    // E dentro da MESMA empresa o segundo é recusado pelo banco, não pelo
    // handler: duas telas gravando ao mesmo tempo passam as duas pelo SELECT.
    const erro = await capturar(() => centroDeCustoDeTeste(abacaxi, nome))
    expect(erro.code).toBe('23505')
  })
})

// --- 3b. a tesouraria (0065) ---------------------------------------------------

describe('3b. o dinheiro de uma empresa não aparece nem se classifica na outra', () => {
  it('o extrato só mostra os movimentos da empresa declarada', async () => {
    const { abacaxi, uva } = banco.cenario
    const contaDaUva = await contaDeTeste(uva)
    const daUva = await movimentoDeTeste(uva, contaDaUva, 'Entrada só da uva')

    const vistosPelaUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cash_movements')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaUva).toContain(daUva)

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cash_movements')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaAbacaxi).not.toContain(daUva)
  })

  it('o movimento NÃO se classifica no centro de custo da outra empresa', async () => {
    // **O caso que a conferência contra a `main` acrescentou.** A PR #126 apontava
    // `catalog_lookups` (kind `CENTRO_CUSTO`) com FK SIMPLES, e ali este INSERT
    // passaria: o lookup é da organização, então o id "existe" para todo mundo. O
    // rateio da abacaxi cairia num centro de custo da uva, e o relatório de
    // despesa por centro somaria dinheiro alheio sem erro em lugar nenhum.
    //
    // Com a FK COMPOSTA para `cost_centers` o banco recusa — e repare que quem
    // recusa NÃO é o RLS: ele filtra LINHA, não valida REFERÊNCIA. É a chave de
    // duas colunas que faz a fronteira valer aqui.
    const { abacaxi, uva } = banco.cenario
    const contaDaAbacaxi = await contaDeTeste(abacaxi)
    const centroDaUva = await centroDeCustoDeTeste(uva, `Alheio ${randomUUID().slice(0, 8)}`)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              cost_center_id, description)
           VALUES ($1, $2, 'out', 1000, CURRENT_DATE, $3, 'Rateio no centro alheio')`,
          [abacaxi, contaDaAbacaxi, centroDaUva],
        ),
      ),
    )
    expect(erro.message.toLowerCase()).toContain('fk_cash_movements_centro_custo')
  })

  it('o movimento NÃO se pendura na transferência da outra empresa', async () => {
    // Mesma razão, outro alvo: sem `tenant_id` na FK, o lançamento da abacaxi
    // completaria o par da uva — e a conferência adiada da uva passaria a ver
    // três movimentos, ou dois que ela não gravou.
    const { abacaxi, uva } = banco.cenario
    const contaDaAbacaxi = await contaDeTeste(abacaxi)
    // A transferência da uva nasce COMPLETA, com as duas pernas. Não é capricho
    // de setup: a conferência adiada de `cash_transfers` derruba o COMMIT de um
    // cabeçalho sem pernas, então um setup preguiçoso aqui falharia por uma razão
    // que nada tem a ver com o que este caso mede — e apontaria o inocente.
    const contaDaUva = await contaDeTeste(uva)
    const transferenciaDaUva = await comEmpresa(banco.dono, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cash_transfers (tenant_id, occurred_on, amount_cents, description)
         VALUES ($1, CURRENT_DATE, 5000, 'Só da uva') RETURNING id`,
        [uva],
      )
      const id = rows[0]?.id as string
      for (const sentido of ['out', 'in'] as const) {
        await cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, transfer_id, description)
           VALUES ($1, $2, $3, 5000, CURRENT_DATE, 'transfer', $4, 'Perna da uva')`,
          [uva, contaDaUva, sentido, id],
        )
      }
      return id
    })

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO cash_movements
             (tenant_id, bank_account_id, direction, amount_cents, occurred_on,
              source_type, transfer_id, description)
           VALUES ($1, $2, 'in', 5000, CURRENT_DATE, 'transfer', $3, 'Metade alheia')`,
          [abacaxi, contaDaAbacaxi, transferenciaDaUva],
        ),
      ),
    )
    expect(erro.message.toLowerCase()).toContain('fk_cash_movements_transferencia')
  })

  it('INSERT de conta bancária para a OUTRA empresa é recusado', async () => {
    // `WITH CHECK` da política de INSERT. Sem ele a abacaxi cadastraria uma conta
    // dentro da uva — e toda entrada lançada nela sairia do extrato de quem não
    // tem o dinheiro.
    const { abacaxi, uva } = banco.cenario
    const agencia = await agenciaDeTeste()
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO bank_accounts (tenant_id, branch_id, number, name)
           VALUES ($1, $2, '99999', 'Intrusa')`,
          [uva, agencia],
        ),
      ),
    )
    expect(erro.code).toBe('42501')
  })

  it('o UPDATE da conciliação não alcança o movimento da outra empresa', async () => {
    // `USING` da política de UPDATE. Conciliar o movimento alheio marcaria como
    // conferido dinheiro que quem confere nunca viu — e a tela de conciliação da
    // uva mostraria uma linha a menos sem que ninguém de lá a tivesse fechado.
    const { abacaxi, uva } = banco.cenario
    const contaDaUva = await contaDeTeste(uva)
    const daUva = await movimentoDeTeste(uva, contaDaUva, 'A conciliar')

    const alcancados = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query(
        `UPDATE cash_movements SET reconciled_at = now(), reconciled_by = NULL WHERE id = $1`,
        [daUva],
      )
      return r.rowCount
    })
    expect(alcancados).toBe(0)

    const aindaAberto = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ reconciled_at: string | null }>(
        'SELECT reconciled_at FROM cash_movements WHERE id = $1',
        [daUva],
      )
      return rows[0]?.reconciled_at
    })
    expect(aindaAberto).toBeNull()
  })
})

// --- 3c. a MARGEM de uma empresa não se lê nem se edita na outra ---------------

describe('3c. o perfil de custo é da empresa, nos quatro eixos', () => {
  // `cost_profiles` (`0090`, trilho G9) é a tabela que guarda a NEGOCIAÇÃO com o
  // fornecedor — a cascata de descontos de onde sai a margem. É por isso que ela
  // ganha caso próprio em vez de confiar na varredura do bloco 5: a varredura
  // confere que a política EXISTE; só o caso confere que ela RECORTA. Tabela sem
  // caso próprio já atravessou nove migrações com as duas guardas verdes.
  //
  // TRÊS eixos de política, um por porta que o `GRANT` abre: leitura (`USING` do
  // SELECT) · gravar em nome da outra (`WITH CHECK` do INSERT) · editar o
  // desconto alheio (`USING` do UPDATE). O quarto caso mede o `GRANT` e não a
  // política — `DELETE` não é concedido, porque perfil se DESATIVA e o contrato
  // não publica `DELETE` em caminho nenhum (§9, padrão 8).

  let daAbacaxi = ''
  let daUva = ''

  beforeAll(async () => {
    // Semeados AQUI e não no cenário base: quem semeia no cenário quebra quem
    // conta linhas nos outros arquivos.
    daAbacaxi = await semearPerfil(banco.cenario.abacaxi, banco.cenario.parceiroAbacaxi, 200000)
    daUva = await semearPerfil(banco.cenario.uva, banco.cenario.parceiroUva, 300000)
  })

  it('SELECT: cada empresa lê só o seu, e o id da vizinha não vira detalhe', async () => {
    const vistos = async (empresa: string) =>
      comEmpresa(banco.runtime, empresa, async (cliente) => {
        // Sem `WHERE tenant_id`: é a política que recorta, e é isso que o caso mede.
        const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cost_profiles')
        return rows.map((r) => r.id)
      })

    expect(await vistos(banco.cenario.abacaxi)).toEqual([daAbacaxi])
    expect(await vistos(banco.cenario.uva)).toEqual([daUva])

    const espiado = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rowCount } = await cliente.query('SELECT 1 FROM cost_profiles WHERE id = $1', [daUva])
      return rowCount
    })
    expect(espiado).toBe(0)
  })

  it('INSERT: a abacaxi não cadastra condição de custo em nome da uva', async () => {
    const erro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      return await cliente
        .query(
          `INSERT INTO cost_profiles (tenant_id, supplier_id, name, discount1_percent)
           VALUES ($1, $2, 'INVASÃO', 900000)`,
          [banco.cenario.uva, banco.cenario.parceiroUva],
        )
        .then(() => null)
        .catch((e: Error) => e)
    })
    // `WITH CHECK` recusa em voz alta — não é linha gravada e escondida.
    expect(erro?.message.toLowerCase()).toContain('row-level security')
  })

  it('UPDATE: a abacaxi não refaz a cascata de desconto da uva', async () => {
    const alcancadas = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const r = await cliente.query(
        'UPDATE cost_profiles SET discount1_percent = 0 WHERE id = $1',
        [daUva],
      )
      return r.rowCount
    })
    expect(alcancadas).toBe(0)

    const aindaVale = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      const { rows } = await cliente.query<{ discount1_percent: number }>(
        'SELECT discount1_percent FROM cost_profiles WHERE id = $1',
        [daUva],
      )
      return rows[0]?.discount1_percent
    })
    // Zerar o desconto da vizinha não some da tela: some da MARGEM dela, no fim
    // do mês. É o defeito silencioso que esta política existe para impedir.
    expect(Number(aindaVale)).toBe(300000)
  })

  it('DELETE: o GRANT não concede, nem para a PRÓPRIA empresa', async () => {
    // Este caso não mede política, mede `GRANT` — e por isso ele NÃO sobe o piso
    // da prova negativa: sabotar o RLS não devolve um privilégio que nunca foi
    // concedido. Ele existe porque a alternativa é não medir nada: perfil se
    // desativa (`active`), o contrato não publica `DELETE` em lugar nenhum, e o
    // dia em que alguém acrescentar `DELETE` ao GRANT "só para o handler novo"
    // é o dia em que a decisão do §9 vira dívida silenciosa.
    const erro = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      return await cliente
        .query('DELETE FROM cost_profiles WHERE id = $1', [daAbacaxi])
        .then(() => null)
        .catch((e: Error) => e)
    })
    expect(erro?.message.toLowerCase()).toContain('permission denied')

    const continua = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rowCount } = await cliente.query('SELECT 1 FROM cost_profiles WHERE id = $1', [
        daAbacaxi,
      ])
      return rowCount
    })
    expect(continua).toBe(1)
  })

  async function semearPerfil(
    empresa: string,
    fornecedor: string,
    desconto: number,
  ): Promise<string> {
    return await comEmpresa(banco.runtime, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cost_profiles (tenant_id, supplier_id, name, discount1_percent)
         VALUES ($1, $2, 'CONDIÇÃO', $3) RETURNING id`,
        [empresa, fornecedor, desconto],
      )
      return rows[0]?.id as string
    })
  }
})

// --- 4. a aplicação não desliga nem burla a política --------------------------

describe('3c. o que sai IMPRESSO de uma empresa não sai na folha da outra', () => {
  // Estas três tabelas são diferentes do resto em UMA coisa: o conteúdo delas
  // não fica na tela, sai em papel que atravessa a porta e vai para a mão de um
  // cliente. Cláusula comercial vazada não é linha a mais numa grade — é a
  // condição de garantia de uma empresa impressa no orçamento que a outra
  // manda assinar.
  //
  // A varredura do bloco 5 já cobra RLS, força e as quatro políticas nas três.
  // Ela não cobra RECORTE: uma tabela pode ter o pacote inteiro e mesmo assim
  // nunca ter sido lida sob dois tenants no mesmo teste. É o que estes casos
  // fazem.

  it('o TÍTULO do impresso é singleton por empresa e não atravessa', async () => {
    const { abacaxi, uva } = banco.cenario
    for (const [empresa, titulo] of [
      [abacaxi, 'PROPOSTA DA ABACAXI Nº'],
      [uva, 'ORÇAMENTO DA UVA Nº'],
    ] as const) {
      await comEmpresa(banco.dono, empresa, (cliente) =>
        cliente.query(
          `INSERT INTO print_settings (tenant_id, quote_title) VALUES ($1, $2)
           ON CONFLICT (tenant_id) DO UPDATE SET quote_title = EXCLUDED.quote_title`,
          [empresa, titulo],
        ),
      )
    }

    for (const [empresa, esperado] of [
      [abacaxi, 'PROPOSTA DA ABACAXI Nº'],
      [uva, 'ORÇAMENTO DA UVA Nº'],
    ] as const) {
      const linhas = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ quote_title: string }>(
          'SELECT quote_title FROM print_settings',
        )
        return rows
      })
      expect(linhas).toHaveLength(1)
      expect(linhas[0]?.quote_title).toBe(esperado)
    }
  })

  it('as CLÁUSULAS da outra empresa não entram no documento — nem para leitura', async () => {
    const { abacaxi, uva } = banco.cenario
    await comEmpresa(banco.dono, uva, (cliente) =>
      cliente.query(
        `INSERT INTO print_clauses (tenant_id, document, line_number, text)
         VALUES ($1, 'QUOTE', 1, 'Garantia de 60 meses concedida pela Uva.')`,
        [uva],
      ),
    )

    const vistas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ text: string }>('SELECT text FROM print_clauses')
      return rows
    })
    // A abacaxi não tem cláusula nenhuma, e a da uva não conta como uma.
    expect(vistas).toHaveLength(0)
  })

  it('a MESMA posição de cláusula existe nas duas empresas, com textos diferentes', async () => {
    // A única é `(tenant_id, document, line_number)`. Se ela tivesse ficado sem
    // o tenant na frente, a segunda empresa não conseguiria ter a cláusula 1 —
    // e o sintoma seria a empresa nova não conseguir configurar o impresso.
    const { abacaxi, uva } = banco.cenario
    for (const [empresa, texto] of [
      [abacaxi, 'Prazo de troca: 10 dias.'],
      [uva, 'Prazo de troca: 30 dias.'],
    ] as const) {
      await comEmpresa(banco.dono, empresa, (cliente) =>
        cliente.query(
          `INSERT INTO print_clauses (tenant_id, document, line_number, text)
           VALUES ($1, 'QUOTE', 7, $2)`,
          [empresa, texto],
        ),
      )
    }

    for (const [empresa, esperado] of [
      [abacaxi, 'Prazo de troca: 10 dias.'],
      [uva, 'Prazo de troca: 30 dias.'],
    ] as const) {
      const linhas = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ text: string }>(
          "SELECT text FROM print_clauses WHERE document = 'QUOTE' AND line_number = 7",
        )
        return rows
      })
      expect(linhas).toHaveLength(1)
      expect(linhas[0]?.text).toBe(esperado)
    }
  })

  it('INSERT de layout de etiqueta para a OUTRA empresa é recusado', async () => {
    // O `WITH CHECK` da política de INSERT. Sem ele, o handler poderia gravar
    // com o `tenant_id` do corpo e a linha nasceria na empresa errada — o RLS
    // filtra leitura, e escrita mal recortada entra e some.
    const { abacaxi, uva } = banco.cenario
    await expect(
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO label_layouts (tenant_id, name) VALUES ($1, 'Etiqueta plantada')`,
          [uva],
        ),
      ),
    ).rejects.toThrow()
  })

  it('o LAYOUT da outra empresa não aparece na listagem', async () => {
    const { abacaxi, uva } = banco.cenario
    await comEmpresa(banco.dono, uva, (cliente) =>
      cliente.query(`INSERT INTO label_layouts (tenant_id, name) VALUES ($1, 'Rolo 4 colunas')`, [
        uva,
      ]),
    )

    const vistos = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ name: string }>('SELECT name FROM label_layouts')
      return rows
    })
    expect(vistos.map((l) => l.name)).not.toContain('Rolo 4 colunas')
  })
})

describe('4. o papel de runtime não afrouxa a própria trava', () => {
  it('não é superusuário e não tem BYPASSRLS', async () => {
    // Pré-condição de tudo o mais. Se falhar aqui, os outros três grupos não
    // provam nada: superusuário ignora RLS sempre.
    const { rows } = await banco.runtime.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    )
    expect(rows[0]?.rolsuper).toBe(false)
    expect(rows[0]?.rolbypassrls).toBe(false)
  })

  it('não é dono de nenhuma tabela do schema', async () => {
    // A outra metade da armadilha nº1: o dono ignora a política por padrão, e
    // `FORCE` é o que corrige isso. Não ser dono é o cinto; `FORCE`, o suspensório.
    const { rows } = await banco.runtime.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
    )
    expect(rows[0]?.n).toBe(0)
  })

  it.each([
    'ALTER TABLE product_tenant DISABLE ROW LEVEL SECURITY',
    'ALTER TABLE product_tenant NO FORCE ROW LEVEL SECURITY',
    'DROP POLICY product_tenant_sel ON product_tenant',
    'CREATE POLICY tudo_liberado ON product_tenant FOR SELECT USING (true)',
  ])('não consegue executar: %s', async (comando) => {
    const cliente = await banco.runtime.connect()
    try {
      await cliente.query('BEGIN')
      const erro = await capturar(() => cliente.query(comando))
      expect(erro.message.toLowerCase()).toMatch(/must be owner|permission denied|denied/)
    } finally {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
    }
  })

  it.each([
    "UPDATE audit_log SET action = 'x'",
    'DELETE FROM audit_log',
    "UPDATE stock_movements SET reason = 'x'",
    'DELETE FROM stock_movements',
    // A coluna que a `0035` acrescentou entra na lista porque a pergunta que ela
    // responde é justamente a que dá vontade de "corrigir depois": reclassificar
    // a origem de um movimento já gravado. Privilégio de tabela não se estende
    // por coluna nova — mas isso é fato do Postgres que ninguém confere sozinho,
    // e a alternativa que se vê por aí (trigger ou política de UPDATE guardando
    // o histórico) é contornável por quem tem a credencial que a executa.
    // Privilégio ausente não se contorna, e é isto que a asserção mede.
    "UPDATE stock_movements SET source_type = 'sale'",
    // A `0062` traz a terceira tabela append-only, e pela mesma razão das duas de
    // cima: `order_fulfillments` é o que responde "quem separou as 6 peças que
    // faltam", e ele só responde se ninguém puder reescrevê-lo. Corrigir fato
    // errado é lançar o estorno, não editar o passado.
    //
    // As duas linhas medem coisas diferentes: `UPDATE` é a tentação de "ajustar
    // a quantidade que digitei errado", e `DELETE` é a de "apagar a separação que
    // não devia ter acontecido" — a segunda deixaria o cache de `order_items`
    // apontando para um log que não a explica mais.
    'UPDATE order_fulfillments SET quantity = 1',
    'DELETE FROM order_fulfillments',
    // A transferência da `0042` nasce completa — o par sai/entra é atômico —,
    // então não há segundo momento legítimo em que ela mudaria. "Corrigir
    // transferência depois" é o que se quer impossível: o efeito físico já foi
    // para o kardex, que também não se edita, e uma correção que mexesse só no
    // documento faria os dois contarem histórias diferentes. Corrigir se faz com
    // transferência NOVA no sentido contrário.
    //
    // `inventory_counts` NÃO entra nesta lista, e a ausência é decisão: a
    // contagem PRECISA de UPDATE (a máquina de estados anda, `counted_qty` é
    // preenchido durante a contagem). O que a protege é não ter DELETE e as
    // linhas só nascerem no congelamento — desenho, não privilégio, e por isso
    // é proteção mais fraca. Está escrito para não passar por esquecimento.
    "UPDATE stock_transfers SET reason = 'x'",
    'DELETE FROM stock_transfers',
    'UPDATE stock_transfer_items SET quantity = 99',
    'DELETE FROM stock_transfer_items',
    'DELETE FROM inventory_counts',
    'DELETE FROM inventory_count_items',
    // Os quatro da `0069` são append-only pela mesma razão da transferência:
    // nascem completos, com o efeito físico já no kardex, e não têm etapa
    // nenhuma entre nascer e produzir efeito. Corrigir é lançar documento novo
    // em sentido contrário — editar o antigo faria documento e kardex contarem
    // histórias diferentes sobre a mesma peça.
    "UPDATE stock_adjustments SET reason = 'x'",
    'DELETE FROM stock_adjustments',
    'UPDATE stock_adjustment_items SET delta = 1',
    'DELETE FROM stock_adjustment_items',
    "UPDATE stock_requisitions SET purpose = 'x'",
    'DELETE FROM stock_requisitions',
    'UPDATE stock_requisition_items SET quantity = 1',
    'DELETE FROM stock_requisition_items',
  ])('append-only por GRANT: %s', async (comando) => {
    // Não é promessa do código: é o `GRANT SELECT, INSERT` da migração. Nem um
    // bug de serviço, nem uma credencial de runtime vazada apaga o rastro.
    const cliente = await banco.runtime.connect()
    try {
      await cliente.query('BEGIN')
      const erro = await capturar(() => cliente.query(comando))
      expect(erro.message.toLowerCase()).toContain('permission denied')
    } finally {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
    }
  })
})

describe('3c. o preço de uma empresa não vaza nem se sobrescreve pela outra', () => {
  // O par (índice, tabela) é o que a `0082` trouxe, e ele é POR EMPRESA sobre
  // cadastro da ORGANIZAÇÃO: a variante e o fornecedor são os MESMOS para as
  // duas, e só o preço difere. É exatamente a forma em que a varredura do
  // catálogo (grupo 5) não diz nada — ela confere que a política EXISTE, não que
  // ela RECORTA o que este trilho precisa que ela recorte.

  /** O índice daquela empresa para aquele fornecedor. */
  async function indiceDeTeste(
    empresa: string,
    fornecedor: string,
    valor: number,
  ): Promise<string> {
    return comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO price_indexes (tenant_id, supplier_id, index_value)
         VALUES ($1,$2,$3) RETURNING id`,
        [empresa, fornecedor, valor],
      )
      return rows[0]?.id as string
    })
  }

  /** Um perfil de custo daquela empresa, para aquele fornecedor. */
  async function perfilDeTeste(empresa: string, fornecedor: string, nome: string): Promise<string> {
    return comEmpresa(banco.dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO cost_profiles (tenant_id, supplier_id, name)
         VALUES ($1,$2,$3) RETURNING id`,
        [empresa, fornecedor, nome],
      )
      return rows[0]?.id as string
    })
  }

  it('o perfil de custo de uma empresa não aparece na outra', async () => {
    const { abacaxi, uva, parceiroUva } = banco.cenario
    const daUva = await perfilDeTeste(uva, parceiroUva, `Só da uva ${randomUUID().slice(0, 8)}`)

    const vistosPelaUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cost_profiles')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaUva).toContain(daUva)

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM cost_profiles')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaAbacaxi).not.toContain(daUva)
  })

  it('o índice NÃO se pendura no perfil de custo da outra empresa', async () => {
    // **O caso da FK COMPOSTA, e ele mede o que o RLS NÃO faz.** A política filtra
    // LINHA; ela não valida REFERÊNCIA. Sem `tenant_id` nas duas pontas de
    // `fk_price_indexes_cost_profile`, o índice da abacaxi apontaria para o perfil
    // da uva — e a peça sairia precificada com a cascata que a vizinha negociou,
    // sem erro em lugar nenhum. Repare que a abacaxi nem CONSEGUE ver esse perfil
    // no `SELECT`: é justamente por isso que só a chave estrangeira pega.
    const { abacaxi, uva, parceiroUva, parceiroAbacaxi } = banco.cenario
    const perfilDaUva = await perfilDeTeste(uva, parceiroUva, `Alheio ${randomUUID().slice(0, 8)}`)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, (cliente) =>
        cliente.query(
          `INSERT INTO price_indexes (tenant_id, supplier_id, cost_profile_id, index_value)
           VALUES ($1, $2, $3, 25600)`,
          [abacaxi, parceiroAbacaxi, perfilDaUva],
        ),
      ),
    )
    expect(erro.message.toLowerCase()).toContain('fk_price_indexes_cost_profile')
  })

  it('o índice de uma empresa não aparece na outra', async () => {
    const { abacaxi, uva, parceiroUva } = banco.cenario
    const daUva = await indiceDeTeste(uva, parceiroUva, 25600)

    const vistosPelaUva = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM price_indexes')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaUva).toContain(daUva)

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM price_indexes')
      return rows.map((r) => r.id)
    })
    expect(vistosPelaAbacaxi).not.toContain(daUva)
  })

  it('INSERT de índice com tenant_id alheio é recusado pelo WITH CHECK', async () => {
    const { abacaxi, uva, parceiroAbacaxi } = banco.cenario

    // Positivo primeiro: o mesmo INSERT, na própria empresa, funciona. Sem ele o
    // caso passaria por qualquer erro — inclusive por um CHECK de `index_value`.
    await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      await cliente.query(
        'INSERT INTO price_indexes (tenant_id, supplier_id, index_value) VALUES ($1,$2,20000)',
        [abacaxi, parceiroAbacaxi],
      )
    })

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'INSERT INTO price_indexes (tenant_id, supplier_id, index_value) VALUES ($1,$2,20000)',
          [uva, parceiroAbacaxi],
        )
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('UPDATE não consegue MOVER o índice para a outra empresa', async () => {
    const { abacaxi, uva, parceiroUva } = banco.cenario
    const indice = await indiceDeTeste(abacaxi, parceiroUva, 30000)

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE price_indexes SET tenant_id = $1 WHERE id = $2', [uva, indice])
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('a MESMA variante do MESMO fornecedor tem preço próprio em cada empresa', async () => {
    // **O caso que a varredura do catálogo não cobre, e o que ele mede.** A PK de
    // `variant_table_prices` é `(tenant_id, variant_id, supplier_id)`: sem o
    // tenant na chave, a segunda empresa a cadastrar o preço da mesma peça
    // receberia violação de única — e a resposta seria "esse preço já existe",
    // sobre uma linha que ela não pode ver. Com ele, as duas convivem e nenhuma
    // enxerga a da outra.
    //
    // A variante é a da abacaxi para as DUAS de propósito: `product_variants` é
    // cadastro da organização, então o par que colidiria é real, não construído.
    const { abacaxi, uva, varianteAbacaxi, parceiroAbacaxi } = banco.cenario

    for (const [empresa, preco] of [
      [abacaxi, 10_000],
      [uva, 25_000],
    ] as ReadonlyArray<readonly [string, number]>) {
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        await cliente.query(
          `INSERT INTO variant_table_prices (tenant_id, variant_id, supplier_id, table_price_cents)
           VALUES ($1,$2,$3,$4)`,
          [empresa, varianteAbacaxi, parceiroAbacaxi, preco],
        )
      })
    }

    for (const [empresa, esperado] of [
      [abacaxi, 10_000],
      [uva, 25_000],
    ] as ReadonlyArray<readonly [string, number]>) {
      const vistos = await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ table_price_cents: string }>(
          'SELECT table_price_cents FROM variant_table_prices WHERE variant_id = $1',
          [varianteAbacaxi],
        )
        return rows.map((r) => Number(r.table_price_cents))
      })
      // UMA linha, e é a sua: a da outra empresa não entra na contagem.
      expect(vistos).toEqual([esperado])
    }
  })

  it('DELETE não alcança a tabela de preço da outra empresa', async () => {
    // `variant_table_prices` é a única das duas com `DELETE` no GRANT — o `PUT`
    // substitui a lista inteira e precisa apagar o que não veio. Justamente por
    // isso ela é a que precisa provar que o apagar PARA na fronteira: sem o
    // `USING` da política de DELETE, um `PUT` na abacaxi levaria junto a tabela
    // da uva, e o sintoma seria preço sumindo de uma empresa quando outra grava.
    const { abacaxi, uva, varianteUva, parceiroUva } = banco.cenario

    await comEmpresa(banco.runtime, uva, async (cliente) => {
      await cliente.query(
        `INSERT INTO variant_table_prices (tenant_id, variant_id, supplier_id, table_price_cents)
         VALUES ($1,$2,$3,7777)`,
        [uva, varianteUva, parceiroUva],
      )
    })

    // A abacaxi tenta apagar TUDO daquela variante, sem cláusula de empresa.
    const apagadas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('DELETE FROM variant_table_prices WHERE variant_id = $1', [
        varianteUva,
      ])
      return r.rowCount
    })
    // Zero, e em SILÊNCIO — é assim que o RLS recusa DELETE. É por isso que este
    // caso confere a linha DEPOIS: um `expect` só no `rowCount` passaria mesmo se
    // a linha nunca tivesse sido gravada.
    expect(apagadas).toBe(0)

    const sobrou = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query(
        'SELECT table_price_cents FROM variant_table_prices WHERE variant_id = $1',
        [varianteUva],
      )
      return rows.map((r) => Number(r.table_price_cents))
    })
    expect(sobrou).toEqual([7777])
  })
})

// --- 5. o catálogo, não o comportamento ---------------------------------------

describe('5. cobertura conferida no catálogo do Postgres', () => {
  it('toda tabela com tenant_id tem RLS habilitado, forçado e 4 políticas', async () => {
    // Confere no catálogo e DESCOBRE a lista em vez de repeti-la: um teste de
    // comportamento em `product_tenant` não diz nada sobre `employee_company`, e
    // uma lista escrita à mão aqui protegeria só as tabelas de que alguém
    // lembrou. É o que pega a tabela nova que nasce por empresa e sai sem RLS.
    const comTenant = await banco.runtime.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenant_id'`,
    )
    const descobertas = new Set(comTenant.rows.map((r) => r.table_name))

    expect([...descobertas].sort()).toEqual([...TABELAS_POR_EMPRESA].sort())

    const estado = await banco.runtime.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      politicas: number
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              count(p.polname)::int AS politicas
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_policy p ON p.polrelid = c.oid
        WHERE n.nspname = 'public' AND c.relname = ANY($1)
        GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity`,
      [[...descobertas]],
    )

    expect(new Set(estado.rows.map((r) => r.relname))).toEqual(descobertas)
    for (const linha of estado.rows) {
      expect(linha.relrowsecurity, `${linha.relname}: RLS não habilitado`).toBe(true)
      expect(linha.relforcerowsecurity, `${linha.relname}: falta FORCE`).toBe(true)
      expect(linha.politicas, `${linha.relname}: esperadas 4 políticas`).toBe(4)
    }
  })

  it('toda tabela por empresa tem tenant_id na PRIMEIRA coluna da chave', async () => {
    // Índice com tenant na frente é parte do pacote obrigatório. Nestas tabelas
    // quem entrega isso é a própria PK composta.
    const { rows } = await banco.runtime.query<{ tabela: string; primeira: string }>(
      `SELECT c.relname AS tabela, a.attname AS primeira
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
        WHERE i.indisprimary AND n.nspname = 'public' AND c.relname = ANY($1)`,
      [[...TABELAS_POR_EMPRESA]],
    )

    expect(rows).toHaveLength(TABELAS_POR_EMPRESA.length)
    for (const linha of rows) {
      expect(linha.primeira, `${linha.tabela}: PK não começa por tenant_id`).toBe('tenant_id')
    }
  })

  it('nenhuma tabela por empresa aponta para OUTRA sem levar o tenant junto', async () => {
    // Hoje isto passa por vacuidade — as quatro apontam só para cadastro global.
    // O teste existe para o dia em que deixar de ser: FK entre tabelas por
    // empresa sem `tenant_id` nas duas pontas é exatamente o que deixa a variante
    // de uma empresa pender do produto de outra, e o RLS não pega isso.
    const { rows } = await banco.runtime.query<{ origem: string; destino: string; cols: string[] }>(
      `SELECT c.conrelid::regclass::text AS origem,
              c.confrelid::regclass::text AS destino,
              array_agg(a.attname ORDER BY a.attname) AS cols
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f'
          AND c.conrelid::regclass::text = ANY($1)
          AND c.confrelid::regclass::text = ANY($1)
        GROUP BY c.oid, c.conrelid, c.confrelid`,
      [[...TABELAS_POR_EMPRESA]],
    )
    const frouxas = rows.filter((r) => !r.cols.includes('tenant_id'))
    expect(frouxas).toEqual([])
  })
})

// --- apoio ---------------------------------------------------------------------

async function precos(empresa: string): Promise<Array<{ variante: string; preco: string }>> {
  return comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ variant_id: string; price_cents: string }>(
      'SELECT variant_id, price_cents FROM product_tenant',
    )
    return rows.map((r) => ({ variante: r.variant_id, preco: r.price_cents }))
  })
}

/** Variante nova no catálogo da ORG — sem empresa, porque ela não tem uma. */
async function varianteNova(produto: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO product_variants (product_id, finish, size)
     VALUES ($1, 'Branco', $2) RETURNING id`,
    [produto, Math.random().toString(36).slice(2, 8)],
  )
  return rows[0]?.id as string
}

/**
 * Um orçamento completo — cabeçalho, um ambiente e um item — semeado pelo DONO e
 * ainda assim dentro de `comEmpresa`: com `FORCE` valendo, nem o dono escapa da
 * política, e o próprio seed é a primeira prova de que o `WITH CHECK` está no
 * lugar. Devolve o id do documento.
 *
 * O cliente sai de `partners`, que é cadastro do GRUPO — a FK aponta para lá e
 * não para nada recortado, então serve às duas empresas.
 */
/**
 * Um centro de custo da empresa, semeado pelo DONO — o único caminho que
 * atravessa a política de propósito, para que o caso negativo tenha o que não
 * enxergar.
 */
async function centroDeCustoDeTeste(empresa: string, nome: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cost_centers (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [empresa, nome],
    )
    return rows[0]?.id as string
  })
}

/**
 * Uma agência, semeada pelo DONO. Banco e agência são da ORGANIZAÇÃO — não têm
 * `tenant_id`, e por isso não passam por `comEmpresa`.
 */
async function agenciaDeTeste(): Promise<string> {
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

/** Uma conta bancária DA empresa, semeada pelo DONO. */
async function contaDeTeste(empresa: string): Promise<string> {
  const agencia = await agenciaDeTeste()
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO bank_accounts (tenant_id, branch_id, number, name)
       VALUES ($1, $2, $3, 'Conta de teste') RETURNING id`,
      [empresa, agencia, randomUUID().slice(0, 8)],
    )
    return rows[0]?.id as string
  })
}

/** Um lançamento de caixa DA empresa, semeado pelo DONO. */
async function movimentoDeTeste(
  empresa: string,
  conta: string,
  descricao: string,
): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO cash_movements
         (tenant_id, bank_account_id, direction, amount_cents, occurred_on, description)
       VALUES ($1, $2, 'in', 12345, CURRENT_DATE, $3) RETURNING id`,
      [empresa, conta, descricao],
    )
    return rows[0]?.id as string
  })
}

/** Uma condição de pagamento com uma parcela, semeada pelo DONO. */
async function condicaoDeTeste(empresa: string, nome: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO payment_terms (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [empresa, nome],
    )
    const id = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO payment_term_installments
         (tenant_id, payment_term_id, number, days_after_issue, percent)
       VALUES ($1, $2, 1, 30, 1000000)`,
      [empresa, id],
    )
    return id
  })
}

/**
 * Um grupo de produto em `catalog_lookups`, que é GLOBAL — sem `tenant_id` e sem
 * RLS.
 *
 * Criado DENTRO do caso e não no cenário base de propósito: semear no cenário faz
 * quem conta linhas de apoio (`lookups.test.ts` espera um número exato) reprovar
 * sem nada de errado com ele. O `code` leva o nome inteiro porque
 * `uq_catalog_lookups_kind_code` é global — dois casos com o mesmo rótulo
 * colidiriam entre si, e o segundo falharia por `23505` num teste que nada tem a
 * ver com unicidade.
 */
async function grupoDeProdutoDeTeste(nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO catalog_lookups (kind, code, name) VALUES ('GRUPO_PRODUTO', $1, $2)
     ON CONFLICT (kind, code) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    [nome, nome],
  )
  return rows[0]?.id as string
}

/** Um ajuste por grupo NAQUELA empresa, pela URL do DONO (o cenário, não a regra). */
async function ajusteDeTeste(
  empresa: string,
  condicao: string,
  grupo: string,
  desconto: number,
): Promise<void> {
  await comEmpresa(banco.dono, empresa, (cliente) =>
    cliente.query(
      `INSERT INTO payment_term_group_adjustments
         (tenant_id, payment_term_id, product_group_id, discount_percent)
       VALUES ($1, $2, $3, $4)`,
      [empresa, condicao, grupo, desconto],
    ),
  )
}

/**
 * O serviço DAQUELA empresa. Desde a `0075` o cadastro é por empresa, então
 * semear a linha do documento com o id do vizinho não seria "um dado qualquer" —
 * seria a FK composta recusando, e o helper falharia por um motivo que nada tem a
 * ver com o caso que o chamou.
 */
function servicoDa(empresa: string): string {
  return empresa === banco.cenario.abacaxi ? banco.cenario.servicoAbacaxi : banco.cenario.servicoUva
}

async function orcamentoDeTeste(empresa: string, obra: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO quotes (tenant_id, customer_id, customer_name, project_name, total_cents)
       VALUES ($1, $2, 'Cliente de Teste', $3, 10000) RETURNING id`,
      [empresa, banco.cenario.parceiroAbacaxi, obra],
    )
    const id = rows[0]?.id as string
    const ambiente = '11111111-1111-4111-8111-111111111111'
    await cliente.query(
      `INSERT INTO quote_environments (tenant_id, quote_id, code, name, sort_order)
       VALUES ($1, $2, $3, 'Sala', 1)`,
      [empresa, id, ambiente],
    )
    await cliente.query(
      `INSERT INTO quote_items (tenant_id, quote_id, line_number, environment_code,
                                description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Pendente de teste', 2, 5000, 10000)`,
      [empresa, id, ambiente],
    )
    // O PLANO DE PAGAMENTO (`0048`). Semeado no mesmo helper e pelo mesmo motivo
    // da linha de serviço: um recorte que valesse para o documento e falhasse na
    // parcela seria uma QUINTA porta para o mesmo documento — uma consulta que
    // nem cita `quotes` lê quanto e quando o vizinho vai receber.
    await cliente.query(
      `INSERT INTO quote_installments (tenant_id, quote_id, number, due_date, amount_cents)
       VALUES ($1, $2, 1, DATE '2026-09-21', 10000)`,
      [empresa, id],
    )
    // A linha de SERVIÇO (`0034`), com numeração própria: são duas abas no
    // documento, e a `1` da grade de produto não é a `1` da grade de serviço.
    // Semear aqui, e não num helper à parte, é o que faz todo documento de teste
    // carregar as duas metades — um recorte que valesse só para produto
    // apareceria como serviço vazando de um documento que o caso já monta.
    await cliente.query(
      `INSERT INTO quote_service_items (tenant_id, quote_id, line_number, service_id,
                                        description, quantity, unit, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Instalação de teste', 3, 'HORA', 30000, 90000)`,
      [empresa, id, servicoDa(empresa)],
    )
    // O DESCONTO POR GRUPO (`0091`), pelo mesmo motivo das duas acima: é mais uma
    // porta para o mesmo documento, e uma consulta que nem cita `quotes` lê
    // quanto o vizinho descontou em cada grupo — e, pelo subtotal, quanto ele
    // vendeu de cada família de produto.
    await cliente.query(
      `INSERT INTO quote_group_discounts (tenant_id, quote_id, product_group_id,
                                          product_group_name, discount_percent,
                                          subtotal_cents, discount_cents, total_cents, quantity)
       VALUES ($1, $2, $3, 'Grupo de teste', 100000, 10000, 1000, 9000, 2)`,
      [empresa, id, await grupoDeTeste()],
    )
    return id
  })
}

/**
 * O grupo de produto usado pelo carimbo de desconto — UM para todos os casos.
 *
 * `catalog_lookups` é da ORGANIZAÇÃO e tem único por `(kind, nome sem acento)`
 * entre os ativos: criar um por documento reprovaria no segundo. E ele não entra
 * no cenário base de propósito — `lookups.test.ts` CONTA as linhas de lá, e
 * semear no cenário quebraria um teste que não tem nada com isto.
 */
let grupoMemoizado: string | undefined
async function grupoDeTeste(): Promise<string> {
  if (grupoMemoizado !== undefined) return grupoMemoizado
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO catalog_lookups (kind, code, name)
     VALUES ('GRUPO_PRODUTO', 'ISO-GRP', 'Grupo do isolamento') RETURNING id`,
  )
  grupoMemoizado = rows[0]?.id as string
  return grupoMemoizado
}

/** Pessoa no cadastro da ORGANIZAÇÃO — fora de `comEmpresa`, porque não há empresa a declarar. */
async function pessoaDeTeste(nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash)
     VALUES ($1, $2, 'nao-e-hash-de-verdade') RETURNING id`,
    [`${Math.random().toString(36).slice(2, 10)}@cabinet.test`, nome],
  )
  return rows[0]?.id as string
}

/** Um cargo em `catalog_lookups`, que também é da ORGANIZAÇÃO e vale para as duas. */
async function cargoDeTeste(nome: string): Promise<string> {
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO catalog_lookups (kind, code, name) VALUES ('CARGO', $1, $2) RETURNING id`,
    [`CARGO-${Math.random().toString(36).slice(2, 10)}`, nome],
  )
  return rows[0]?.id as string
}

/**
 * O vínculo com a empresa — a parte que NÃO é compartilhada. Semeado pelo DONO e
 * ainda assim dentro de `comEmpresa`: com `FORCE` valendo, nem o dono escapa da
 * política, e o próprio seed é a primeira prova de que o `WITH CHECK` está lá.
 */
async function vincularComCargo(
  empresa: string,
  pessoa: string,
  cargo: string | null,
  admissao: string | null,
): Promise<void> {
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await vincular(cliente, empresa, pessoa, 'operator-full')
    await cliente.query(
      `UPDATE employee_company SET job_title_id = $3, hired_at = $4
        WHERE tenant_id = $1 AND employee_id = $2`,
      [empresa, pessoa, cargo, admissao],
    )
  })
}

/**
 * Um plano inteiro — projeto, uma fase e uma barra dentro dela. Os TRÊS degraus,
 * porque é o encadeamento que o caso mede: fase e barra semeadas soltas não
 * provariam que a FK composta liga cada degrau ao anterior DA MESMA empresa.
 */
async function planoDeTeste(
  empresa: string,
  nome: string,
): Promise<{ projeto: string; fase: string; barra: string }> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const projeto = await cliente.query<{ id: string }>(
      "INSERT INTO projects (tenant_id, name, status) VALUES ($1,$2,'active') RETURNING id",
      [empresa, nome],
    )
    const projetoId = projeto.rows[0]?.id as string
    const fase = await cliente.query<{ id: string }>(
      `INSERT INTO plan_phases (tenant_id, project_id, name, starts_on, ends_on)
       VALUES ($1, $2, 'Fase de teste', '2026-01-01', '2026-01-31') RETURNING id`,
      [empresa, projetoId],
    )
    const faseId = fase.rows[0]?.id as string
    const barra = await cliente.query<{ id: string }>(
      `INSERT INTO plan_items (tenant_id, phase_id, label, kind, starts_on, ends_on)
       VALUES ($1, $2, 'Barra de teste', 'task', '2026-01-05', '2026-01-09') RETURNING id`,
      [empresa, faseId],
    )
    return { projeto: projetoId, fase: faseId, barra: barra.rows[0]?.id as string }
  })
}

/**
 * Um pedido de venda completo, CONVERTIDO de um orçamento — cabeçalho, ambiente,
 * item e a origem. A conversão é semeada à mão porque o caso mede a política,
 * não o handler; o que importa é existir `quote_id` preenchido para o recorte
 * alcançar. Devolve os dois ids.
 */
async function pedidoDeTeste(
  empresa: string,
  obra: string,
): Promise<{ pedido: string; orcamento: string }> {
  const orcamento = await orcamentoDeTeste(empresa, obra)
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, quote_id, customer_id, customer_name, project_name)
       VALUES ($1, $2, $3, 'Cliente de Teste', $4) RETURNING id`,
      [empresa, orcamento, banco.cenario.parceiroAbacaxi, obra],
    )
    const pedido = rows[0]?.id as string
    const ambiente = '33333333-3333-4333-8333-333333333333'
    await cliente.query(
      `INSERT INTO order_environments (tenant_id, order_id, code, name, sort_order)
       VALUES ($1, $2, $3, 'Sala', 1)`,
      [empresa, pedido, ambiente],
    )
    await cliente.query(
      `INSERT INTO order_items (tenant_id, order_id, line_number, environment_code,
                                description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Pendente de teste', 2, 5000, 10000)`,
      [empresa, pedido, ambiente],
    )
    // O pedido é o documento CONGELADO, e congelar é copiar as DUAS grades.
    await cliente.query(
      `INSERT INTO order_service_items (tenant_id, order_id, line_number, service_id,
                                        description, quantity, unit, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Instalação de teste', 3, 'HORA', 30000, 90000)`,
      [empresa, pedido, servicoDa(empresa)],
    )
    // O carimbo do desconto por grupo (`0091`) viaja na conversão — congelar é
    // copiar as duas grades, o plano E o rodapé.
    await cliente.query(
      `INSERT INTO order_group_discounts (tenant_id, order_id, product_group_id,
                                          product_group_name, discount_percent,
                                          subtotal_cents, discount_cents, total_cents, quantity)
       VALUES ($1, $2, $3, 'Grupo de teste', 100000, 10000, 1000, 9000, 2)`,
      [empresa, pedido, await grupoDeTeste()],
    )
    // O PLANO DE PAGAMENTO do pedido (`0048`). Congelar é copiar as duas grades
    // E o plano: o orçamento já nascia com `quote_installments` semeada aqui do
    // lado, e o pedido não — a assimetria deixava `order_installments` como a
    // ÚNICA tabela por empresa sem caso próprio, coberta só pela varredura de
    // catálogo. Varredura confere política; ela não confere recorte.
    await cliente.query(
      `INSERT INTO order_installments (tenant_id, order_id, number, due_date, amount_cents)
       VALUES ($1, $2, 1, DATE '2026-09-21', 10000)`,
      [empresa, pedido],
    )
    return { pedido, orcamento }
  })
}

/** Quantas vezes `participacaoDeTeste` já rodou — ver o comentário lá dentro. */
let periodosUsados = 0

/**
 * A participação inteira de uma empresa, em uma linha de cada tabela da `0044`:
 * participante · faixa congelada · Reserva Técnica · fechamento · linha paga.
 *
 * Um helper só para as cinco porque o caso de leitura precisa das cinco ao mesmo
 * tempo — recortar quatro e esquecer a quinta é exatamente o buraco que o teste
 * existe para achar.
 */
async function participacaoDeTeste(empresa: string): Promise<{
  pedido: string
  participante: string
  reserva: string
  fechamento: string
  valorPago: string
}> {
  // Período DIFERENTE a cada chamada: `ux_commission_closings_periodo` recusa o
  // segundo fechamento do mesmo intervalo na mesma empresa — que é o que ele
  // existe para fazer, e foi ele quem reprovou a primeira versão deste helper.
  const ano = 2030 + periodosUsados++
  const { pedido } = await pedidoDeTeste(empresa, 'Obra da participação')
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const participante = await cliente.query<{ id: string }>(
      `INSERT INTO order_participants (tenant_id, order_id, role, partner_id, percent, is_principal)
       VALUES ($1, $2, 'professional', $3, 50000, true) RETURNING id`,
      [empresa, pedido, banco.cenario.parceiroAbacaxi],
    )
    const participanteId = participante.rows[0]?.id as string

    await cliente.query(
      `INSERT INTO order_participant_tiers
         (tenant_id, participant_id, product_group, operator, discount_percent, percent)
       VALUES ($1, $2, 'LUMINARIA', '<=', 100000, 50000)`,
      [empresa, participanteId],
    )

    const reserva = await cliente.query<{ id: string }>(
      `INSERT INTO technical_reserves
         (tenant_id, order_id, partner_id, product_cents, service_cents, total_cents)
       VALUES ($1, $2, $3, 5000, 5000, 10000) RETURNING id`,
      [empresa, pedido, banco.cenario.parceiroAbacaxi],
    )
    const reservaId = reserva.rows[0]?.id as string

    const fechamento = await cliente.query<{ id: string }>(
      `INSERT INTO commission_closings (tenant_id, period_start, period_end, status, closed_at)
       VALUES ($1, ($2 || '-01-01')::date, ($2 || '-01-31')::date, 'closed', now()) RETURNING id`,
      [empresa, String(ano)],
    )
    const fechamentoId = fechamento.rows[0]?.id as string

    // O valor é DIFERENTE em cada empresa de propósito: é o que faz o `toContain`
    // negativo do caso de leitura significar alguma coisa.
    const valorPago = empresa === banco.cenario.abacaxi ? '12345' : '54321'
    await cliente.query(
      `INSERT INTO commission_closing_entries
         (tenant_id, closing_id, partner_id, source_type, source_id, base_cents, percent, amount_cents)
       VALUES ($1, $2, $3, 'technical_reserve', $4, 100000, 50000, $5)`,
      [empresa, fechamentoId, banco.cenario.parceiroAbacaxi, reservaId, valorPago],
    )

    return {
      pedido,
      participante: participanteId,
      reserva: reservaId,
      fechamento: fechamentoId,
      valorPago,
    }
  })
}

/**
 * Uma devolução completa (`0063`): cabeçalho apontando para a venda, item,
 * linha de serviço e deságio por grupo. As QUATRO tabelas de uma vez, porque o
 * caso mede o recorte de todas — semear só o cabeçalho deixaria as três grades
 * na lista da prova negativa sem nunca terem ficado vermelhas por si.
 */
async function devolucaoDeTeste(
  empresa: string,
  obra: string,
): Promise<{ devolucao: string; pedido: string }> {
  const { pedido } = await pedidoDeTeste(empresa, obra)
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO sales_returns (tenant_id, order_id, customer_id, customer_name, total_cents)
       VALUES ($1, $2, $3, 'Cliente de Teste', 10000) RETURNING id`,
      [empresa, pedido, banco.cenario.parceiroAbacaxi],
    )
    const devolucao = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO sales_return_items (tenant_id, return_id, line_number, order_line_number,
                                       description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, 1, 'Peça devolvida', 1, 5000, 5000)`,
      [empresa, devolucao],
    )
    await cliente.query(
      `INSERT INTO sales_return_service_items (tenant_id, return_id, line_number, service_id,
                                               description, quantity, unit_price_cents, total_cents)
       VALUES ($1, $2, 1, $3, 'Instalação devolvida', 1, 5000, 5000)`,
      // O serviço DAQUELA empresa: o cadastro é por empresa desde a `0075`, e
      // citar o da vizinha faria a FK composta recusar aqui, no helper.
      [empresa, devolucao, servicoDa(empresa)],
    )
    await cliente.query(
      `INSERT INTO sales_return_group_rebates (tenant_id, return_id, product_group,
                                               rebate_percent, base_cents, rebate_cents)
       VALUES ($1, $2, 'LUMINARIA', 100000, 5000, 500)`,
      [empresa, devolucao],
    )
    return { devolucao, pedido }
  })
}

/** Um cartão do quadro, semeado pelo DONO e ainda assim sob a política. */
async function tarefaDeTeste(empresa: string, titulo: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, title, status, priority) VALUES ($1,$2,'todo','medium')
       RETURNING id`,
      [empresa, titulo],
    )
    return rows[0]?.id as string
  })
}

/** Um item da lista "A fazer". */
async function lembreteDeTeste(empresa: string, titulo: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      'INSERT INTO todos (tenant_id, title) VALUES ($1,$2) RETURNING id',
      [empresa, titulo],
    )
    return rows[0]?.id as string
  })
}

/** Um funil com um estágio dentro, semeado pelo DONO e ainda assim sob a política. */
async function funilDeTeste(empresa: string, nome: string, padrao = false): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO crm_pipelines (tenant_id, name, is_default) VALUES ($1,$2,$3) RETURNING id`,
      [empresa, nome, padrao],
    )
    const id = rows[0]?.id as string
    await cliente.query(
      `INSERT INTO crm_stages (tenant_id, pipeline_id, name, sort) VALUES ($1,$2,'Contato',1)`,
      [empresa, id],
    )
    return id
  })
}

/** Uma atividade sobre um parceiro, semeada pelo DONO e ainda assim sob a política. */
async function obraDeTeste(empresa: string, cliente: string, descricao: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (conexao) => {
    const { rows } = await conexao.query<{ id: string }>(
      `INSERT INTO works (tenant_id, customer_id, description, address_city)
       VALUES ($1,$2,$3,'São Paulo') RETURNING id`,
      [empresa, cliente, descricao],
    )
    return rows[0]?.id as string
  })
}

/**
 * Um recebimento com UMA linha conferida, semeado pelo DONO.
 *
 * Fornecedor, depósito e variante são os da própria empresa — o caso mede o
 * recorte da leitura, e uma referência cruzada aqui reprovaria por FK antes de
 * chegar ao que se quer medir. As tentativas cruzadas têm caso próprio no grupo
 * 3.
 */
async function recebimentoDeTeste(empresa: string): Promise<string> {
  const daEmpresa =
    empresa === banco.cenario.abacaxi
      ? {
          fornecedor: banco.cenario.parceiroAbacaxi,
          deposito: banco.cenario.depositoAbacaxi,
          variante: banco.cenario.varianteAbacaxi,
        }
      : {
          fornecedor: banco.cenario.parceiroUva,
          deposito: banco.cenario.depositoUva,
          variante: banco.cenario.varianteUva,
        }

  return comEmpresa(banco.dono, empresa, async (conexao) => {
    const { rows } = await conexao.query<{ id: string }>(
      `INSERT INTO goods_receipts (tenant_id, supplier_id, location_id, invoice_number)
       VALUES ($1,$2,$3,'NF-ISOLAMENTO') RETURNING id`,
      [empresa, daEmpresa.fornecedor, daEmpresa.deposito],
    )
    const id = rows[0]?.id as string
    await conexao.query(
      `INSERT INTO goods_receipt_items
         (tenant_id, receipt_id, line_number, variant_id, description,
          quantity_ordered, quantity_received, divergence_reason)
       VALUES ($1,$2,1,$3,'Peça conferida',10,8,'faltou no caminhão')`,
      [empresa, id, daEmpresa.variante],
    )
    return id
  })
}

/**
 * Um romaneio ABERTO com um fato de liberação lançado — o par que a `0048` criou.
 *
 * Semeado pelo DONO e ainda assim sob a política: `FORCE ROW LEVEL SECURITY`
 * recorta o próprio dono, então a semeadura passa pelo mesmo `WITH CHECK` da
 * aplicação. É o que faz o cenário ser prova e não arranjo.
 */
async function entregaDeTeste(
  empresa: string,
  obra: string,
): Promise<{ entrega: string; fato: string; pedido: string }> {
  const { pedido } = await pedidoDeTeste(empresa, obra)
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const romaneio = await cliente.query<{ id: string }>(
      `INSERT INTO deliveries (tenant_id, order_id, carrier_name, scheduled_for)
       VALUES ($1, $2, 'Transportadora de teste', '2026-09-01') RETURNING id`,
      [empresa, pedido],
    )
    const entrega = romaneio.rows[0]?.id as string
    // `release` e não `deliver`: entrega exige romaneio E exige separação antes,
    // e o que este cenário precisa provar é o RECORTE, não a escada.
    const fatos = await cliente.query<{ id: string }>(
      `INSERT INTO order_fulfillments (tenant_id, order_id, line_number, kind, quantity)
       VALUES ($1, $2, 1, 'release', 1) RETURNING id`,
      [empresa, pedido],
    )
    return { entrega, fato: fatos.rows[0]?.id as string, pedido }
  })
}

async function atividadeDeTeste(empresa: string, alvo: string, titulo: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO activities (tenant_id, entity_type, entity_id, kind, title)
       VALUES ($1,'partner',$2,'task',$3) RETURNING id`,
      [empresa, alvo, titulo],
    )
    return rows[0]?.id as string
  })
}

/** Um funil com estágio, um motivo de perda e uma oportunidade dentro. */
async function oportunidadeDeTeste(
  empresa: string,
  titulo: string,
): Promise<{ oportunidade: string; motivo: string; estagio: string }> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const funil = await cliente.query<{ id: string }>(
      `INSERT INTO crm_pipelines (tenant_id, name) VALUES ($1,$2) RETURNING id`,
      [empresa, `Funil de ${titulo}`],
    )
    const funilId = funil.rows[0]?.id as string
    const estagio = await cliente.query<{ id: string }>(
      `INSERT INTO crm_stages (tenant_id, pipeline_id, name, sort) VALUES ($1,$2,'Contato',1)
       RETURNING id`,
      [empresa, funilId],
    )
    const estagioId = estagio.rows[0]?.id as string
    const motivo = await cliente.query<{ id: string }>(
      `INSERT INTO crm_lost_reasons (tenant_id, name) VALUES ($1,$2) RETURNING id`,
      [empresa, `Motivo de ${titulo}`],
    )
    const negocio = await cliente.query<{ id: string }>(
      `INSERT INTO crm_opportunities (tenant_id, name, pipeline_id, stage_id)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [empresa, titulo, funilId, estagioId],
    )
    return {
      oportunidade: negocio.rows[0]?.id as string,
      motivo: motivo.rows[0]?.id as string,
      estagio: estagioId,
    }
  })
}

/**
 * Semeia um PEDIDO DE COMPRA com uma linha, e uma ORDEM que a agrupa.
 *
 * Pelo caminho do BANCO e não pelo do handler, como os outros auxiliares desta
 * bateria: o módulo de compras é a Fase B do trilho e as rotas ainda respondem
 * 501. O que se mede aqui é o schema — e o schema tem de proteger antes de
 * existir handler, não depois.
 */
async function compraDeTeste(
  empresa: string,
  fornecedor: string,
  prefixo: string,
): Promise<{ pedido: string; ordem: string }> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const sufixo = Math.random().toString(36).slice(2, 8)
    const pedido = await cliente.query<{ id: string }>(
      `INSERT INTO purchase_requests (tenant_id, number, issued_at)
       VALUES ($1, $2, CURRENT_DATE) RETURNING id`,
      [empresa, `${prefixo}-${sufixo}`],
    )
    const pedidoId = pedido.rows[0]?.id as string
    await cliente.query(
      `INSERT INTO purchase_request_items (tenant_id, purchase_request_id, line_number,
                                           description, quantity, destination, supplier_id)
       VALUES ($1, $2, 1, 'Luminaria de teste', 2, 'stock', $3)`,
      [empresa, pedidoId, fornecedor],
    )
    const ordem = await cliente.query<{ id: string }>(
      `INSERT INTO purchase_orders (tenant_id, number, supplier_id, buying_tenant_id, ordered_at)
       VALUES ($1, $2, $3, $1, CURRENT_DATE) RETURNING id`,
      [empresa, `OC-${prefixo}-${sufixo}`, fornecedor],
    )
    const ordemId = ordem.rows[0]?.id as string
    // A ordem AGRUPA a linha do pedido, e é isto que faz o cenário representar
    // o estado real. Sem esta linha o pedido estaria aberto, e o caso da
    // unicidade mediria nada — foi o que ele acusou na primeira execução: "a
    // operação passou", porque não havia com o que colidir.
    await cliente.query(
      `INSERT INTO purchase_order_items (tenant_id, purchase_order_id, line_number,
                                         source_request_id, source_line_number,
                                         description, quantity, unit_cost_cents,
                                         total_cents, destination)
       VALUES ($1, $2, 1, $3, 1, 'Luminaria de teste', 2, 5000, 10000, 'stock')`,
      [empresa, ordemId, pedidoId],
    )
    return { pedido: pedidoId, ordem: ordemId }
  })
}

async function capturar(fn: () => Promise<unknown>): Promise<Error & { code?: string }> {
  let capturado: unknown
  try {
    await fn()
  } catch (erro) {
    capturado = erro
  }
  if (capturado === undefined) {
    throw new Error('esperava erro do banco, a operação passou')
  }
  return capturado as Error & { code?: string }
}
