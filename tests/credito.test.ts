/**
 * O CRÉDITO DO CLIENTE (`0076`) — razão, geração e consumo.
 *
 * **Nenhum caso aqui passa por rota, e isso não é atalho.** O contrato não
 * declara crédito (ZERO caminhos casando `credit`, medido na api#116 e
 * reconferido), e rota que não está nele responde 501. O que se prova é o que de
 * fato entrou: a REGRA e o SCHEMA, exercitados pela identidade de RUNTIME — a
 * mesma que a aplicação usa, sem `BYPASSRLS` e sem ser dona de nada. Contra o
 * pool do DONO, os casos de recorte passariam sem provar nada.
 *
 * Os três blocos são por CUSTO de erro:
 *
 *   1. **o razão** — saldo é soma, e a soma tem de recusar o que não cabe. É
 *      onde errar cria dinheiro que não existe.
 *   2. **a geração** — devolver vira crédito só quando o operador mandou, e
 *      exatamente uma vez.
 *   3. **o consumo** — abater na venda errada é o defeito que o banco não pega:
 *      `customer_id` e `source_id` são colunas independentes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado } from '../src/core/db/tipado.ts'
import type { ErroHttp } from '../src/core/http/problema.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { gerarCreditoDaDevolucao } from '../src/modules/devolucao/credito.ts'
import { registrarDevolucao } from '../src/modules/devolucao/registro.ts'
import {
  abaterCredito,
  abaterCreditoEmVenda,
  extratoDeCredito,
  lancarCredito,
  saldoDeCredito,
} from '../src/modules/financeiro/credito.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. o razão ---------------------------------------------------------------

describe('1. o razão de crédito', () => {
  it('saldo é a SOMA dos lançamentos, e o débito subtrai', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)

    // Cliente novo começa em zero — e zero não é `null`: `COALESCE` no SQL e
    // `?? 0` no TypeScript resolvem lados diferentes do mesmo buraco.
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(0n)

    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 10_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(10_000n)

    await comoRuntime(abacaxi, (b) =>
      abaterCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 3_500n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(6_500n)
  })

  it('abater mais do que há é 409, e a mensagem diz os DOIS números', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 5_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        abaterCredito(b, abacaxi, {
          clienteId: cliente,
          valorCents: 5_001n,
          origem: { tipo: 'manual' },
          funcionarioId: funcionario,
        }),
      ),
    )

    // 409 e não 400: o pedido está bem formado, o que falta é ESTADO.
    expect(erro.status).toBe(409)
    // Sem os dois números, o operador sai da tela para descobrir quanto há.
    expect(erro.message).toContain('5000')
    expect(erro.message).toContain('5001')
    // E o saldo não se mexeu — a recusa acontece ANTES do INSERT.
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(5_000n)
  })

  it('abater EXATAMENTE o saldo é permitido — o limite é `<`, não `<=`', async () => {
    // A borda de um em cima da outra: zerar a conta é o caso normal (o cliente
    // gastou tudo), e um `>` no lugar do `>=` recusaria justamente ele.
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 4_200n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )
    await comoRuntime(abacaxi, (b) =>
      abaterCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 4_200n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(0n)
  })

  it('valor zero ou negativo é recusado nas DUAS direções', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const base = {
      clienteId: cliente,
      origem: { tipo: 'manual' } as const,
      funcionarioId: funcionario,
    }

    // O CHECK do banco (`amount_cents > 0`) recusaria de qualquer jeito, mas o
    // erro falaria de constraint para quem digitou um valor. A recusa aqui é a
    // que o operador consegue ler.
    expect(
      (
        await capturar(() =>
          comoRuntime(abacaxi, (b) => lancarCredito(b, abacaxi, { ...base, valorCents: 0n })),
        )
      ).status,
    ).toBe(409)
    expect(
      (
        await capturar(() =>
          comoRuntime(abacaxi, (b) => abaterCredito(b, abacaxi, { ...base, valorCents: -1n })),
        )
      ).status,
    ).toBe(409)
  })

  it('o crédito é POR EMPRESA: o saldo da abacaxi não é visto pela uva', async () => {
    // A garantia terminal do projeto, no dinheiro. O mesmo CNPJ é cliente das
    // duas empresas, e crédito que atravessasse faria a devolução feita numa
    // pagar a venda da outra — o dono da segunda pagaria a peça que a primeira
    // recebeu de volta.
    const { abacaxi, uva, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    await vincularParceiro(uva, cliente)

    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 7_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(7_000n)
    // Mesmo cliente, mesma consulta, outra empresa: o RLS recorta, e a soma
    // volta zero. Não é "não encontrou" — é "não existe para você".
    expect(await comoRuntime(uva, (b) => saldoDeCredito(b, cliente))).toBe(0n)
    expect(await comoRuntime(uva, (b) => extratoDeCredito(b, cliente))).toHaveLength(0)
  })

  it('o extrato distingue estorno de uso — é para isso que `entry_type` existe', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 9_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )
    await comoRuntime(abacaxi, (b) =>
      abaterCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 1_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    const extrato = await comoRuntime(abacaxi, (b) => extratoDeCredito(b, cliente))
    expect(extrato).toHaveLength(2)
    // Os dois lançamentos guardam valor POSITIVO; quem carrega o sinal é o tipo.
    expect(extrato.every((l) => l.amountCents > 0n)).toBe(true)
    expect(extrato.map((l) => l.entryType).sort()).toEqual(['credit', 'debit'])
  })

  it('o razão é append-only por GRANT: o runtime não atualiza nem apaga', async () => {
    // A trilha vale o que valem os privilégios dela. Se `UPDATE` passasse aqui,
    // o extrato do cliente poderia ser reescrito por quem serve o request — e
    // "append-only" seria convenção, não garantia.
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const lancamento = await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 2_500n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    // Pelo POOL de runtime e não pelo Drizzle: o Drizzle embrulha o erro do `pg`
    // num "Failed query: …" e o motivo real vai para a `cause`. Casar a
    // mensagem embrulhada provaria que a query falhou, não que ela foi RECUSADA
    // POR PRIVILÉGIO — e uma coluna com nome errado passaria pelo mesmo teste.
    await expect(
      comEmpresa(banco.runtime, abacaxi, (c) =>
        c.query('UPDATE customer_credits SET amount_cents = 1 WHERE id = $1', [lancamento.id]),
      ),
    ).rejects.toThrow(/permission denied/i)

    await expect(
      comEmpresa(banco.runtime, abacaxi, (c) =>
        c.query('DELETE FROM customer_credits WHERE id = $1', [lancamento.id]),
      ),
    ).rejects.toThrow(/permission denied/i)

    // E a linha continua lá, com o valor original.
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(2_500n)
  })
})

// --- 2. a geração a partir da devolução ---------------------------------------

describe('2. devolver vira crédito', () => {
  it('com a flag LIGADA, o crédito nasce com o valor das duas grades', async () => {
    const { abacaxi, funcionario, varianteAbacaxi, servicoAbacaxi } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const devolucao = await devolucaoDeTeste(
      abacaxi,
      cliente,
      true,
      varianteAbacaxi,
      servicoAbacaxi,
    )

    const gerado = await comoRuntime(abacaxi, (b) =>
      gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
    )

    expect(gerado).not.toBeNull()
    // Produto 2 × R$ 50 = R$ 100, serviço 1 × R$ 30 = R$ 30. O crédito é o
    // documento inteiro — somar só a grade de produto perderia os R$ 30 em
    // silêncio, e o erro apareceria como crédito menor que o combinado.
    expect(gerado?.amountCents).toBe(13_000n)
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(13_000n)
  })

  it('com a flag DESLIGADA não nasce crédito, e isso não é erro', async () => {
    // `Dev_CriarFinCred` é escolha do operador. A peça que volta quebrada não
    // gera crédito, e transformar a flag em regra fixa daria dinheiro a quem já
    // foi ressarcido de outro jeito.
    const { abacaxi, funcionario, varianteAbacaxi, servicoAbacaxi } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const devolucao = await devolucaoDeTeste(
      abacaxi,
      cliente,
      false,
      varianteAbacaxi,
      servicoAbacaxi,
    )

    const gerado = await comoRuntime(abacaxi, (b) =>
      gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
    )

    // `null` e não `throw`: "não havia o que fazer" é diferente de "falhou".
    expect(gerado).toBeNull()
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(0n)
  })

  it('gerar DUAS vezes lança uma só — a idempotência é uma consulta ao razão', async () => {
    // A guarda foi provada VERMELHA antes do verde: sem o `jaGerado`, a segunda
    // chamada lança de novo e o saldo vira 26.000. Uma coluna `credit_generated`
    // em `sales_returns` resolveria o mesmo e criaria o par que diverge — flag
    // `true` sem lançamento, ou o contrário.
    const { abacaxi, funcionario, varianteAbacaxi, servicoAbacaxi } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const devolucao = await devolucaoDeTeste(
      abacaxi,
      cliente,
      true,
      varianteAbacaxi,
      servicoAbacaxi,
    )

    const primeiro = await comoRuntime(abacaxi, (b) =>
      gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
    )
    const segundo = await comoRuntime(abacaxi, (b) =>
      gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
    )

    expect(primeiro).not.toBeNull()
    expect(segundo).toBeNull()
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(13_000n)
    expect(await comoRuntime(abacaxi, (b) => extratoDeCredito(b, cliente))).toHaveLength(1)
  })

  it('devolução CANCELADA não gera crédito', async () => {
    // Dinheiro criado por um documento que declara não valer ficaria no razão
    // append-only, corrigível só por estorno.
    const { abacaxi, funcionario, varianteAbacaxi, servicoAbacaxi } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const devolucao = await devolucaoDeTeste(
      abacaxi,
      cliente,
      true,
      varianteAbacaxi,
      servicoAbacaxi,
    )
    await comEmpresa(banco.dono, abacaxi, (c) =>
      c.query(`UPDATE sales_returns SET status = 'cancelled' WHERE id = $1`, [devolucao]),
    )

    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
      ),
    )
    expect(erro.status).toBe(409)
  })
})

// --- 3. o consumo na venda ----------------------------------------------------

describe('3. abater crédito numa venda', () => {
  it('abate, aponta o pedido e devolve o rastro pronto para a borda', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const pedido = await pedidoDeTeste(abacaxi, cliente)
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 20_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    const abate = await comoRuntime(abacaxi, (b) =>
      abaterCreditoEmVenda(b, abacaxi, {
        pedidoId: pedido,
        valorCents: 8_000n,
        funcionarioId: funcionario,
      }),
    )

    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(12_000n)

    // O rastro é o que `auditar(req, …)` consome. Sem rota, é o que existe; com
    // rota, é o que a borda grava no `onSend`, dentro da transação do request.
    expect(abate.rastro.tabela).toBe('customer_credits')
    expect(abate.rastro.linhaId).toBe(abate.lancamento.id)
    // Verbo de DOMÍNIO: o derivado do método seria `create`, e "criou um
    // customer_credits" não é o que aconteceu.
    expect(abate.rastro.acao).toBe('credit-debit')
    expect(abate.rastro.detalhe).toMatchObject({ orderId: pedido, customerId: cliente })
    // IDENTIFICADORES e valor, nunca conteúdo de campo: `audit_log` é
    // append-only por GRANT, e o que entra ali não sai nem por pedido de
    // exclusão.
    expect(JSON.stringify(abate.rastro.detalhe)).not.toContain('Cliente de Teste')

    // E o lançamento aponta o documento — o extrato responde "de onde veio".
    const extrato = await comoRuntime(abacaxi, (b) => extratoDeCredito(b, cliente))
    const debito = extrato.find((l) => l.entryType === 'debit')
    expect(debito?.sourceType).toBe('sales_order')
    expect(debito?.sourceId).toBe(pedido)
  })

  it('o cliente sai do PEDIDO, não do argumento — o crédito de um não paga o outro', async () => {
    // O defeito que o banco NÃO pega: `customer_id` e `source_id` são colunas
    // independentes, e o vínculo polimórfico não tem FK que as case. Sem a
    // leitura do pedido, o crédito da dona Maria pagaria a venda do seu João e o
    // razão registraria tudo direitinho — valor certo, empresa certa, documento
    // certo, dono errado.
    const { abacaxi, funcionario } = banco.cenario
    const comCredito = await clienteNovo(abacaxi)
    const semCredito = await clienteNovo(abacaxi)
    const pedidoDoOutro = await pedidoDeTeste(abacaxi, semCredito)

    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: comCredito,
        valorCents: 50_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    // O pedido é do cliente SEM crédito: o abate tem de falhar por saldo, e não
    // achar o saldo do vizinho.
    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        abaterCreditoEmVenda(b, abacaxi, {
          pedidoId: pedidoDoOutro,
          valorCents: 1_000n,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(erro.status).toBe(409)
    // O crédito do outro está intacto.
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, comCredito))).toBe(50_000n)
  })

  it('pedido CONCLUÍDO aceita abatimento; só `cancelled` recusa', async () => {
    // A borda que a `0063` pagou no rebase dela: escrever `status !== 'active'`
    // bloquearia o caso NORMAL, que é abater crédito numa venda que está
    // fechando.
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const pedido = await pedidoDeTeste(abacaxi, cliente)
    await comEmpresa(banco.dono, abacaxi, (c) =>
      c.query(`UPDATE orders SET status = 'concluded' WHERE id = $1`, [pedido]),
    )
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 6_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    await comoRuntime(abacaxi, (b) =>
      abaterCreditoEmVenda(b, abacaxi, {
        pedidoId: pedido,
        valorCents: 6_000n,
        funcionarioId: funcionario,
      }),
    )
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(0n)
  })

  it('pedido CANCELADO recusa com 409, e o saldo não se mexe', async () => {
    const { abacaxi, funcionario } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const pedido = await pedidoDeTeste(abacaxi, cliente)
    await comEmpresa(banco.dono, abacaxi, (c) =>
      c.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [pedido]),
    )
    await comoRuntime(abacaxi, (b) =>
      lancarCredito(b, abacaxi, {
        clienteId: cliente,
        valorCents: 6_000n,
        origem: { tipo: 'manual' },
        funcionarioId: funcionario,
      }),
    )

    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        abaterCreditoEmVenda(b, abacaxi, {
          pedidoId: pedido,
          valorCents: 1_000n,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(erro.status).toBe(409)
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(6_000n)
  })

  it('pedido inexistente é 404, e não 409', async () => {
    // "Não existe" e "existe e não aceita" mandam o operador fazer coisas
    // diferentes. Responder 409 nos dois esconde o erro de digitação.
    const { abacaxi, funcionario } = banco.cenario
    const erro = await capturar(() =>
      comoRuntime(abacaxi, (b) =>
        abaterCreditoEmVenda(b, abacaxi, {
          pedidoId: '00000000-0000-0000-0000-000000000000',
          valorCents: 100n,
          funcionarioId: funcionario,
        }),
      ),
    )
    expect(erro.status).toBe(404)
  })

  it('o ciclo inteiro: devolver → crédito → abater na venda seguinte', async () => {
    // O DoD do trilho, ponta a ponta, com o caminho da flag LIGADA — que é o que
    // ele descreve, e não o único caminho.
    const { abacaxi, funcionario, varianteAbacaxi, servicoAbacaxi } = banco.cenario
    const cliente = await clienteNovo(abacaxi)
    const devolucao = await devolucaoDeTeste(
      abacaxi,
      cliente,
      true,
      varianteAbacaxi,
      servicoAbacaxi,
    )

    await comoRuntime(abacaxi, (b) =>
      gerarCreditoDaDevolucao(b, abacaxi, { devolucaoId: devolucao, funcionarioId: funcionario }),
    )
    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(13_000n)

    const novaVenda = await pedidoDeTeste(abacaxi, cliente)
    await comoRuntime(abacaxi, (b) =>
      abaterCreditoEmVenda(b, abacaxi, {
        pedidoId: novaVenda,
        valorCents: 13_000n,
        funcionarioId: funcionario,
      }),
    )

    expect(await comoRuntime(abacaxi, (b) => saldoDeCredito(b, cliente))).toBe(0n)
    // Duas linhas no extrato, e elas contam a história: de onde veio, para onde
    // foi. É a trilha que existe hoje, e ela é append-only por privilégio.
    const extrato = await comoRuntime(abacaxi, (b) => extratoDeCredito(b, cliente))
    expect(extrato.map((l) => l.sourceType).sort()).toEqual(['sales_order', 'sales_return'])
  })
})

// --- apoio --------------------------------------------------------------------

/**
 * Um cliente NOVO por caso.
 *
 * Reusar `parceiroAbacaxi` do cenário faria cada caso somar no saldo do
 * anterior, e a bateria passaria a medir a ORDEM dos testes — a falha apontaria
 * o caso inocente. É a armadilha que `pedidoDeTeste` da devolução já documenta,
 * e aqui ela é pior porque o razão é append-only: não há como limpar.
 */
