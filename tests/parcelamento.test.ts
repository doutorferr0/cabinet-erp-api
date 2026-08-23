/**
 * A REGRA do parcelamento, sem banco e sem servidor.
 *
 * Estes casos existem separados de `pagamento.test.ts` porque medem coisa
 * diferente: lá é o caminho HTTP inteiro (sessão, papel, RLS, gravação); aqui é a
 * aritmética, que é onde o dinheiro se perde. Um centavo errado não derruba
 * requisição nenhuma — ele grava um documento cujas parcelas não somam o que ele
 * cobra, e isso só aparece quando alguém confere o PDF.
 *
 * O invariante que quase todo caso confere é o mesmo: **a soma das parcelas é o
 * total, exatamente.**
 */

import { describe, expect, it } from 'vitest'
import { ErroHttp, TIPO } from '../src/core/http/problema.ts'
import {
  conferirCorpoDaCondicao,
  type ParcelaDaCondicao,
  POLITICA_PADRAO,
  resolverPlano,
  vencimento,
} from '../src/modules/pagamento/parcelamento.ts'

const EMISSAO = '2026-08-22'

/** `30/60/90` — três parcelas iguais, o caso que o legado chama pelo nome. */
function tresVezes(): ParcelaDaCondicao[] {
  return [
    { number: 1, daysAfterIssue: 30, percent: 333_333n, amountCents: null },
    { number: 2, daysAfterIssue: 60, percent: 333_333n, amountCents: null },
    { number: 3, daysAfterIssue: 90, percent: 333_334n, amountCents: null },
  ]
}

function aVista(): ParcelaDaCondicao[] {
  return [{ number: 1, daysAfterIssue: 0, percent: 1_000_000n, amountCents: null }]
}

function tipoDo(executar: () => unknown): string {
  try {
    executar()
  } catch (erro) {
    if (erro instanceof ErroHttp) return erro.tipo
    throw erro
  }
  throw new Error('esperava recusa, e nada foi lançado')
}

function erroDo(executar: () => unknown): ErroHttp {
  try {
    executar()
  } catch (erro) {
    if (erro instanceof ErroHttp) return erro
    throw erro
  }
  throw new Error('esperava recusa, e nada foi lançado')
}

/**
 * Os `path` do `fields[]`, na ordem em que a regra os empilhou.
 *
 * `fields[]` é uma das DUAS extensões que o contrato deixa passar no
 * problem+json (a outra é `existingPartnerId`), e é o que a tela usa para acender
 * o controle certo. Conferir só o TIPO do erro mede metade: um 400 que não diz
 * qual campo é um 400 que manda o operador procurar.
 */
function camposDo(executar: () => unknown): string[] {
  const fields = erroDo(executar).extensoes.fields as { path: string }[] | undefined
  return (fields ?? []).map((f) => f.path)
}

function statusDo(executar: () => unknown): number {
  try {
    executar()
  } catch (erro) {
    if (erro instanceof ErroHttp) return erro.status
    throw erro
  }
  throw new Error('esperava recusa, e nada foi lançado')
}

