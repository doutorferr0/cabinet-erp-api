import { describe, expect, it } from 'vitest'
import {
  comDesconto,
  faltasDeFaturamentoMinimo,
  frasePorFaltar,
  type LinhaParaMinimo,
  type MinimosDoFornecedor,
} from '../src/modules/compras/faturamento-minimo.ts'

/**
 * O FATURAMENTO MÍNIMO — a regra que decide se uma ordem de compra pode existir.
 *
 * Sem Postgres e sem HTTP de propósito: a regra é aritmética sobre dados já
 * lidos, e um teste que subisse container para exercitá-la mediria o container.
 * O que ela tem de arriscado é a COMBINAÇÃO — geral, por grupo, e o que
 * "substitui" quer dizer quando os dois existem —, e combinação se mede por
 * tabela.
 *
 * O modo de falha desta regra é o SILÊNCIO em duas direções: recusar ordem
 * legítima (o comprador refaz o trabalho e não entende) e aprovar ordem que o
 * fornecedor vai recusar (a recusa chega dias depois, por telefone). Por isso
 * cada caso aqui afirma os dois lados do limite, e não só o vermelho.
 */

const SEM_GRUPO: LinhaParaMinimo['productGroupId'] = null
const LED = 'grupo-led'
const PERFIL = 'grupo-perfil'

function linha(totalCents: number, productGroupId: string | null = SEM_GRUPO): LinhaParaMinimo {
  return { totalCents, productGroupId }
}

function minimos(
  geralCents: number | null,
  porGrupo: Record<string, number> = {},
): MinimosDoFornecedor {
  return { geralCents, porGrupoCents: new Map(Object.entries(porGrupo)) }
}