async function clienteNovo(empresa: string): Promise<string> {
  const sufixo = proximoSufixo()
  const { rows } = await banco.dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_customer) VALUES ($1, true) RETURNING id`,
    [`Cliente de credito ${sufixo}`],
  )
  const id = rows[0]?.id as string
  await comEmpresa(banco.dono, empresa, (c) =>
    c.query('INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)', [
      empresa,
      id,
      `CRED${sufixo}`,
    ]),
  )
  return id
}

/**
 * O mesmo cadastro passa a ser cliente da OUTRA empresa — o caso do CNPJ comum.
 *
 * O `code` leva sufixo próprio: a única é `(tenant_id, code)`, e repetir o
 * código na segunda empresa é legítimo — mas **empresa ativa é a de menor
 * `code`**, e um código baixo demais aqui mudaria a primeira tela de quem roda
 * a bateria depois.
 */
async function vincularParceiro(empresa: string, parceiro: string): Promise<void> {
  await comEmpresa(banco.dono, empresa, (c) =>
    c.query(
      `INSERT INTO partner_tenant (tenant_id, partner_id, code)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [empresa, parceiro, `CRED${proximoSufixo()}`],
    ),
  )
}

/**
 * Sufixo único por chamada.
 *
 * Um contador de processo, e não o relógio: `hrtime` em duas chamadas seguidas
 * pode repetir sob carga, e o que se ganharia seria uma colisão de `code`
 * intermitente — o pior tipo de vermelho, porque some quando se olha.
 */