describe('1. o plano soma o total, sempre', () => {
  it('divisão exata: 3× sobre R$ 300 dá três de R$ 100', () => {
    const plano = resolverPlano(tresVezes(), 30_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.amountCents)).toEqual([10_000n, 10_000n, 10_000n])
  })

  it('divisão INEXATA: a sobra vai para a ÚLTIMA, e o total fecha', () => {
    // R$ 1.000,00 em 3 não fecha em centavo: 333,33 + 333,33 + 333,34.
    //
    // O total é R$ 1.000 e não R$ 100 porque a REGRA morde antes: R$ 100 em três
    // daria R$ 33,33 por parcela, abaixo do mínimo de R$ 50 da política padrão, e
    // o caso reprovaria por `parcela-abaixo-do-minimo` sem nunca medir a sobra.
    const plano = resolverPlano(tresVezes(), 100_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.amountCents)).toEqual([33_333n, 33_333n, 33_334n])
    expect(plano.reduce((t, p) => t + p.amountCents, 0n)).toBe(100_000n)
  })

  it('a sobra NÃO cai na primeira — é a última que difere', () => {
    const plano = resolverPlano(tresVezes(), 100_000n, EMISSAO, POLITICA_PADRAO)
    // Se alguém trocar para "primeira", este é o caso que reprova: a primeira
    // seria 33334 e a última 33333.
    expect(plano[0]?.amountCents).toBe(33_333n)
    expect(plano.at(-1)?.amountCents).toBe(33_334n)
  })

  it('a ordem da entrada não decide quem recebe a sobra', () => {
    // Entrada embaralhada: a `number` 3 vem primeiro. Sem o `sort` interno, ela
    // receberia a sobra e o documento sairia com a diferença na parcela errada.
    const embaralhada = [tresVezes()[2], tresVezes()[0], tresVezes()[1]] as ParcelaDaCondicao[]
    const plano = resolverPlano(embaralhada, 100_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.number)).toEqual([1, 2, 3])
    expect(plano.map((p) => p.amountCents)).toEqual([33_333n, 33_333n, 33_334n])
  })

  it('arredonda ao centavo mais próximo, como o mock do front — não trunca', () => {
    // 16,6667% de R$ 1.000 = 16.666,7 centavos. **Truncar daria 16666 e
    // arredondar dá 16667** — é o caso que separa as duas decisões, e o total foi
    // escolhido justamente porque nele elas divergem.
    //
    // Divergir do front aqui não produz erro nenhum: produz a tela mostrando um
    // número e o banco guardando outro, com a sobra caindo diferente na última.
    const seisIguais: ParcelaDaCondicao[] = Array.from({ length: 6 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * (i + 1),
      percent: i === 5 ? 166_665n : 166_667n,
      amountCents: null,
    }))
    const plano = resolverPlano(seisIguais, 100_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.slice(0, 5).map((p) => p.amountCents)).toEqual([
      16_667n,
      16_667n,
      16_667n,
      16_667n,
      16_667n,
    ])
    // E a última fecha a conta, custe o que custar.
    expect(plano.reduce((t, p) => t + p.amountCents, 0n)).toBe(100_000n)
  })

  it('valor FIXO: a entrada de R$ 500 sai como pediu, e o resto fecha', () => {
    const entradaMaisDuas: ParcelaDaCondicao[] = [
      { number: 1, daysAfterIssue: 0, percent: null, amountCents: 50_000n },
      { number: 2, daysAfterIssue: 30, percent: null, amountCents: 50_000n },
      { number: 3, daysAfterIssue: 60, percent: null, amountCents: 50_000n },
    ]
    const plano = resolverPlano(entradaMaisDuas, 150_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.amountCents)).toEqual([50_000n, 50_000n, 50_000n])
  })

  it('valor FIXO que não bate com o total: a última absorve a diferença', () => {
    const duasFixas: ParcelaDaCondicao[] = [
      { number: 1, daysAfterIssue: 0, percent: null, amountCents: 50_000n },
      { number: 2, daysAfterIssue: 30, percent: null, amountCents: 50_000n },
    ]
    // Total de R$ 1.200 com duas fixas de R$ 500: a última vira R$ 700.
    const plano = resolverPlano(duasFixas, 120_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.amountCents)).toEqual([50_000n, 70_000n])
    expect(plano.reduce((t, p) => t + p.amountCents, 0n)).toBe(120_000n)
  })

  it('total ALTO não perde centavo — o cálculo é inteiro, não double', () => {
    // R$ 90 milhões. `total * 1_000_000` passa de 2^53, e em `number` o produto
    // seria arredondado em silêncio: nenhuma exceção, só centavos errados.
    const total = 9_000_000_000n
    const plano = resolverPlano(tresVezes(), total, EMISSAO, POLITICA_PADRAO)
    expect(plano.reduce((t, p) => t + p.amountCents, 0n)).toBe(total)
  })
})

