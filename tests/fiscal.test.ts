/**
 * A resolução da regra fiscal contra Postgres, sob RLS — e a normalização de
 * NCM/CEST, que não precisa de banco mas mora aqui por ser a outra metade da
 * mesma porta de entrada.
 *
 * `tests/calculo-fiscal.test.ts` prova que a conta fecha; este arquivo prova que
 * a conta recebe a regra CERTA, e só a da empresa de quem pergunta.
 *
 * **Falsificado à mão** (2026-08-22): trocando `subirBanco('nenhuma')` por
 * `'rls-off'`, **4 dos 10 casos reprovam** — os quatro que passam por
 * `resolverRegra`. Os dois cenários gravam a MESMA chave de resolução com
 * alíquotas diferentes (18% e 12%), então sem o recorte a consulta acha as duas
 * e o `LIMIT 1` devolve uma ao acaso. É o defeito mais silencioso deste módulo
 * inteiro: não dá erro, não dá lista grande demais — dá imposto errado num
 * documento plausível, e só aparece na apuração do mês.
 *
 * Os 6 que continuam verdes são os de normalização, e é o esperado: eles não
 * tocam o banco. Bateria que ficasse INTEIRA vermelha sob sabotagem estaria
 * medindo o container, não o isolamento.
 *
 * **O que este arquivo NÃO prova**, e vale repetir onde alguém vá procurar:
 * que a regra cadastrada seja a regra fiscal correta. Isso é dos casos do
 * contador (pergunta #5 do hub, em aberto), e a issue #113 fica aberta até eles
 * entrarem. Todas as alíquotas abaixo são de mentira.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { calcularImpostosDoItem } from '../src/modules/fiscal/calculo.ts'
import { conferirTributacao, normalizar } from '../src/modules/fiscal/normalizacao.ts'
import { resolverRegra } from '../src/modules/fiscal/regra.ts'
import { type Banco, type CenarioFiscal, semearFiscal, subirBanco } from './apoio/banco.ts'

let banco: Banco
/** Semeado aqui, e nao no cenario base — ver `CenarioFiscal` em `apoio/banco.ts`. */
let fiscal: CenarioFiscal

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  fiscal = await semearFiscal(banco.dono, banco.cenario.abacaxi, banco.cenario.uva)
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** A chave do cenário: o NCM, o CFOP e a UF que `semearFiscal` gravou. */
function chaveDoCenario(sobrepor: Record<string, unknown> = {}) {
  return {
    ncm: '94051000',
    operationId: fiscal.operacaoFiscal,
    cfop: '5102',
    finalConsumer: true,
    uf: 'SP',
    em: '2026-08-22',
    ...sobrepor,
  }
}

describe('resolverRegra', () => {
  it('acha a regra da empresa que pergunta, com a alíquota dela', async () => {
    // O positivo primeiro. A mesma chave, em duas empresas, devolve DUAS
    // alíquotas — é o que `tax_rules` ser por empresa significa na prática.
    const daAbacaxi = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      resolverRegra(cliente, chaveDoCenario()),
    )
    const daUva = await comEmpresa(banco.runtime, banco.cenario.uva, (cliente) =>
      resolverRegra(cliente, chaveDoCenario()),
    )

    expect(daAbacaxi?.id).toBe(fiscal.regraAbacaxi)
    expect(daAbacaxi?.icmsRate).toBe(180_000)
    expect(daUva?.id).toBe(fiscal.regraUva)
    expect(daUva?.icmsRate).toBe(120_000)
  })

  it('a regra da outra empresa não é encontrada nem pelo id', async () => {
    // O RLS filtra LINHA, e a consulta de `resolverRegra` não tem `WHERE
    // tenant_id` nenhum — quem recorta é a política. Este caso mede isso pelo
    // caminho mais direto: as duas regras têm a MESMA chave de resolução, então
    // se o recorte falhasse, `LIMIT 1` devolveria uma das duas ao acaso.
    const vistas = await comEmpresa(banco.runtime, banco.cenario.abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>('SELECT id FROM tax_rules')
      return rows.map((r) => r.id)
    })

    expect(vistas).toEqual([fiscal.regraAbacaxi])
    expect(vistas).not.toContain(fiscal.regraUva)
  })

  it('chave que não casa devolve null, e null não é zero', async () => {
    // Resolução é EXATA — não há coringa e não há precedência. Cada peça da
    // chave é medida por si: trocar só o NCM, só o CFOP, só o consumidor final
    // ou só a UF tem de dar `null` nos quatro.
    //
    // E o ponto que o nome do caso carrega: `null` NÃO pode virar "imposto
    // zero". Zero é resposta fiscal legítima (isenção); se ela também fosse a
    // resposta de "não sei", um produto sem regra sairia com imposto zerado,
    // plausível e errado, sem ninguém acusar.
    const semRegra = async (sobrepor: Record<string, unknown>) =>
      comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
        resolverRegra(cliente, chaveDoCenario(sobrepor)),
      )

    expect(await semRegra({ ncm: '85131000' })).toBeNull()
    expect(await semRegra({ cfop: '6102' })).toBeNull()
    expect(await semRegra({ finalConsumer: false })).toBeNull()
    expect(await semRegra({ uf: 'RJ' })).toBeNull()
  })

  it('respeita a vigência nos dois lados', async () => {
    // A regra do cenário vale de 2026-01-01, sem fim. Perguntar por uma data
    // ANTERIOR não pode alcançá-la: alíquota tem vigência, e a Reforma torna
    // isso inescapável — a transição muda os números ano a ano até 2033. Um
    // recálculo de documento antigo tem de encontrar a regra que valia NAQUELE
    // dia, não a de hoje.
    const antes = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      resolverRegra(cliente, chaveDoCenario({ em: '2025-12-31' })),
    )
    const noPrimeiroDia = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      resolverRegra(cliente, chaveDoCenario({ em: '2026-01-01' })),
    )

    expect(antes).toBeNull()
    // O primeiro dia da vigência JÁ vale — `valid_from <= em`, e não `<`.
    expect(noPrimeiroDia?.id).toBe(fiscal.regraAbacaxi)
  })

  it('a regra que sai do banco alimenta o cálculo sem conversão à mão', async () => {
    // A costura entre os dois módulos: `resolverRegra` devolve exatamente o
    // formato que `calcularImpostosDoItem` consome. Se um dia alguém trocar o
    // nome de uma coluna e esquecer o mapeamento, o cálculo devolveria zero em
    // silêncio — `escalaDe` trata `undefined` como zero de propósito, e é essa
    // tolerância que este caso vigia.
    const regra = await comEmpresa(banco.runtime, banco.cenario.abacaxi, (cliente) =>
      resolverRegra(cliente, chaveDoCenario()),
    )
    if (!regra) throw new Error('a regra do cenário tem de existir')

    // R$ 100,00 a 18% (a alíquota de mentira da abacaxi) = R$ 18,00.
    expect(calcularImpostosDoItem(10_000n, regra).icmsCents).toBe(1_800n)
  })
})