describe('faturamento mínimo do fornecedor', () => {
  describe('o mínimo GERAL', () => {
    it('fornecedor sem mínimo não recusa ordem nenhuma — `null` não é zero', () => {
      // `null` e `0` são estados diferentes e o contrato diz isso por escrito:
      // nulo é "não impõe mínimo" e a conta nem roda; zero é mínimo declarado e
      // atendido por qualquer ordem. Tratá-los igual não muda o resultado AQUI —
      // muda no dia em que alguém quiser saber se o fornecedor tem regra.
      expect(faltasDeFaturamentoMinimo([linha(1)], 0, minimos(null))).toEqual([])
    })

    it('exatamente no mínimo PASSA — o limite é inclusivo', () => {
      // A borda é a metade do caso que mais aparece na operação: o comprador
      // monta a ordem mirando o número exato que o fornecedor pediu. Um `<=` no
      // lugar do `<` recusaria justamente a ordem bem montada.
      expect(faltasDeFaturamentoMinimo([linha(300_000)], 0, minimos(300_000))).toEqual([])
    })

    it('um centavo abaixo do mínimo RECUSA, e diz quanto falta', () => {
      const faltas = faltasDeFaturamentoMinimo([linha(299_999)], 0, minimos(300_000))
      expect(faltas).toEqual([
        { productGroupId: null, somaCents: 299_999, minimoCents: 300_000, faltamCents: 1 },
      ])
    })

    it('soma as linhas, inclusive as de grupo SEM mínimo próprio', () => {
      // O ponto de "substitui": só o grupo que o fornecedor singularizou sai da
      // conta geral. Linha de um grupo qualquer continua sendo mercadoria que
      // conta para o mínimo dele.
      const linhas = [linha(100_000), linha(120_000, LED), linha(80_000, PERFIL)]
      expect(faltasDeFaturamentoMinimo(linhas, 0, minimos(300_000))).toEqual([])
    })
  })

  describe('o DESCONTO entra na conta e o ACRÉSCIMO não', () => {
    it('o desconto geral derruba a ordem abaixo do mínimo', () => {
      // R$ 3.050 com 5% viram R$ 2.897,50 — abaixo dos R$ 3.000. É contra o que
      // o fornecedor RECEBE que o mínimo dele é medido, e conferir antes do
      // desconto aprovaria uma ordem que ele recusaria.
      //
      // 50_000 é 5% na escala do projeto (10000 = 1%), a mesma de orçamento e
      // pedido. A `0038` nasceu com escala própria e a `0057` a corrigiu.

      const faltas = faltasDeFaturamentoMinimo([linha(305_000)], 50_000, minimos(300_000))
      expect(faltas).toHaveLength(1)
      expect(faltas[0]?.somaCents).toBe(289_750)
      expect(faltas[0]?.faltamCents).toBe(10_250)
    })

    it('o desconto é aplicado por LINHA e arredondado uma vez cada', () => {
      // Duas linhas de 333 com 3% (30_000 na escala do projeto): 323 + 323 =
      // 646. Descontar na SOMA daria
      // `round(666 * 0.97)` = 646 também aqui — o caso existe para congelar QUAL
      // das duas contas é a nossa, porque elas divergem em outras entradas e a
      // tela vai ter de reproduzir esta.
      expect(comDesconto(333, 30_000)).toBe(323)
      const faltas = faltasDeFaturamentoMinimo([linha(333), linha(333)], 30_000, minimos(647))
      expect(faltas[0]?.somaCents).toBe(646)
    })

    it('desconto zero não mexe no valor', () => {
      expect(comDesconto(12_345, 0)).toBe(12_345)
    })

    it('desconto NEGATIVO devolve o total — a guarda é ela quem responde, não a conta', () => {
      // Percentual negativo não existe no banco (`CHECK`), e é por isso que o
      // caso importa: a guarda do topo é a única coisa entre um número negativo
      // que vaze de qualquer lugar e um ACRÉSCIMO silencioso de 5% no valor que
      // conta para o mínimo do fornecedor. Sem a guarda, `1_000_000 - (-50_000)`
      // é 105% e a ordem passa a atender um mínimo que não atende.
      expect(comDesconto(100_000, -50_000)).toBe(100_000)
    })

    // O ACRÉSCIMO não aparece na assinatura desta função, e é isso que este caso
    // afirma: ele não pode entrar por engano. `surchargeCents` é frete cobrado à
    // parte — deixá-lo completar o mínimo faria uma ordem de R$ 2.900 passar por
    // ter R$ 150 de frete, e o fornecedor recusaria o faturamento que este
    // servidor aprovou. A regra não recebe o campo; não há como somá-lo.
    it('não existe caminho para o acréscimo entrar — a regra não o recebe', () => {
      const faltas = faltasDeFaturamentoMinimo([linha(290_000)], 0, minimos(300_000))
      expect(faltas[0]?.somaCents).toBe(290_000)
    })
  })

  describe('o mínimo POR GRUPO substitui o geral', () => {
    it('grupo com mínimo próprio sai da conta geral', () => {
      // R$ 3.000 de LED e nada mais. Se o LED somasse contra o geral também, a
      // ordem passaria nas duas contas — e o fornecedor que exige R$ 3.000 de
      // LED **e** R$ 3.000 no geral estaria recebendo metade.
      const linhas = [linha(300_000, LED)]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(300_000, { [LED]: 300_000 }))
      expect(faltas).toEqual([])
    })

    it('O CASO QUE A REGRA EXISTE PARA PEGAR: R$ 3.000 de perfil não paga o LED', () => {
      // O exemplo literal do contrato. Somar tudo num total só deixaria esta
      // ordem passar: são R$ 3.000, e o mínimo é R$ 3.000. Mas nenhum centavo é
      // de LED, que é onde o fornecedor impôs a regra.
      const linhas = [linha(300_000, PERFIL)]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(null, { [LED]: 300_000 }))
      // Nenhuma falta de LED — não há linha de LED nesta ordem, e cobrar mínimo
      // de um grupo que a ordem não compra recusaria toda ordem do fornecedor.
      expect(faltas).toEqual([])

      // A prova do outro lado: COM uma linha de LED, o grupo passa a ser cobrado
      // pelo próprio mínimo, e os R$ 3.000 de perfil não o socorrem.
      const comLed = [linha(300_000, PERFIL), linha(50_000, LED)]
      const faltasComLed = faltasDeFaturamentoMinimo(comLed, 0, minimos(null, { [LED]: 300_000 }))
      expect(faltasComLed).toEqual([
        { productGroupId: LED, somaCents: 50_000, minimoCents: 300_000, faltamCents: 250_000 },
      ])
    })

    it('dois grupos com mínimo próprio são DUAS contas, e as duas faltam juntas', () => {
      // A recusa diz TODAS as contas, não a primeira: o comprador que corrige
      // uma de cada vez descobre a segunda depois de refazer o trabalho.
      const linhas = [linha(10_000, LED), linha(20_000, PERFIL)]
      const faltas = faltasDeFaturamentoMinimo(
        linhas,
        0,
        minimos(null, { [LED]: 100_000, [PERFIL]: 200_000 }),
      )
      expect(faltas).toHaveLength(2)
      expect(faltas.map((f) => f.productGroupId).sort()).toEqual([LED, PERFIL])
    })

    it('geral e grupo faltam ao mesmo tempo, e as duas aparecem', () => {
      const linhas = [linha(10_000, LED), linha(20_000)]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(100_000, { [LED]: 100_000 }))
      expect(faltas).toHaveLength(2)
      expect(faltas.find((f) => f.productGroupId === null)?.somaCents).toBe(20_000)
      expect(faltas.find((f) => f.productGroupId === LED)?.somaCents).toBe(10_000)
    })

    it('ordem SÓ de grupos com mínimo próprio não cai no mínimo geral contra zero', () => {
      // O caso que um `geral < minimo` sem guarda recusaria: a conta geral tem
      // soma zero porque não sobrou linha para ela, não porque a ordem é pequena.
      // Recusar aqui seria recusar uma ordem que atende tudo que o fornecedor
      // pediu — e a mensagem diria "faltam R$ 3.000 no total", que é falso.
      const linhas = [linha(300_000, LED)]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(300_000, { [LED]: 300_000 }))
      expect(faltas).toEqual([])
    })

    it('ordem SÓ de grupos SEM mínimo próprio CAI no geral, e a soma são elas', () => {
      // O espelho do caso acima, e a metade que faltava: aqui há grupo em toda
      // linha, mas nenhum deles é singularizado pelo fornecedor. Elas não têm
      // conta própria — logo a conta geral existe, e a soma dela é o valor
      // dessas linhas, não zero. Trocar o `ou` por `e` na busca por "sobrou
      // linha para o geral" faz o servidor concluir que não há conta geral e
      // APROVAR uma ordem de R$ 2.999,99 contra um mínimo de R$ 3.000.
      const linhas = [linha(150_000, 'grupo-sem-minimo'), linha(149_999, 'outro-sem-minimo')]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(300_000, { [LED]: 100_000 }))
      expect(faltas).toEqual([
        { productGroupId: null, somaCents: 299_999, minimoCents: 300_000, faltamCents: 1 },
      ])
    })

    it('linha SEM grupo nunca vira conta própria — soma no geral', () => {
      const linhas = [linha(50_000), linha(50_000)]
      const faltas = faltasDeFaturamentoMinimo(linhas, 0, minimos(100_000, { [LED]: 999_999 }))
      expect(faltas).toEqual([])
    })
  })

  describe('a frase do 409', () => {
    it('nomeia o grupo e diz quanto falta, em reais', () => {
      // O `detail` é a única parte acionável da resposta, e o mínimo é cadastro
      // do FORNECEDOR — a tela não tem como calcular isto sozinha.
      const faltas = faltasDeFaturamentoMinimo(
        [linha(10_000, LED), linha(20_000)],
        0,
        minimos(100_000, { [LED]: 100_000 }),
      )
      const frase = frasePorFaltar(faltas, (id) => (id === LED ? 'LED' : id))
      expect(frase).toContain('no grupo LED, faltam R$ 900,00')
      expect(frase).toContain('no total, faltam R$ 800,00')
      expect(frase).toContain(';')
    })

    it('centavos aparecem com vírgula, não com ponto', () => {
      const faltas = faltasDeFaturamentoMinimo([linha(299_999)], 0, minimos(300_000))
      expect(frasePorFaltar(faltas, () => '')).toBe(
        'no total, faltam R$ 0,01 para o mínimo de R$ 3000,00',
      )
    })
  })
})