describe('2. as três recusas, e a ordem entre elas', () => {
  it('acima do teto → `parcelas-acima-do-teto`', () => {
    const sete: ParcelaDaCondicao[] = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * i,
      percent: null,
      amountCents: 10_000n,
    }))
    expect(tipoDo(() => resolverPlano(sete, 70_000n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.parcelasAcimaDoTeto,
    )
  })

  it('total abaixo do piso, com condição parcelada → `valor-nao-parcelavel`', () => {
    // R$ 90 < R$ 100 de `minTotalToInstallCents`.
    expect(tipoDo(() => resolverPlano(tresVezes(), 9_000n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.valorNaoParcelavel,
    )
  })

  it('parcela abaixo do mínimo → `parcela-abaixo-do-minimo`', () => {
    // R$ 240 em 3 dá R$ 80... que passa. R$ 120 em 3 dá R$ 40, abaixo de R$ 50.
    expect(tipoDo(() => resolverPlano(tresVezes(), 12_000n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.parcelaAbaixoDoMinimo,
    )
  })

  it('as três são 400, e não 409 — o contrato mudou isto contra a api#103', () => {
    const sete: ParcelaDaCondicao[] = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 0,
      percent: null,
      amountCents: 10_000n,
    }))
    expect(statusDo(() => resolverPlano(sete, 70_000n, EMISSAO, POLITICA_PADRAO))).toBe(400)
    expect(statusDo(() => resolverPlano(tresVezes(), 9_000n, EMISSAO, POLITICA_PADRAO))).toBe(400)
    expect(statusDo(() => resolverPlano(tresVezes(), 12_000n, EMISSAO, POLITICA_PADRAO))).toBe(400)
  })

  it('o TETO sai antes do piso — a ordem é observável quando os dois valem', () => {
    // Sete parcelas E total abaixo do piso: os dois estão violados, e a resposta
    // tem de ser sempre a mesma. Se a ordem inverter, este caso reprova.
    const sete: ParcelaDaCondicao[] = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 0,
      percent: null,
      amountCents: 100n,
    }))
    expect(tipoDo(() => resolverPlano(sete, 700n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.parcelasAcimaDoTeto,
    )
  })

  it('o piso sai antes do mínimo — idem', () => {
    // R$ 60 em 3: viola o piso (R$ 100) e violaria o mínimo (R$ 20 < R$ 50).
    expect(tipoDo(() => resolverPlano(tresVezes(), 6_000n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.valorNaoParcelavel,
    )
  })
})

describe('3. parcela ÚNICA não sofre piso nem mínimo', () => {
  it('à vista de R$ 20 passa, mesmo abaixo do piso de parcelamento', () => {
    // Este é o caso que uma implementação "mais rigorosa" quebraria: cobrar o
    // piso de parcelamento de uma condição de UMA parcela recusaria o pagamento
    // à vista, que é o mais comum que existe.
    const plano = resolverPlano(aVista(), 2_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano).toHaveLength(1)
    expect(plano[0]?.amountCents).toBe(2_000n)
  })

  it('à vista de R$ 10 passa, mesmo abaixo do mínimo de parcela', () => {
    const plano = resolverPlano(aVista(), 1_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano[0]?.amountCents).toBe(1_000n)
  })

  it('mas o TETO continua valendo com uma parcela só (teto 0 não existe)', () => {
    // `maxInstallments` mínimo é 1 — uma empresa que não parcela nada ainda tem o
    // pagamento à vista.
    const plano = resolverPlano(aVista(), 100_000n, EMISSAO, {
      ...POLITICA_PADRAO,
      maxInstallments: 1,
    })
    expect(plano).toHaveLength(1)
  })
})

describe('4. o vencimento é DIA, e a soma de dias não erra por fuso', () => {
  it('emissão + dias', () => {
    expect(vencimento('2026-08-22', 30)).toBe('2026-09-21')
    expect(vencimento('2026-08-22', 0)).toBe('2026-08-22')
  })

  it('atravessa o fim do mês e o ano', () => {
    expect(vencimento('2026-01-31', 1)).toBe('2026-02-01')
    expect(vencimento('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('ano bissexto', () => {
    expect(vencimento('2028-02-28', 1)).toBe('2028-02-29')
  })

  it('a emissão com instante completo é cortada no dia', () => {
    // O documento guarda `timestamptz` e a consulta o devolve como texto; o
    // vencimento não pode herdar hora nenhuma.
    expect(vencimento('2026-08-22T23:30:00.000Z', 30)).toBe('2026-09-21')
  })

  it('o plano carrega as datas das parcelas, em ordem', () => {
    const plano = resolverPlano(tresVezes(), 30_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.dueDate)).toEqual(['2026-09-21', '2026-10-21', '2026-11-20'])
  })
})

describe('5. o CADASTRO da condição recusa, e nomeia o campo', () => {
  const ok = {
    name: 'À vista',
    active: true,
    installments: [{ number: 1, daysAfterIssue: 0, percent: 1_000_000 }],
  }

  it('o caso bom passa e normaliza', () => {
    const { nome, ativo, parcelas } = conferirCorpoDaCondicao(ok, 6)
    expect(nome).toBe('À vista')
    expect(ativo).toBe(true)
    expect(parcelas[0]?.percent).toBe(1_000_000n)
    expect(parcelas[0]?.amountCents).toBeNull()
  })

  it('sem nome → `campos-invalidos` com o campo', () => {
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, name: '  ' }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('sem parcela nenhuma → 400', () => {
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: [] }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('acima do teto no CADASTRO → `parcelas-acima-do-teto`, não `campos-invalidos`', () => {
    // O corpo está certo; a empresa é que não parcela tanto. `fields[]` levaria a
    // tela ao controle errado.
    const sete = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * i,
      amountCents: 10_000,
    }))
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: sete }, 6))).toBe(
      TIPO.parcelasAcimaDoTeto,
    )
  })

  it('numeração com buraco → 400', () => {
    const comBuraco = [
      { number: 1, daysAfterIssue: 0, percent: 500_000 },
      { number: 4, daysAfterIssue: 30, percent: 500_000 },
    ]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: comBuraco }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('percentuais que não fecham 100% → 400', () => {
    const noventaENove = [
      { number: 1, daysAfterIssue: 0, percent: 500_000 },
      { number: 2, daysAfterIssue: 30, percent: 499_000 },
    ]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: noventaENove }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('os DOIS modos na mesma parcela → 400', () => {
    const ambos = [{ number: 1, daysAfterIssue: 0, percent: 1_000_000, amountCents: 5_000 }]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: ambos }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('NENHUM dos dois modos → 400 (e não "vale zero")', () => {
    const nenhum = [{ number: 1, daysAfterIssue: 0 }]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: nenhum }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('condição MISTA (percentual + fixo) → 400, e é dívida declarada', () => {
    const mista = [
      { number: 1, daysAfterIssue: 0, amountCents: 50_000 },
      { number: 2, daysAfterIssue: 30, percent: 1_000_000 },
    ]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: mista }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('dias negativos → 400', () => {
    const negativo = [{ number: 1, daysAfterIssue: -1, percent: 1_000_000 }]
    expect(tipoDo(() => conferirCorpoDaCondicao({ ...ok, installments: negativo }, 6))).toBe(
      TIPO.camposInvalidos,
    )
  })

  it('`active` ausente é 400, não `false` por omissão', () => {
    const { active: _, ...semAtivo } = ok
    expect(tipoDo(() => conferirCorpoDaCondicao(semAtivo, 6))).toBe(TIPO.camposInvalidos)
  })

  it('condição de valor FIXO não é obrigada a fechar 100%', () => {
    // A regra dos 100% é dos PERCENTUAIS. Fixas fecham contra o total na hora do
    // documento, e é a última que absorve a diferença.
    const fixas = [
      { number: 1, daysAfterIssue: 0, amountCents: 50_000 },
      { number: 2, daysAfterIssue: 30, amountCents: 50_000 },
    ]
    const { parcelas } = conferirCorpoDaCondicao({ ...ok, installments: fixas }, 6)
    expect(parcelas).toHaveLength(2)
    expect(parcelas[0]?.amountCents).toBe(50_000n)
    // `percent` NULO, e não `0n`. A parcela fixa que sai daqui com percentual
    // zero é indistinguível, no banco, de uma percentual mal cadastrada — e o
    // `CHECK` que exige exatamente um dos dois passaria, porque zero é um valor.
    expect(parcelas[0]?.percent).toBeNull()
  })
})

/**
 * 6. O QUE O 400 NOMEIA — `fields[]`, campo a campo.
 *
 * O grupo 5 prova que a recusa acontece e que a URN é a certa. Isto aqui é a
 * outra metade, e a mutação foi quem a apontou: 18 mutantes sobreviviam trocando
 * `path` por string vazia, esvaziando o objeto do erro ou apagando a mensagem —
 * todos com a bateria inteira VERDE, porque nenhum caso olhava dentro do
 * `fields[]`. Um 400 que não diz qual campo é um 400 que manda o operador
 * procurar; e o `fields[]` é justamente uma das duas extensões que o contrato
 * deixa passar no problem+json.
 *
 * As mensagens são conferidas por TRECHO, nunca inteiras: exigir o texto
 * completo transformaria correção de vírgula em bateria vermelha, e o que
 * importa é que a frase diga a COISA — o campo, o limite, o "exatamente um".
 */
describe('6. o 400 nomeia o campo, e a frase diz a coisa', () => {
  const ok = {
    name: 'À vista',
    active: true,
    installments: [{ number: 1, daysAfterIssue: 0, percent: 1_000_000 }],
  }

  it('sem nome → o campo é `name`, e é o ÚNICO', () => {
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, name: '  ' }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['name'])
    expect(fields[0]?.message).toContain('nome')
  })

  it('`name` ausente é o mesmo que vazio — não vira nome de verdade', () => {
    const { name: _, ...semNome } = ok
    expect(camposDo(() => conferirCorpoDaCondicao(semNome, 6))).toEqual(['name'])
  })

  it('`active` ausente → o campo é `active`', () => {
    const { active: _, ...semAtivo } = ok
    const erro = erroDo(() => conferirCorpoDaCondicao(semAtivo, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['active'])
    expect(fields[0]?.message).toContain('ativa')
  })

  it('`active: null` EXPLÍCITO é o mesmo 400 — nulo não é "false"', () => {
    // O contrato declara o campo como `["null", "boolean"]`: a chave vem, o valor
    // pode vir nulo. Tratar nulo como `false` gravaria condição DESATIVADA sem
    // ninguém ter pedido isso, e a tela não teria como saber — ela mandou o campo.
    expect(camposDo(() => conferirCorpoDaCondicao({ ...ok, active: null }, 6))).toEqual(['active'])
  })

  it('lista vazia → UM campo, `installments` — e não também "não fecha 100%"', () => {
    // Dois erros para a mesma ausência acendem dois controles na tela e fazem o
    // operador procurar um segundo problema que não existe. Sem parcela nenhuma
    // não há soma de percentual a conferir.
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: [] }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['installments'])
    expect(fields[0]?.message).toContain('ao menos uma parcela')
  })

  it('`installments` AUSENTE cai no mesmo campo que a lista vazia', () => {
    const { installments: _, ...semParcelas } = ok
    expect(camposDo(() => conferirCorpoDaCondicao(semParcelas, 6))).toEqual(['installments'])
  })

  it('numeração com buraco → `installments`, e a frase diz "1 a N"', () => {
    const comBuraco = [
      { number: 1, daysAfterIssue: 0, percent: 500_000 },
      { number: 4, daysAfterIssue: 30, percent: 500_000 },
    ]
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: comBuraco }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['installments'])
    expect(fields[0]?.message).toContain('1 a N')
  })

  it('numeração fora de ORDEM é válida — e o retorno sai ordenado', () => {
    // `2,1` é a mesma condição que `1,2`: a tela deixa arrastar as linhas. Quem
    // ordena é a conferência, e o resultado tem de sair em ordem porque a ÚLTIMA
    // parcela é a que recebe a sobra do arredondamento — e "última" só existe
    // depois de ordenar.
    const foraDeOrdem = [
      { number: 2, daysAfterIssue: 30, percent: 500_000 },
      { number: 1, daysAfterIssue: 0, percent: 500_000 },
    ]
    const { parcelas } = conferirCorpoDaCondicao({ ...ok, installments: foraDeOrdem }, 6)
    expect(parcelas.map((p) => p.number)).toEqual([1, 2])
    expect(parcelas.map((p) => p.daysAfterIssue)).toEqual([0, 30])
  })

  it('os DOIS modos → o campo aponta a PARCELA, com índice', () => {
    const ambos = [
      { number: 1, daysAfterIssue: 0, percent: 1_000_000 },
      { number: 2, daysAfterIssue: 30, percent: 1_000_000, amountCents: 5_000 },
    ]
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: ambos }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.some((f) => f.path === 'installments[1]')).toBe(true)
    expect(fields.find((f) => f.path === 'installments[1]')?.message).toContain('exatamente um')
  })

  it('dias negativos → o campo aponta o CAMPO da parcela', () => {
    const negativo = [{ number: 1, daysAfterIssue: -1, percent: 1_000_000 }]
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: negativo }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['installments[0].daysAfterIssue'])
    expect(fields[0]?.message).toContain('negativo')
  })

  it('dias AUSENTE é recusa, não "zero por omissão"', () => {
    // Parcela sem prazo não diz quando se paga, e assumir 0 gravaria "à vista"
    // num documento que o operador achava parcelado. A ausência cai no mesmo
    // campo que o número negativo de propósito.
    const semDias = [{ number: 1, percent: 1_000_000 }]
    expect(camposDo(() => conferirCorpoDaCondicao({ ...ok, installments: semDias }, 6))).toEqual([
      'installments[0].daysAfterIssue',
    ])
  })

  it('condição MISTA → `installments`, e a frase declara a dívida', () => {
    const mista = [
      { number: 1, daysAfterIssue: 0, amountCents: 50_000 },
      { number: 2, daysAfterIssue: 30, percent: 1_000_000 },
    ]
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: mista }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['installments'])
    expect(fields[0]?.message).toContain('não é suportada')
  })

  it('percentuais que não fecham → a frase diz 100%', () => {
    const noventaENove = [
      { number: 1, daysAfterIssue: 0, percent: 500_000 },
      { number: 2, daysAfterIssue: 30, percent: 499_000 },
    ]
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: noventaENove }, 6))
    const fields = erro.extensoes.fields as { path: string; message: string }[]
    expect(fields.map((f) => f.path)).toEqual(['installments'])
    expect(fields[0]?.message).toContain('100%')
  })

  it('o teto diz QUANTAS parcelas e QUAL o limite, e não usa `fields[]`', () => {
    const sete = Array.from({ length: 7 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * i,
      amountCents: 10_000,
    }))
    const erro = erroDo(() => conferirCorpoDaCondicao({ ...ok, installments: sete }, 6))
    expect(erro.message).toContain('7 parcelas')
    expect(erro.message).toContain('6')
    expect(erro.extensoes.fields).toBeUndefined()
  })

  it('e diz "1 parcela" no singular quando é uma só', () => {
    // Empresa que não parcela tem `maxInstallments` 1; teto 0 não existe, mas a
    // função monta a frase a partir do número que recebe, e "1 parcelas" é o tipo
    // de detalhe que chega ao cliente num PDF.
    const erro = erroDo(() => conferirCorpoDaCondicao(ok, 0))
    expect(erro.message).toContain('1 parcela ')
    expect(erro.tipo).toBe(TIPO.parcelasAcimaDoTeto)
  })

  it('as recusas do PLANO também dizem por quê, em texto', () => {
    expect(
      erroDo(() => resolverPlano(tresVezes(), 9_000n, EMISSAO, POLITICA_PADRAO)).message,
    ).toContain('mínimo para parcelar')
    expect(
      erroDo(() => resolverPlano(tresVezes(), 12_000n, EMISSAO, POLITICA_PADRAO)).message,
    ).toContain('abaixo do valor mínimo')
  })

  it('plano de condição VAZIA é defeito nosso — e ainda assim recusa, com frase', () => {
    // Não é caminho de usuário: o cadastro já recusa lista vazia. Mas um plano
    // vazio gravaria um documento cujo total ninguém deve, e "não é caminho de
    // usuário" é exatamente o tipo de guarda que some numa refatoração sem
    // ninguém notar.
    const erro = erroDo(() => resolverPlano([], 10_000n, EMISSAO, POLITICA_PADRAO))
    expect(erro.status).toBe(400)
    expect(erro.message).toContain('sem parcelas')
  })
})

