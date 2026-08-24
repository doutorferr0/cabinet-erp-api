/**
 * Os DOCUMENTOS de estoque da `0042`: transferência entre depósitos e balanço.
 *
 * Arquivo próprio, e não `describe` novo em `tests/estoque.test.ts`, pela mesma
 * razão que separou `estoque-origem.test.ts`: aquele arquivo mede a rota do
 * kardex (o 201, o recorte, o formato), e **estes documentos não têm rota** — o
 * contrato publica 6 operações de estoque e nenhuma casa `transfer|invent`.
 * Aqui se exercita o MÓDULO, direto, dentro de `comEmpresa`, que é a mesma
 * transação recortada que a borda abriria.
 *
 * **Por que isso mede de verdade mesmo sem HTTP:** o que estes documentos
 * prometem é uma invariante de DADO — o par sai/entra fecha, a diferença do
 * balanço vira exatamente os ajustes esperados, e nada disso atravessa empresa.
 * As três se provam contra o Postgres com as políticas ligadas; nenhuma delas
 * ficaria mais provada por passar por um handler que ainda não existe.
 *
 * **O buraco que este arquivo declarava está FECHADO, e mora em
 * `tests/interempresas.test.ts`.** Era a metade da DoD que diz "transferência
 * entre EMPRESAS visível nos DOIS lados", e ela esperava decisão do user na
 * issue #115 §2 porque gravar em duas empresas na mesma transação não cabe no
 * ponto único. A saída escolhida (24/08) foi o TRÂNSITO em dois tempos, o mesmo
 * do `InventoryTransfer` do OFBiz: cada lado commita sob a própria autorização,
 * e nenhuma escrita cruza empresa. A `0085` implementou.
 *
 * O que continua valendo aqui é a assimetria: **dentro da mesma empresa o par
 * atômico é o certo**, porque não há segunda autorização a fazer e o trânsito só
 * criaria estado para a tela cuidar. Os casos abaixo medem esse par.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import {
  abrirBalanco,
  congelarBalanco,
  fecharBalanco,
  lancarBalanco,
  registrarContagem,
} from '../src/modules/estoque/balanco.ts'
import { lancarMovimento } from '../src/modules/estoque/lancamento.ts'
import {
  linhasDaTransferencia,
  transferenciasDoDeposito,
  transferir,
} from '../src/modules/estoque/transferencia.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
/** Um SEGUNDO depósito na abacaxi — sem ele não há para onde transferir. */
let segundoDepositoAbacaxi: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  segundoDepositoAbacaxi = await comEmpresa(
    banco.runtime,
    banco.cenario.abacaxi,
    async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'SHOWROOM', 'Showroom') RETURNING id`,
        [banco.cenario.abacaxi],
      )
      return rows[0]?.id as string
    },
  )
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/**
 * Coloca peça no depósito PELO KARDEX, que é o único caminho de escrita.
 *
 * Semear com `INSERT INTO stock_balances` seria mais curto e mediria menos: o
 * saldo entraria sem movimento que o explique, e todo caso seguinte partiria de
 * um estado que a aplicação não sabe produzir.
 */
async function abastecer(deposito: string, variante: string, quantidade: string): Promise<void> {
  await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    await lancarMovimento(bancoTipado(cliente), {
      empresa: banco.cenario.abacaxi,
      varianteId: variante,
      localId: deposito,
      delta: quantidade,
      motivo: 'carga do cenário',
      funcionarioId: null,
      origem: { tipo: 'manual' },
    })
  })
}

async function saldo(deposito: string, variante: string): Promise<string | null> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ qty: string }>(
      'SELECT qty FROM stock_balances WHERE location_id = $1 AND variant_id = $2',
      [deposito, variante],
    )
    return rows[0]?.qty ?? null
  })
}

async function totalDaEmpresa(variante: string): Promise<string | null> {
  return await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
    const { rows } = await cliente.query<{ stock_qty: string }>(
      'SELECT stock_qty FROM product_tenant WHERE variant_id = $1',
      [variante],
    )
    return rows[0]?.stock_qty ?? null
  })
}

/** O erro que o módulo lança, com o status que a borda transformaria em resposta. */
async function recusa(trabalho: () => Promise<unknown>): Promise<ErroHttp> {
  try {
    await trabalho()
  } catch (erro) {
    if (erro instanceof ErroHttp) return erro
    throw erro
  }
  throw new Error('esperava recusa, e a operação passou')
}

describe('transferência entre depósitos', () => {
  it('move o saldo entre os dois locais e NÃO mexe no total da empresa', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const origem = banco.cenario.depositoAbacaxi
    await abastecer(origem, variante, '10')
    // Medido, não suposto: o cenário JÁ semeia saldo, e ancorar em número fixo
    // faria este caso medir a semente em vez da transferência — verde ou
    // vermelho conforme a ordem em que os arquivos rodam.
    const antesOrigem = Number(await saldo(origem, variante))
    const antesDestino = Number((await saldo(segundoDepositoAbacaxi, variante)) ?? '0')
    const totalAntes = await totalDaEmpresa(variante)

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      await transferir(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        origemId: origem,
        destinoId: segundoDepositoAbacaxi,
        reason: 'realocação',
        employeeId: null,
        linhas: [{ variantId: variante, quantity: '4' }],
      })
    })

    expect(Number(await saldo(origem, variante))).toBe(antesOrigem - 4)
    expect(Number(await saldo(segundoDepositoAbacaxi, variante))).toBe(antesDestino + 4)
    // **A asserção que mais importa deste caso.** Transferir não CRIA nem
    // DESTRÓI peça: ela muda de prateleira. `product_tenant.stock_qty` é a soma
    // dos depósitos, e se ele andasse aqui a reconciliação do ADR-009 passaria a
    // acusar divergência em toda transferência — o defeito clássico de somar o
    // delta duas vezes, uma por ponta.
    expect(await totalDaEmpresa(variante)).toBe(totalAntes)
  })

  it('lança DOIS movimentos apontando o MESMO documento, com origem `transfer`', async () => {
    const variante = banco.cenario.varianteAbacaxi
    await abastecer(banco.cenario.depositoAbacaxi, variante, '5')

    const documento = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      return await transferir(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        origemId: banco.cenario.depositoAbacaxi,
        destinoId: segundoDepositoAbacaxi,
        reason: 'segunda remessa',
        employeeId: null,
        linhas: [{ variantId: variante, quantity: '2' }],
      })
    })

    expect(documento.movimentos).toHaveLength(2)
    const gravados = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{
        delta: string
        location_id: string
        source_type: string
        source_id: string
      }>(
        `SELECT delta, location_id, source_type, source_id FROM stock_movements
          WHERE source_id = $1 ORDER BY delta`,
        [documento.id],
      )
      return rows
    })

    expect(gravados).toHaveLength(2)
    expect(gravados.every((m) => m.source_type === 'transfer')).toBe(true)
    expect(gravados.every((m) => m.source_id === documento.id)).toBe(true)
    // Saída e entrada da MESMA quantidade, em locais diferentes: o par soma zero.
    expect(gravados.map((m) => m.delta)).toEqual(['-2.000', '2.000'])
    expect(gravados[0]?.location_id).toBe(banco.cenario.depositoAbacaxi)
    expect(gravados[1]?.location_id).toBe(segundoDepositoAbacaxi)
  })

  it('a leitura devolve as linhas e acha o documento pelas DUAS pontas', async () => {
    // As duas funções de leitura existem porque o documento sem leitura é
    // metade de um recurso — e sem caso próprio elas seriam export especulativo.
    // `transferenciasDoDeposito` em particular carrega uma afirmação que só um
    // teste sustenta: a MESMA linha é achável pelo galpão de origem E pelo de
    // destino, que é por que o `OR` vai para o banco em vez de virar `.filter()`.
    const variante = banco.cenario.varianteAbacaxi
    await abastecer(banco.cenario.depositoAbacaxi, variante, '9')

    const documento = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
      transferir(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        origemId: banco.cenario.depositoAbacaxi,
        destinoId: segundoDepositoAbacaxi,
        reason: 'remessa lida de volta',
        employeeId: null,
        linhas: [
          { variantId: variante, quantity: '3' },
          { variantId: banco.cenario.varianteUva, quantity: '1' },
        ],
      }),
    )

    const lido = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const b = bancoTipado(cliente)
      return {
        linhas: await linhasDaTransferencia(b, documento.id),
        pelaOrigem: await transferenciasDoDeposito(b, banco.cenario.depositoAbacaxi),
        peloDestino: await transferenciasDoDeposito(b, segundoDepositoAbacaxi),
      }
    })

    expect(lido.linhas.map((l) => l.line_number)).toEqual([1, 2])
    expect(lido.linhas[0]?.quantity).toBe('3.000')
    expect(lido.pelaOrigem.map((t) => t.id)).toContain(documento.id)
    expect(lido.peloDestino.map((t) => t.id)).toContain(documento.id)
  })

  it('recusa transferir mais do que há na origem, e não deixa metade feita', async () => {
    const variante = banco.cenario.varianteAbacaxi
    const antesOrigem = await saldo(banco.cenario.depositoAbacaxi, variante)
    const antesDestino = await saldo(segundoDepositoAbacaxi, variante)

    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        transferir(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          origemId: banco.cenario.depositoAbacaxi,
          destinoId: segundoDepositoAbacaxi,
          reason: 'mais do que existe',
          employeeId: null,
          linhas: [{ variantId: variante, quantity: '999999' }],
        }),
      ),
    )
    expect(erro.status).toBe(409)

    // O `ROLLBACK` de `comEmpresa` desfaz o cabeçalho, as linhas e a SAÍDA que
    // já tinha sido lançada — é isto que "atômico" quer dizer, e sem esta
    // asserção o caso acima não distinguiria "recusou" de "recusou depois de
    // tirar do galpão".
    expect(await saldo(banco.cenario.depositoAbacaxi, variante)).toBe(antesOrigem)
    expect(await saldo(segundoDepositoAbacaxi, variante)).toBe(antesDestino)
  })

  it('recusa origem igual ao destino e documento sem linhas', async () => {
    const mesmoLocal = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        transferir(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          origemId: banco.cenario.depositoAbacaxi,
          destinoId: banco.cenario.depositoAbacaxi,
          reason: 'para si mesmo',
          employeeId: null,
          linhas: [{ variantId: banco.cenario.varianteAbacaxi, quantity: '1' }],
        }),
      ),
    )
    expect(mesmoLocal.status).toBe(409)

    const semLinhas = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        transferir(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          origemId: banco.cenario.depositoAbacaxi,
          destinoId: segundoDepositoAbacaxi,
          reason: 'vazia',
          employeeId: null,
          linhas: [],
        }),
      ),
    )
    expect(semLinhas.status).toBe(409)
  })

  it('o depósito da OUTRA empresa não serve de destino — 404, não 403', async () => {
    // A política some com a linha antes de o módulo a ver, então o depósito da
    // uva é indistinguível de um que não existe. É a mesma decisão do
    // `customerId` da obra: distinguir contaria que o galpão da vizinha existe.
    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        transferir(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          origemId: banco.cenario.depositoAbacaxi,
          destinoId: banco.cenario.depositoUva,
          reason: 'atravessando empresa',
          employeeId: null,
          linhas: [{ variantId: banco.cenario.varianteAbacaxi, quantity: '1' }],
        }),
      ),
    )
    expect(erro.status).toBe(404)
  })

  it('a transferência da abacaxi não existe para a uva', async () => {
    // A metade da DoD que este trilho ALCANÇA. A outra — o documento entre
    // empresas, visível dos dois lados — depende das decisões da issue #115.
    const quantasNaUva = await comEmpresa(banco.runtime, banco.cenario.uva, async (cliente) => {
      const { rows } = await cliente.query<{ total: string }>(
        'SELECT count(*)::text AS total FROM stock_transfers',
      )
      return rows[0]?.total
    })
    expect(quantasNaUva).toBe('0')

    const quantasNaAbacaxi = await comEmpresa(
      banco.runtime,
      banco.cenario.abacaxi,
      async (cliente) => {
        const { rows } = await cliente.query<{ total: string }>(
          'SELECT count(*)::text AS total FROM stock_transfers',
        )
        return rows[0]?.total
      },
    )
    expect(Number(quantasNaAbacaxi)).toBeGreaterThan(0)
  })
})

describe('balanço', () => {
  it('a diferença vira EXATAMENTE os ajustes esperados no kardex', async () => {
    const variante = banco.cenario.varianteUva
    const deposito = banco.cenario.depositoAbacaxi
    await abastecer(deposito, variante, '20')
    // O esperado sai do BANCO, não de um número que este arquivo supôs: o
    // cenário semeia saldo, e o que se quer medir é a diferença de TRÊS, venha
    // ela de 20 ou de 30.
    const esperado = Number(await saldo(deposito, variante))
    const contado = String(esperado - 3)

    const contagem = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const b = bancoTipado(cliente)
      const aberta = await abrirBalanco(b, {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: 'contagem anual',
        employeeId: null,
      })
      await congelarBalanco(b, {
        empresa: banco.cenario.abacaxi,
        contagemId: aberta.id,
        variantes: [variante],
      })
      // Contado tres a menos do que o sistema dizia: faltam 3.
      await registrarContagem(b, {
        contagemId: aberta.id,
        variantId: variante,
        quantidade: contado,
      })
      const movimentos = await lancarBalanco(b, {
        empresa: banco.cenario.abacaxi,
        contagemId: aberta.id,
        employeeId: null,
      })
      await fecharBalanco(b, aberta.id)
      return { id: aberta.id, movimentos }
    })

    // UM movimento, de -3, apontando a contagem, com origem `inventory`.
    expect(contagem.movimentos).toHaveLength(1)
    const ajustes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{
        delta: string
        source_type: string
        source_id: string
        balance_after: string
      }>(
        `SELECT delta, source_type, source_id, balance_after FROM stock_movements
          WHERE source_id = $1`,
        [contagem.id],
      )
      return rows
    })
    expect(ajustes).toHaveLength(1)
    expect(ajustes[0]?.delta).toBe('-3.000')
    expect(ajustes[0]?.source_type).toBe('inventory')
    // E o saldo terminou NO CONTADO — é a conta inteira fechando: o ajuste é a
    // diferença, e o resultado de aplicá-la é o número que a equipe contou.
    expect(Number(await saldo(deposito, variante))).toBe(Number(contado))
  })

  it('linha não contada e linha sem diferença NÃO geram movimento', async () => {
    const contada = banco.cenario.varianteAbacaxi
    const naoContada = banco.cenario.varianteUva
    const deposito = segundoDepositoAbacaxi
    await abastecer(deposito, contada, '8')
    await abastecer(deposito, naoContada, '5')
    // Medido, não suposto — pelo mesmo motivo dos casos de transferência: este
    // depósito é compartilhado entre os casos do arquivo, e fixar o número faria
    // o caso reprovar quando um vizinho encostasse nele. O que se mede aqui é
    // que o saldo NÃO ANDOU, e isso se diz comparando com o de antes.
    const antesDaNaoContada = await saldo(deposito, naoContada)

    const resultado = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const b = bancoTipado(cliente)
      const aberta = await abrirBalanco(b, {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: null,
        employeeId: null,
      })
      await congelarBalanco(b, { empresa: banco.cenario.abacaxi, contagemId: aberta.id })
      // Contada com o MESMO número que o sistema já dizia: conferiu, não ajusta.
      const esperado = await saldo(deposito, contada)
      await registrarContagem(b, {
        contagemId: aberta.id,
        variantId: contada,
        quantidade: esperado as string,
      })
      // `naoContada` fica com `counted_qty` NULO de propósito — ninguém chegou lá.
      const movimentos = await lancarBalanco(b, {
        empresa: banco.cenario.abacaxi,
        contagemId: aberta.id,
        employeeId: null,
      })
      return { id: aberta.id, movimentos, saldoDaNaoContada: await saldo(deposito, naoContada) }
    })

    expect(resultado.movimentos).toHaveLength(0)
    // O nulo NÃO virou zero: a variante que ninguém contou saiu do balanço com o
    // saldo intacto. É a asserção que separa "não contamos" de "contamos zero" —
    // e trocá-las zeraria o estoque de tudo o que a equipe não alcançou.
    expect(resultado.saldoDaNaoContada).toBe(antesDaNaoContada)
  })

  it('variante sem saldo entra no escopo com esperado ZERO e a sobra vira entrada', async () => {
    const variante = banco.cenario.varianteUva
    const deposito = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'FUNDO', 'Fundo da loja') RETURNING id`,
        [banco.cenario.abacaxi],
      )
      return rows[0]?.id as string
    })

    const movimentos = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const b = bancoTipado(cliente)
      const aberta = await abrirBalanco(b, {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: null,
        employeeId: null,
      })
      // Depósito recém-criado: NENHUMA linha de saldo. Sem a lista explícita o
      // escopo sairia vazio — declarar a variante é o que faz a pergunta
      // "esperávamos nenhum, vamos ver".
      await congelarBalanco(b, {
        empresa: banco.cenario.abacaxi,
        contagemId: aberta.id,
        variantes: [variante],
      })
      await registrarContagem(b, { contagemId: aberta.id, variantId: variante, quantidade: '3' })
      return await lancarBalanco(b, {
        empresa: banco.cenario.abacaxi,
        contagemId: aberta.id,
        employeeId: null,
      })
    })

    expect(movimentos).toHaveLength(1)
    expect(movimentos[0]?.delta).toBe('3.000')
    expect(await saldo(deposito, variante)).toBe('3.000')
  })

  it('recusa o segundo balanço aberto no mesmo depósito', async () => {
    const deposito = banco.cenario.depositoAbacaxi
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
      abrirBalanco(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: null,
        employeeId: null,
      }),
    )

    const erro = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        abrirBalanco(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          locationId: deposito,
          notes: null,
          employeeId: null,
        }),
      ),
    )
    expect(erro.status).toBe(409)
  })

  it('recusa transição fora de ordem e contagem fora do escopo', async () => {
    const deposito = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'ANEXO', 'Anexo') RETURNING id`,
        [banco.cenario.abacaxi],
      )
      return rows[0]?.id as string
    })

    const aberta = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
      abrirBalanco(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: null,
        employeeId: null,
      }),
    )

    // Lançar sem congelar: a contagem está `open`, e a operação exige `frozen`.
    const cedoDemais = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) =>
        lancarBalanco(bancoTipado(cliente), {
          empresa: banco.cenario.abacaxi,
          contagemId: aberta.id,
          employeeId: null,
        }),
      ),
    )
    expect(cedoDemais.status).toBe(409)

    // Congela com escopo VAZIO e tenta contar uma variante que não entrou nele.
    const foraDoEscopo = await recusa(async () =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
        const b = bancoTipado(cliente)
        await congelarBalanco(b, { empresa: banco.cenario.abacaxi, contagemId: aberta.id })
        await registrarContagem(b, {
          contagemId: aberta.id,
          variantId: banco.cenario.varianteAbacaxi,
          quantidade: '1',
        })
      }),
    )
    expect(foraDoEscopo.status).toBe(404)
  })

  it('balanço NÃO bloqueia venda — o comportamento escolhido, escrito como caso', async () => {
    // Decisão registrada na `0042` e em `balanco.ts`: nada trava enquanto a
    // contagem está congelada. Este caso existe para que a decisão fique
    // MEDIDA — o dia em que alguém "consertar" pondo trava, ele reprova e a
    // conversa acontece antes do merge, não depois da loja parar.
    const variante = banco.cenario.varianteAbacaxi
    const deposito = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO stock_locations (tenant_id, code, name)
         VALUES ($1, 'VITRINE', 'Vitrine') RETURNING id`,
        [banco.cenario.abacaxi],
      )
      return rows[0]?.id as string
    })
    await abastecer(deposito, variante, '10')

    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const b = bancoTipado(cliente)
      const aberta = await abrirBalanco(b, {
        empresa: banco.cenario.abacaxi,
        locationId: deposito,
        notes: null,
        employeeId: null,
      })
      await congelarBalanco(b, { empresa: banco.cenario.abacaxi, contagemId: aberta.id })
      return aberta
    })

    // Venda (baixa manual) COM a contagem congelada: passa.
    await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      await lancarMovimento(bancoTipado(cliente), {
        empresa: banco.cenario.abacaxi,
        varianteId: variante,
        localId: deposito,
        delta: '-1',
        motivo: 'venda durante o balanço',
        funcionarioId: null,
        origem: { tipo: 'manual' },
      })
    })

    expect(await saldo(deposito, variante)).toBe('9.000')
  })
})