let contador = 0
function proximoSufixo(): string {
  contador += 1
  return String(contador).padStart(6, '0')
}

async function pedidoDeTeste(empresa: string, cliente: string): Promise<string> {
  return comEmpresa(banco.dono, empresa, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO orders (tenant_id, customer_id, customer_name, project_name)
       VALUES ($1, $2, 'Cliente de Teste', 'Obra do crédito') RETURNING id`,
      [empresa, cliente],
    )
    return rows[0]?.id as string
  })
}

/** Devolução de R$ 100 em produto + R$ 30 em serviço = R$ 130 de crédito. */
async function devolucaoDeTeste(
  empresa: string,
  cliente: string,
  criarCredito: boolean,
  variante: string,
  servico: string,
): Promise<string> {
  const gravada = await comoRuntime(empresa, (b) =>
    registrarDevolucao(b, empresa, {
      customerId: cliente,
      customerName: 'Cliente de Teste',
      createFinancialCredit: criarCredito,
      itens: [
        {
          variantId: variante,
          description: 'Luminária de teste',
          quantity: 2,
          unitPriceCents: 5_000,
        },
      ],
      servicos: [
        { serviceId: servico, description: 'Instalação', quantity: 1, unitPriceCents: 3_000 },
      ],
      desagio: null,
    }),
  )
  return gravada.id
}

/** Toda escrita passa pela identidade de RUNTIME — ver o cabeçalho. */
async function comoRuntime<T>(
  empresa: string,
  tarefa: (b: ReturnType<typeof bancoTipado>) => Promise<T>,
): Promise<T> {
  return comEmpresa(banco.runtime, empresa, (cliente) => tarefa(bancoTipado(cliente)))
}

async function capturar(tarefa: () => Promise<unknown>): Promise<ErroHttp> {
  try {
    await tarefa()
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('esperava recusa, e a chamada passou')
}
