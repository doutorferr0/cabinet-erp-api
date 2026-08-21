/**
 * A SEMENTE DE DEV COBRE TODOS OS KINDS — e por que isto é teste, não confiança.
 *
 * O par local nasce de `pnpm setup:dev`, e até 21/08 a semente cobria **quatro**
 * dos dez kinds de `catalog_lookups`. `MARCA`, `FABRICA`, `TIPO_PRODUTO`,
 * `CATEGORIA_CLIENTE`, `ORGAO_REGISTRO` e `CATEGORIA_PROFISSIONAL` abriam
 * vazios, e combo vazio **não tem cara de "falta semente": tem cara de tela
 * quebrada**. Quem media o par local perdia tempo procurando defeito no combo.
 *
 * ## Duas guardas, e elas medem coisas diferentes
 *
 * A primeira é do COMPILADOR e mora no próprio `semear-dev.ts`: `APOIOS` é
 * `Record<Kind, …>`, então kind novo em `KINDS` **não compila** até ganhar
 * semente. Falsificada à mão: acrescentar um kind ao vocabulário produz
 * `TS2741: Property 'X' is missing`.
 *
 * A segunda é este arquivo, e existe porque `Record` garante a CHAVE, não o
 * conteúdo: `MARCA: []` compila e semeia nada — que é o defeito de volta, com
 * um tipo por cima dizendo que está tudo certo.
 *
 * Não sobe banco de propósito: o que se mede é a TABELA de semeadura, não o
 * `INSERT`. Testcontainers aqui só tornaria o caso lento e mais frágil sem medir
 * uma asserção a mais.
 */

import { describe, expect, it } from 'vitest'
import { APOIOS_SEMEADOS } from '../src/core/db/semear-dev.ts'
import { KINDS } from '../src/modules/catalogo/lookups.ts'

describe('semente de dev — listas de apoio', () => {
  it('todo kind do vocabulário tem ao menos um item', () => {
    const semeados = new Set(APOIOS_SEMEADOS.map(([kind]) => kind))
    const vazios = KINDS.filter((kind) => !semeados.has(kind))
    expect(
      vazios,
      'kind sem semente abre combo vazio no par local, e vazio parece tela quebrada',
    ).toEqual([])
  })

  it('a leitura acha a tabela inteira (a guarda se guarda)', () => {
    // Piso: se `APOIOS` mudar de forma e o achatamento parar de casar, ele
    // devolve lista vazia e o caso acima passa a percorrer nada — verde para
    // sempre. É o defeito que `procedencia.test.ts` já pagou uma vez.
    expect(APOIOS_SEMEADOS.length).toBeGreaterThanOrEqual(KINDS.length)
    expect(new Set(APOIOS_SEMEADOS.map(([kind]) => kind)).size).toBe(KINDS.length)
  })

  it('`code` não repete DENTRO do mesmo kind — é o que a idempotência usa', () => {
    // A semeadura procura por `(kind, code)` antes de inserir. Dois itens com o
    // mesmo par fariam o segundo ser pulado em silêncio, e o combo abriria com
    // um item a menos do que a tabela diz ter — sem erro em lugar nenhum.
    const vistos = new Map<string, string[]>()
    for (const [kind, code] of APOIOS_SEMEADOS) {
      const doKind = vistos.get(kind) ?? []
      doKind.push(code)
      vistos.set(kind, doKind)
    }
    for (const [kind, codes] of vistos) {
      expect(new Set(codes).size, `\`code\` repetido em ${kind}: ${codes.join(', ')}`).toBe(
        codes.length,
      )
    }
  })

  it('nenhum nome em branco — é o rótulo que o combo mostra', () => {
    const mudos = APOIOS_SEMEADOS.filter(([, , nome]) => nome.trim() === '')
    expect(mudos).toEqual([])
  })
})