describe('normalização de NCM e CEST', () => {
  it('tira a máscara com que o número é colado', () => {
    // A tela do legado mostra `0000.00.00`, e quem cadastra cola do site da
    // Receita ou de uma planilha do fornecedor. Guardar a pontuação faria
    // `01013000` e `0101.30.00` serem NCMs diferentes para a busca da regra.
    expect(normalizar('9405.10.00', 'ncm')).toBe('94051000')
    expect(normalizar('94051000', 'ncm')).toBe('94051000')
    expect(normalizar('28.038.00', 'cest')).toBe('2803800')
  })

  it('recusa comprimento errado em vez de aparar', () => {
    // Este é o caso que justifica o módulo. Um NCM de nove dígitos cortado para
    // oito vira OUTRO NCM, válido, de outra mercadoria — e a regra resolvida a
    // partir dele estaria certa para um produto que não é este. Aparar em
    // silêncio é o defeito; 400 é o comportamento.
    expect(normalizar('940510001', 'ncm')).toBeUndefined()
    expect(normalizar('9405100', 'ncm')).toBeUndefined()
    expect(normalizar('280380', 'cest')).toBeUndefined()
    expect(normalizar('9405100A', 'ncm')).toBeUndefined()
  })

  it('vazio e ausente são null — o caso comum, não a exceção', () => {
    // Produto sem NCM cadastrado existe. CEST só faz sentido em mercadoria
    // sujeita a ST, que é minoria. Exigir os dois transformaria o cadastro de
    // produto num formulário fiscal.
    expect(normalizar(null, 'ncm')).toBeNull()
    expect(normalizar(undefined, 'cest')).toBeNull()
    expect(normalizar('', 'ncm')).toBeNull()
    expect(normalizar('  ', 'ncm')).toBeNull()
  })

  it('junta os erros dos três campos num 400 só', () => {
    // `fields[]` existe para dizer TUDO de uma vez: quem colou os dois errados
    // corrige os dois na mesma ida. Reportar um por vez faz o operador descobrir
    // o segundo depois de consertar o primeiro.
    let capturado: unknown
    try {
      conferirTributacao({ origin: 9, ncm: '123', cest: '456' })
    } catch (erro) {
      capturado = erro
    }

    // `fields` viaja em `extensoes`, e não solto no erro: o serializador do
    // Fastify apaga em silêncio o que não está no `ProblemDetails`, e `fields[]`
    // é uma das duas extensões que o contrato declara.
    const erro = capturado as { status?: number; extensoes?: { fields?: Array<{ path: string }> } }
    expect(erro.status).toBe(400)
    expect((erro.extensoes?.fields ?? []).map((c) => c.path).sort()).toEqual([
      'cest',
      'ncm',
      'origin',
    ])
  })

  it('aceita a faixa 0 a 8 da origem e recusa fora dela', () => {
    // Tabela A da NT 2013.005 da Receita: enum FECHADO e público. Não é lookup
    // porque não é lista que o operador edite — quem a edita é a Receita.
    expect(conferirTributacao({ origin: 0, ncm: null, cest: null }).origin).toBe(0)
    expect(conferirTributacao({ origin: 8, ncm: null, cest: null }).origin).toBe(8)
    expect(() => conferirTributacao({ origin: -1 })).toThrow()
    expect(() => conferirTributacao({ origin: 9 })).toThrow()
    expect(() => conferirTributacao({ origin: 1.5 })).toThrow()
  })
})