/**
 * 7. AS BORDAS — onde o "exatamente igual" cai.
 *
 * Todo limite desta regra é INCLUSIVO, e nenhum caso do grupo 2 media isso: eles
 * provam que abaixo recusa, o que um `<=` no lugar do `<` satisfaz igualmente.
 * A diferença aparece só no valor exato — e é justamente onde o comprador mira
 * quando monta o pedido olhando o número que a empresa pediu.
 */
describe('7. os limites são inclusivos, e o menor do plano é o menor mesmo', () => {
  it('total EXATAMENTE no piso de parcelamento passa', () => {
    const metades: ParcelaDaCondicao[] = [
      { number: 1, daysAfterIssue: 0, percent: 500_000n, amountCents: null },
      { number: 2, daysAfterIssue: 30, percent: 500_000n, amountCents: null },
    ]
    const plano = resolverPlano(metades, 10_000n, EMISSAO, POLITICA_PADRAO)
    expect(plano.map((p) => p.amountCents)).toEqual([5_000n, 5_000n])
  })

  it('parcela EXATAMENTE no mínimo passa', () => {
    // Piso de parcelamento fora do caminho (R$ 0,01) para medir só o mínimo por
    // parcela: duas de R$ 50, que é o `minInstallmentCents` na bala.
    const metades: ParcelaDaCondicao[] = [
      { number: 1, daysAfterIssue: 0, percent: 500_000n, amountCents: null },
      { number: 2, daysAfterIssue: 30, percent: 500_000n, amountCents: null },
    ]
    const plano = resolverPlano(metades, 10_000n, EMISSAO, {
      ...POLITICA_PADRAO,
      minTotalToInstallCents: 1n,
    })
    expect(plano).toHaveLength(2)
  })

  it('cadastro com EXATAMENTE o teto de parcelas passa', () => {
    const seis = Array.from({ length: 6 }, (_, i) => ({
      number: i + 1,
      daysAfterIssue: 30 * i,
      amountCents: 10_000,
    }))
    const { parcelas } = conferirCorpoDaCondicao(
      { name: '6×', active: true, installments: seis },
      6,
    )
    expect(parcelas).toHaveLength(6)
  })

  it('a menor parcela do plano é procurada em TODAS — não na primeira nem na última', () => {
    // R$ 100 · R$ 1 · o resto. A do meio é a que fura o mínimo, e é a única que
    // fura: uma busca que olhasse só a ponta devolveria "tudo certo" e gravaria
    // uma parcela de um real num documento assinado.
    const meioPequeno: ParcelaDaCondicao[] = [
      { number: 1, daysAfterIssue: 0, percent: null, amountCents: 10_000n },
      { number: 2, daysAfterIssue: 30, percent: null, amountCents: 100n },
      { number: 3, daysAfterIssue: 60, percent: null, amountCents: 19_900n },
    ]
    expect(tipoDo(() => resolverPlano(meioPequeno, 30_000n, EMISSAO, POLITICA_PADRAO))).toBe(
      TIPO.parcelaAbaixoDoMinimo,
    )
  })

  it('`active: false` é FALSE de verdade, não "qualquer coisa vira ativo"', () => {
    const { ativo } = conferirCorpoDaCondicao(
      {
        name: 'Desativada',
        active: false,
        installments: [{ number: 1, daysAfterIssue: 0, percent: 1_000_000 }],
      },
      6,
    )
    expect(ativo).toBe(false)
  })

  it('`percent: null` EXPLÍCITO na parcela FIXA passa, e sai null', () => {
    // O outro lado do mesmo `null`, e o mais perigoso dos dois: uma conferência
    // que lesse `percent: null` como "tem percentual" acusaria condição MISTA
    // numa condição de valor fixo perfeitamente comum — a tela manda os dois
    // campos, e um deles é sempre nulo. E `BigInt(null)` é `0n`, que passaria no
    // `CHECK` de "exatamente um" pelo lado errado.
    const { parcelas } = conferirCorpoDaCondicao(
      {
        name: 'Entrada + 30',
        active: true,
        installments: [
          { number: 1, daysAfterIssue: 0, percent: null, amountCents: 50_000 },
          { number: 2, daysAfterIssue: 30, percent: null, amountCents: 50_000 },
        ],
      },
      6,
    )
    expect(parcelas).toHaveLength(2)
    expect(parcelas[0]?.percent).toBeNull()
    expect(parcelas[0]?.amountCents).toBe(50_000n)
  })

  it('`amountCents: null` EXPLÍCITO sai null, e não vira zero', () => {
    // O contrato declara os dois modos como anuláveis, então a tela manda `null`
    // no que não usou. `BigInt(null)` é `0n` — e uma parcela percentual que sai
    // daqui com valor fixo zero satisfaz o `CHECK` de "exatamente um" pelo lado
    // errado.
    const { parcelas } = conferirCorpoDaCondicao(
      {
        name: 'À vista',
        active: true,
        installments: [{ number: 1, daysAfterIssue: 0, percent: 1_000_000, amountCents: null }],
      },
      6,
    )
    expect(parcelas[0]?.amountCents).toBeNull()
    expect(parcelas[0]?.percent).toBe(1_000_000n)
  })
})
