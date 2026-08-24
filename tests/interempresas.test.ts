/**
 * A transferência entre EMPRESAS, em DOIS TEMPOS (`0085`).
 *
 * Este arquivo fecha o buraco que `documentos-de-estoque.test.ts` declarou por
 * escrito: *"o que este arquivo NÃO prova é a metade da DoD que diz
 * 'transferência entre EMPRESAS visível nos DOIS lados'"*. Ele prova as três
 * partes da frase, e a terceira com uma empresa que nunca aparecia nesta bateria
 * — **a `manga`, que existe só aqui**.
 *
 * **Por que a terceira empresa nasce NESTE arquivo e não no cenário base.**
 * `tests/apoio/banco.ts` é semeado por toda a bateria, e há casos que CONTAM
 * (`lookups.test.ts` espera 4 lookups e recebe 5 se alguém semear no cenário).
 * Uma empresa a mais lá mudaria contagens em arquivos que nada têm a ver com
 * isto, e a falha apontaria o inocente.
 *
 * **O que estes casos medem que um teste de rota não mediria:** não há rota. O
 * contrato não publica caminho de transferência entre empresas, então o que se
 * exercita é o MÓDULO dentro de `comEmpresa` — a mesma transação recortada que a
 * borda abriria. E é o suficiente, porque o que a `0085` promete é invariante de
 * DADO: a peça sai de um lado, entra no outro, e a terceira empresa não vê nada
 * disso em instante nenhum.
 *
 * **Um dos casos daqui achou defeito antes de o código ter chamador.** A versão
 * inicial de `receber` aceitava a remessa pronta, e a `manga` conseguia receber
 * o que era da `uva`. O conserto (releitura na origem, conferindo o destinatário
 * nomeado) nasceu deste arquivo — é o padrão que a memória do projeto chama de
 * "função sem chamador não está medida".
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import {
  empresasDoGrupo,
  enviar,
  receber,
  remessasEmTransitoDe,
  remessasPendentesPara,
} from '../src/modules/estoque/interempresas.ts'
import { lancarMovimento } from '../src/modules/estoque/lancamento.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
/** A TERCEIRA empresa, do mesmo grupo — a que não pode ver nem receber nada. */
let manga: string
let depositoManga: string
/** Uma empresa de OUTRA organização — o destino que tem de ser recusado. */
let forasteira: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')

  const { rows: orgs } = await banco.dono.query<{ organization_id: string }>(
    'SELECT organization_id FROM tenants WHERE id = $1',
    [banco.cenario.abacaxi],
  )
  const organizacao = orgs[0]?.organization_id as string

  const criada = await banco.dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj)
     VALUES ($1, 'MANGA', 'Manga Ltda', '33444555000166') RETURNING id`,
    [organizacao],
  )
  manga = criada.rows[0]?.id as string

  depositoManga = await comEmpresa(banco.dono, manga, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO stock_locations (tenant_id, code, name, is_default)
       VALUES ($1, 'PRINCIPAL', 'Depósito da Manga', true) RETURNING id`,
      [manga],
    )
    return rows[0]?.id as string
  })

  const outraOrg = await banco.dono.query<{ id: string }>(
    `INSERT INTO organizations (code, name) VALUES ('OUTRO', 'Outro Grupo') RETURNING id`,
  )
  const forasteiraCriada = await banco.dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj)
     VALUES ($1, 'FORA', 'Forasteira SA', '77888999000144') RETURNING id`,
    [outraOrg.rows[0]?.id],
  )
  forasteira = forasteiraCriada.rows[0]?.id as string
}, 180_000)

afterAll(async () => {
  await banco?.encerrar()
})

/**
 * Põe peça no depósito PELO KARDEX, que é o único caminho de escrita de estoque.
 *
 * `INSERT INTO stock_balances` seria mais curto e mediria menos: o saldo entraria
 * sem movimento que o explique, e o caso seguinte partiria de um estado que a
 * aplicação não sabe produzir.
 */
async function abastecer(
  empresa: string,
  deposito: string,
  variante: string,
  quantidade: string,
): Promise<void> {
  await comEmpresa(banco.runtime, empresa, async (cliente) => {
    await lancarMovimento(bancoTipado(cliente), {
      empresa,
      varianteId: variante,
      localId: deposito,
      delta: quantidade,
      motivo: 'carga inicial do caso',
      funcionarioId: null,
      origem: { tipo: 'manual' },
    })
  })
}

async function saldo(empresa: string, deposito: string, variante: string): Promise<string> {
  return await comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ qty: string }>(
      'SELECT qty FROM stock_balances WHERE location_id = $1 AND variant_id = $2',
      [deposito, variante],
    )
    return rows[0]?.qty ?? '0.000'
  })
}

/** Envia da abacaxi para a uva e devolve o id da remessa. */
async function enviarParaUva(variante: string, quantidade: string, motivo: string) {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    return await enviar(bancoTipado(cliente), banco.runtime, {
      empresa: banco.cenario.abacaxi,
      destinoEmpresaId: banco.cenario.uva,
      origemLocalId: banco.cenario.depositoAbacaxi,
      reason: motivo,
      employeeId: null,
      linhas: [{ variantId: variante, quantity: quantidade }],
    })
  })
}

describe('transferência entre empresas — os dois tempos', () => {
  it('a saída baixa só na origem, e a entrada só acontece quando o destino aceita', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '10')

    const antesNaOrigem = await saldo(
      banco.cenario.abacaxi,
      banco.cenario.depositoAbacaxi,
      variante,
    )
    const antesNoDestino = await saldo(banco.cenario.uva, banco.cenario.depositoUva, variante)

    // ---------------------------------------------------- PRIMEIRO TEMPO ----
    const saida = await enviarParaUva(variante, '4', 'remessa entre empresas do grupo')
    expect(saida.movimentos).toHaveLength(1)
    expect(saida.movimentos[0]?.delta).toBe('-4.000')

    // A peça saiu da origem…
    expect(
      Number(await saldo(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante)),
    ).toBe(Number(antesNaOrigem) - 4)
    // …e NÃO entrou no destino. Este é o estado "em trânsito", e ele é o preço
    // da forma escolhida: entre o COMMIT de lá e o daqui, a peça está no
    // documento e em depósito nenhum.
    expect(await saldo(banco.cenario.uva, banco.cenario.depositoUva, variante)).toBe(antesNoDestino)

    // ------------------------------------------- a leitura que cruza empresa -
    const pendentes = await remessasPendentesPara(banco.runtime, banco.cenario.uva)
    const minha = pendentes.find((r) => r.id === saida.id)
    expect(minha).toBeDefined()
    expect(minha?.origemEmpresaId).toBe(banco.cenario.abacaxi)
    expect(minha?.linhas).toEqual([{ variantId: variante, quantity: '4.000' }])

    // ------------------------------------------------------ SEGUNDO TEMPO ---
    const entrada = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      return await receber(bancoTipado(cliente), banco.runtime, {
        empresa: banco.cenario.uva,
        origemEmpresaId: banco.cenario.abacaxi,
        remessaId: saida.id,
        destinoLocalId: banco.cenario.depositoUva,
        employeeId: null,
      })
    })
    expect(entrada.movimentos).toHaveLength(1)
    expect(entrada.movimentos[0]?.delta).toBe('4.000')
    // O número é o MESMO documento visto dos dois lados.
    expect(entrada.number).toBe(saida.number)

    expect(Number(await saldo(banco.cenario.uva, banco.cenario.depositoUva, variante))).toBe(
      Number(antesNoDestino) + 4,
    )

    // Recebida, ela sai da caixa de entrada — e o estado é DERIVADO, porque nada
    // na linha de saída mudou (ela é imutável por GRANT).
    const depois = await remessasPendentesPara(banco.runtime, banco.cenario.uva)
    expect(depois.some((r) => r.id === saida.id)).toBe(false)
  })

  it('os dois tempos são instantes DIFERENTES — é o sendDate/receiveDate do OFBiz', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '5')

    const saida = await enviarParaUva(variante, '1', 'medir os dois tempos')
    const entrada = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      return await receber(bancoTipado(cliente), banco.runtime, {
        empresa: banco.cenario.uva,
        origemEmpresaId: banco.cenario.abacaxi,
        remessaId: saida.id,
        destinoLocalId: banco.cenario.depositoUva,
        employeeId: null,
      })
    })

    // **Duas leituras, e não uma com duas subconsultas.** As duas linhas estão
    // em empresas DIFERENTES, e `FORCE ROW LEVEL SECURITY` alcança o dono do
    // schema também: uma consulta só, sem empresa declarada, devolve `NULL` nos
    // dois campos e o caso passaria comparando nada com nada.
    const instante = async (empresa: string, id: string) =>
      await comEmpresa(banco.dono, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ occurred_at: string }>(
          'SELECT occurred_at FROM intercompany_transfers WHERE id = $1',
          [id],
        )
        return new Date(rows[0]?.occurred_at as string).getTime()
      })

    const enviada = await instante(banco.cenario.abacaxi, saida.id)
    const recebida = await instante(banco.cenario.uva, entrada.id)

    // **Duas transações, dois `now()`.** Dentro de UMA transação o `now()` é
    // congelado — foi o que fez o par atômico da `0042` gravar o mesmo instante
    // nos dois movimentos. Aqui os tempos são de fato dois, e a diferença entre
    // eles é quanto a peça passou na estrada.
    expect(enviada).toBeGreaterThan(0)
    expect(recebida).toBeGreaterThan(enviada)
  })

  it('a mesma remessa não é recebida duas vezes', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '3')
    const saida = await enviarParaUva(variante, '2', 'receber duas vezes')

    const receberNaUva = async () =>
      await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
        await receber(bancoTipado(cliente), banco.runtime, {
          empresa: banco.cenario.uva,
          origemEmpresaId: banco.cenario.abacaxi,
          remessaId: saida.id,
          destinoLocalId: banco.cenario.depositoUva,
          employeeId: null,
        })
      })

    await receberNaUva()
    await expect(receberNaUva()).rejects.toThrow(ErroHttp)
  })

  it('empresa de outra organização não é destino válido', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '2')

    await expect(
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
        await enviar(bancoTipado(cliente), banco.runtime, {
          empresa: banco.cenario.abacaxi,
          destinoEmpresaId: forasteira,
          origemLocalId: banco.cenario.depositoAbacaxi,
          reason: 'para fora do grupo',
          employeeId: null,
          linhas: [{ variantId: variante, quantity: '1' }],
        })
      }),
    ).rejects.toThrow(ErroHttp)

    // E o grupo é o que a organização diz — a forasteira não está nele.
    const grupo = await empresasDoGrupo(banco.runtime, banco.cenario.abacaxi)
    expect(grupo).toContain(banco.cenario.uva)
    expect(grupo).toContain(manga)
    expect(grupo).not.toContain(forasteira)
  })

  it('a peça enviada e não recebida aparece como EM TRÂNSITO para quem enviou', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '7')
    const saida = await enviarParaUva(variante, '3', 'medir o trânsito')

    const emTransito = await remessasEmTransitoDe(banco.runtime, banco.cenario.abacaxi)
    expect(emTransito.some((r) => r.id === saida.id)).toBe(true)

    await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      await receber(bancoTipado(cliente), banco.runtime, {
        empresa: banco.cenario.uva,
        origemEmpresaId: banco.cenario.abacaxi,
        remessaId: saida.id,
        destinoLocalId: banco.cenario.depositoUva,
        employeeId: null,
      })
    })

    // **Quem escreveu a entrada foi a OUTRA empresa, e mesmo assim a saída sai
    // desta lista.** É o que "estado derivado" significa: ninguém precisou
    // atualizar a linha de A através do RLS.
    const depois = await remessasEmTransitoDe(banco.runtime, banco.cenario.abacaxi)
    expect(depois.some((r) => r.id === saida.id)).toBe(false)
  })

  it('o kardex dos dois lados aponta para o documento LOCAL, com origem própria', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '6')
    const saida = await enviarParaUva(variante, '2', 'conferir o kardex')

    const entrada = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      return await receber(bancoTipado(cliente), banco.runtime, {
        empresa: banco.cenario.uva,
        origemEmpresaId: banco.cenario.abacaxi,
        remessaId: saida.id,
        destinoLocalId: banco.cenario.depositoUva,
        employeeId: null,
      })
    })

    const origemDoMovimento = async (empresa: string, movimentoId: string | undefined) =>
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ source_type: string; source_id: string }>(
          'SELECT source_type, source_id FROM stock_movements WHERE id = $1',
          [movimentoId],
        )
        return rows[0]
      })

    const naSaida = await origemDoMovimento(banco.cenario.abacaxi, saida.movimentos[0]?.id)
    const naEntrada = await origemDoMovimento(banco.cenario.uva, entrada.movimentos[0]?.id)

    // Palavra PRÓPRIA, e não `transfer`: quem estorna precisa saber em qual das
    // duas tabelas de transferência procurar o id.
    expect(naSaida?.source_type).toBe('intercompany')
    expect(naEntrada?.source_type).toBe('intercompany')
    // **Cada kardex cita o documento da SUA empresa.** O de lá é invisível
    // daqui, então apontar para ele deixaria o histórico de B citando uma linha
    // que B não consegue abrir.
    expect(naSaida?.source_id).toBe(saida.id)
    expect(naEntrada?.source_id).toBe(entrada.id)
    expect(naEntrada?.source_id).not.toBe(saida.id)
  })
})

describe('transferência entre empresas — invisível na terceira', () => {
  it('a manga não vê a remessa entre abacaxi e uva, em tempo nenhum', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '9')
    const saida = await enviarParaUva(variante, '5', 'a manga não pode ver isto')

    const contar = async (empresa: string) =>
      await comEmpresa(banco.runtime, empresa, async (cliente) => {
        const { rows } = await cliente.query<{ remessas: number; linhas: number }>(
          `SELECT (SELECT count(*)::int FROM intercompany_transfers      WHERE id = $1) AS remessas,
                  (SELECT count(*)::int FROM intercompany_transfer_items WHERE transfer_id = $1) AS linhas`,
          [saida.id],
        )
        return rows[0]
      })

    // Dona da linha: vê.
    expect(await contar(banco.cenario.abacaxi)).toEqual({ remessas: 1, linhas: 1 })
    // **Destinatária: NÃO vê a linha de A** — e é assim que tem de ser. O que
    // ela enxerga é a leitura cruzada de `remessasPendentesPara`, que passa por
    // `emCadaEmpresa` declarando a empresa de ORIGEM. Sem aquele caminho, a
    // política esconde daqui também, que é o comportamento correto do RLS.
    expect(await contar(banco.cenario.uva)).toEqual({ remessas: 0, linhas: 0 })
    // Terceira empresa do MESMO grupo: não vê, e não tem por onde ver.
    expect(await contar(manga)).toEqual({ remessas: 0, linhas: 0 })

    // E a caixa de entrada da manga também não a lista — a leitura cruzada
    // filtra por `counterparty_tenant_id`, então "ver as empresas do grupo" não
    // é "ver as remessas do grupo".
    const pendentesDaManga = await remessasPendentesPara(banco.runtime, manga)
    expect(pendentesDaManga.some((r) => r.id === saida.id)).toBe(false)
  })

  it('a manga NÃO recebe o que foi endereçado à uva, mesmo sabendo o id', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '4')
    const saida = await enviarParaUva(variante, '2', 'endereçada à uva')

    // **Este caso é o que obrigou `receber` a reler a remessa na origem.** Com o
    // documento chegando pronto de fora, a manga gravava a entrada sem obstáculo
    // nenhum: a linha era dela, a política dela aprovava, e o índice único
    // global então trancava a remessa longe da destinatária de verdade.
    await expect(
      comEmpresa(banco.runtime, manga, async (cliente) => {
        await receber(bancoTipado(cliente), banco.runtime, {
          empresa: manga,
          origemEmpresaId: banco.cenario.abacaxi,
          remessaId: saida.id,
          destinoLocalId: depositoManga,
          employeeId: null,
        })
      }),
    ).rejects.toThrow(ErroHttp)

    // …e a destinatária de verdade continua podendo receber.
    const entrada = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      return await receber(bancoTipado(cliente), banco.runtime, {
        empresa: banco.cenario.uva,
        origemEmpresaId: banco.cenario.abacaxi,
        remessaId: saida.id,
        destinoLocalId: banco.cenario.depositoUva,
        employeeId: null,
      })
    })
    expect(entrada.movimentos[0]?.delta).toBe('2.000')
  })

  it('empresa de fora da organização não alcança a remessa nem sabendo o id', async () => {
    const variante = banco.cenario.varianteUva
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '3')
    const saida = await enviarParaUva(variante, '1', 'nem de fora do grupo')

    await expect(
      comEmpresa(banco.runtime, forasteira, async (cliente) => {
        await receber(bancoTipado(cliente), banco.runtime, {
          empresa: forasteira,
          origemEmpresaId: banco.cenario.abacaxi,
          remessaId: saida.id,
          destinoLocalId: banco.cenario.depositoAbacaxi,
          employeeId: null,
        })
      }),
    ).rejects.toThrow(ErroHttp)
  })
})

describe('remessa — as recusas de forma', () => {
  it('remessa sem itens não move nada', async () => {
    await expect(
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
        await enviar(bancoTipado(cliente), banco.runtime, {
          empresa: banco.cenario.abacaxi,
          destinoEmpresaId: banco.cenario.uva,
          origemLocalId: banco.cenario.depositoAbacaxi,
          reason: 'vazia',
          employeeId: null,
          linhas: [],
        })
      }),
    ).rejects.toThrow(ErroHttp)
  })

  it('a mesma empresa nos dois lados é recusada — para isso existe a 0042', async () => {
    await expect(
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
        await enviar(bancoTipado(cliente), banco.runtime, {
          empresa: banco.cenario.abacaxi,
          destinoEmpresaId: banco.cenario.abacaxi,
          origemLocalId: banco.cenario.depositoAbacaxi,
          reason: 'para si mesma',
          employeeId: null,
          linhas: [{ variantId: banco.cenario.varianteUva, quantity: '1' }],
        })
      }),
    ).rejects.toThrow(ErroHttp)
  })

  it('enviar mais do que há no galpão é recusado pela regra de saldo do kardex', async () => {
    const variante = banco.cenario.varianteAbacaxi
    await abastecer(banco.cenario.abacaxi, banco.cenario.depositoAbacaxi, variante, '1')

    await expect(enviarParaUva(variante, '999', 'mais do que tem')).rejects.toThrow(ErroHttp)

    // E o ROLLBACK desfez o cabeçalho junto: a recusa não deixa documento órfão.
    const orfas = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM intercompany_transfers WHERE reason = 'mais do que tem'`,
      )
      return rows[0]?.n
    })
    expect(orfas).toBe(0)
  })

  it('o CHECK do elo recusa entrada sem remessa e saída com ela', async () => {
    // A garantia vale para quem escrever POR FORA do módulo — é o que a `0085`
    // chama de par incoerente não representável.
    await expect(
      comEmpresa(banco.dono, banco.cenario.uva, async (cliente) => {
        await cliente.query(
          `INSERT INTO intercompany_transfers
             (tenant_id, number, direction, counterparty_tenant_id, location_id, reason)
           VALUES ($1, 9001, 'in', $2, $3, 'entrada sem elo')`,
          [banco.cenario.uva, banco.cenario.abacaxi, banco.cenario.depositoUva],
        )
      }),
    ).rejects.toThrow(/ck_intercompany_transfers_elo/)

    await expect(
      comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO intercompany_transfers
             (tenant_id, number, direction, counterparty_tenant_id, location_id, shipment_id, reason)
           VALUES ($1, 9002, 'out', $2, $3, $4, 'saída com elo')`,
          [banco.cenario.abacaxi, banco.cenario.uva, banco.cenario.depositoAbacaxi, randomUUID()],
        )
      }),
    ).rejects.toThrow(/ck_intercompany_transfers_elo/)
  })

  it('a FK composta impede citar o galpão da outra empresa', async () => {
    await expect(
      comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
        await cliente.query(
          `INSERT INTO intercompany_transfers
             (tenant_id, number, direction, counterparty_tenant_id, location_id, reason)
           VALUES ($1, 9003, 'out', $2, $3, 'galpão alheio')`,
          // O depósito é da UVA, e a linha se declara da abacaxi.
          [banco.cenario.abacaxi, banco.cenario.uva, banco.cenario.depositoUva],
        )
      }),
    ).rejects.toThrow(/fk_intercompany_transfers_local/)
  })
})
