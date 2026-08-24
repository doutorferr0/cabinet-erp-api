/**
 * A REGRA do parcelamento — sem banco, sem HTTP, sem `req`.
 *
 * Ela mora fora do handler pelo mesmo motivo de `lookups.ts`: é ela que carrega
 * o risco (dinheiro que não fecha, plano que não soma o total do documento), e
 * regra dentro de handler só é exercitável montando servidor por caso. Aqui
 * `tests/parcelamento.test.ts` bate direto, com aritmética de inteiro e nada mais.
 *
 * ## O que este arquivo decide, e o que ele NÃO decide
 *
 * Decide: como a condição vira PLANO (datas e centavos), em que ordem as três
 * recusas são medidas, e onde a sobra do arredondamento cai. Não decide quem
 * pode escrever (isso é a matriz da borda), nem se a condição existe (isso é
 * consulta), nem o `status` HTTP — os três erros já nascem como `ErroHttp` de
 * 400, porque o contrato os declara 400.
 *
 * ## Dinheiro é INTEIRO, e aqui ele é `bigint`
 *
 * Centavos em `number` aguentam até 2^53, o que é muito — mas o cálculo do
 * percentual multiplica ANTES de dividir (`total * percent`), e é a
 * multiplicação que estoura primeiro. Um documento de R$ 90 milhões
 * (`9_000_000_000` centavos) vezes `1_000_000` já passa de 2^53, e o resultado
 * seria arredondado em silêncio pelo ponto flutuante: nenhuma exceção, só
 * centavos errados num documento assinado. `bigint` não tem esse limite.
 *
 * A conversão para `number` acontece uma vez só, na borda do DTO, quando o valor
 * já é um total em centavos que cabe com folga.
 */

import { camposInvalidos, type ErroHttp, pedidoInvalido, TIPO } from '../../core/http/problema.ts'

/**
 * A escala de percentual do contrato: int com 4 casas implícitas, `1000000` =
 * 100%. É a MESMA de `quotes.discount_percent`, e não uma nova — os dois se
 * encontram no mesmo rodapé, e duas escalas ali seriam dois jeitos de calcular
 * no mesmo documento.
 */
export const PERCENTUAL_TOTAL = 1_000_000n

/**
 * A política PADRÃO — os três números do legado (`Paramentros`), que são os da
 * instalação da Vertz: parcela só acima de R$ 100, parcela mínima R$ 50, no
 * máximo 6×.
 *
 * **Ela é padrão de LEITURA, não constante de regra**, e a diferença é o que a
 * operação `GET /api/installment-policy` existe para fazer: empresa sem linha
 * gravada lê estes números, e não 404. "Não configurado" e "configurado com o
 * padrão" não são estados diferentes para quem parcela — o parcelamento acontece
 * com ou sem alguém ter aberto a tela de configuração, e um 404 aqui obrigaria
 * cada consumidor a inventar o seu próprio padrão.
 *
 * Empresa que grava a dela deixa de ver estes valores.
 */
export const POLITICA_PADRAO: Politica = {
  minTotalToInstallCents: 10_000n,
  minInstallmentCents: 5_000n,
  maxInstallments: 6,
}

export type Politica = {
  minTotalToInstallCents: bigint
  minInstallmentCents: bigint
  maxInstallments: number
}

/** Uma parcela da CONDIÇÃO — a regra, ainda sem documento a que se aplicar. */
export type ParcelaDaCondicao = {
  number: number
  daysAfterIssue: number
  /** Fatia do total na escala de `PERCENTUAL_TOTAL`. `null` quando é valor fixo. */
  percent: bigint | null
  /** Valor fixo em centavos. `null` quando é percentual. */
  amountCents: bigint | null
}

/** Uma parcela DO DOCUMENTO — o plano, já resolvido em data e centavos. */
export type ParcelaDoDocumento = {
  number: number
  /** `YYYY-MM-DD`. O contrato publica `format: date` — parcela vence no DIA. */
  dueDate: string
  amountCents: bigint
}

/**
 * A condição aplicada a UM total e UMA emissão.
 *
 * ## A ordem das três recusas é decisão, e é a do mock do front
 *
 * `teto → não-parcelável → mínimo`, e o teto sai ANTES de qualquer conta. Duas
 * razões: ele é o único que não depende do total (é propriedade da condição
 * sozinha), e ele é o único que também vale no CADASTRO — medir na mesma ordem
 * nos dois lugares é o que faz a mesma condição ser recusada pelo mesmo motivo
 * quando cadastrada e quando escolhida.
 *
 * O mínimo sai por ÚLTIMO porque é o único que precisa do plano já calculado:
 * ele não olha a condição, olha o resultado dela. É também o que explica por que
 * a mesma condição de 6× passa num orçamento de R$ 6.000 e falha num de R$ 240.
 *
 * **`minTotalToInstallCents` e `minInstallmentCents` só valem com mais de uma
 * parcela.** Uma condição de parcela única é "à vista com prazo", e cobrar dela
 * um piso de parcelamento recusaria o pagamento à vista de um documento de R$ 20
 * — que é o caso mais comum que existe.
 */
export function resolverPlano(
  parcelas: readonly ParcelaDaCondicao[],
  totalCents: bigint,
  emissao: string,
  politica: Politica,
): ParcelaDoDocumento[] {
  const quantas = parcelas.length
  if (quantas === 0) {
    // Não é caminho de usuário: a escrita da condição já recusa lista vazia, e o
    // banco não tem como guardar condição sem parcela e ainda assim satisfazer o
    // que o módulo grava. Chegar aqui seria defeito nosso, e um plano vazio
    // gravaria um documento cujo total ninguém deve.
    throw pedidoInvalido('Condição de pagamento sem parcelas.', TIPO.camposInvalidos)
  }

  if (quantas > politica.maxInstallments) throw acimaDoTeto(quantas, politica.maxInstallments)

  if (quantas > 1 && totalCents < politica.minTotalToInstallCents) {
    throw pedidoInvalido(
      'O total do documento não alcança o mínimo para parcelar.',
      TIPO.valorNaoParcelavel,
    )
  }

  // Em ordem de `number`, sempre: a ÚLTIMA recebe a sobra, e "última" só tem
  // sentido depois de ordenar. Sem isto, a ordem física da consulta decidiria
  // qual parcela fica diferente das outras.
  const ordenadas = [...parcelas].sort((a, b) => a.number - b.number)

  const plano: ParcelaDoDocumento[] = []
  let distribuido = 0n
  for (const [i, parcela] of ordenadas.entries()) {
    const ultima = i === quantas - 1
    const bruto = parcela.amountCents ?? percentualDe(totalCents, parcela.percent ?? 0n)
    // A sobra do arredondamento vai para a ÚLTIMA. É onde o legado a põe, e é a
    // única posição em que ela é conferível a olho contra o total impresso: N-1
    // parcelas iguais e uma diferente. Isto também é o que garante o invariante
    // que o contrato afirma — a soma das parcelas é `totalCents` EXATA —, e vale
    // igual para condição de valor FIXO cuja soma não bate com o total.
    const valor = ultima ? totalCents - distribuido : bruto
    distribuido += valor
    plano.push({
      number: parcela.number,
      dueDate: vencimento(emissao, parcela.daysAfterIssue),
      amountCents: valor,
    })
  }

  // Sobre o plano RESOLVIDO, nunca sobre a condição. Uma parcela de valor fixo
  // maior que o total faz a última virar zero ou negativa, e é aqui que isso é
  // pego — antes do `CHECK (amount_cents > 0)` do banco, que chegaria como 500.
  if (quantas > 1) {
    const menor = plano.reduce(
      (m, p) => (p.amountCents < m ? p.amountCents : m),
      plano[0]?.amountCents as bigint,
    )
    if (menor < politica.minInstallmentCents) {
      throw pedidoInvalido(
        'Alguma parcela ficaria abaixo do valor mínimo da empresa.',
        TIPO.parcelaAbaixoDoMinimo,
      )
    }
  }

  return plano
}

/**
 * `total × percent`, arredondando ao centavo mais próximo — e o `.5` sobe.
 *
 * **Isto tem de ser IGUAL ao mock do front, e não só "correto".** A divisão
 * inteira de `bigint` TRUNCA, e truncar é uma decisão diferente de arredondar:
 * com três parcelas de 16,6667% sobre R$ 100, truncar dá 16,66/16,66 e arredondar
 * dá 16,67/16,67 — um centavo de diferença em cada parcela do meio, e a sobra
 * caindo diferente na última. O front calcula com `Math.round`, e o mock dele
 * responde em dev e no site público.
 *
 * Divergência mock × servidor deste tamanho é o defeito que a web#295/#297 já
 * pagou uma vez: o sintoma não é erro, é a tela mostrando um número e o backend
 * gravando outro. `+ metade, depois divide` é round-half-up exato em inteiros, e
 * vale porque total e percent nunca são negativos aqui (os dois têm `CHECK`).
 */
function percentualDe(totalCents: bigint, percent: bigint): bigint {
  return (totalCents * percent + PERCENTUAL_TOTAL / 2n) / PERCENTUAL_TOTAL
}

/**
 * O teto, medido no CADASTRO da condição.
 *
 * Exportado porque a escrita da condição o mede antes de gravar, e a mesma
 * mensagem tem de sair dos dois lugares — teto que recusa com dois textos
 * diferentes faz o operador achar que são dois problemas.
 */
export function acimaDoTeto(quantas: number, teto: number): ErroHttp {
  return pedidoInvalido(
    `A condição tem ${quantas} ${quantas === 1 ? 'parcela' : 'parcelas'} e o limite da empresa é ${teto}.`,
    TIPO.parcelasAcimaDoTeto,
  )
}

/** O corpo de `PaymentTermWriteRequest`, como ele chega do contrato. */
export type CorpoDaCondicao = {
  name?: string | null
  active?: boolean | null
  installments?: readonly CorpoDeParcela[] | null
  /**
   * **Ausente CONSERVA, `[]` apaga** — a única assimetria deste corpo, e o
   * contrato a declara. Ela existe porque o campo nasce DEPOIS das telas que já
   * gravam condição: sem ela, a primeira tela antiga a salvar um nome apagaria
   * em silêncio os ajustes configurados na tela nova, com 200.
   *
   * `undefined` e `null` NÃO são a mesma coisa aqui, e é o único lugar do módulo
   * onde isso importa: `undefined` é "não mandei o campo", `null` é o cliente
   * dizendo `null` explicitamente — que o contrato não permite, e cai em 400.
   */
  groupAdjustments?: readonly CorpoDeAjuste[] | null
}

/** Uma linha de `PaymentTermGroupAdjustmentWriteRequest`. */
export type CorpoDeAjuste = {
  productGroupId?: string | null
  discountPercent?: number | null
  surchargePercent?: number | null
}

/**
 * Um ajuste da condição por GRUPO DE PRODUTO, já normalizado.
 *
 * Percentual é `bigint` pelo mesmo motivo das parcelas: ele multiplica o total
 * ANTES de dividir, e é a multiplicação que estoura primeiro.
 */
export type AjustePorGrupo = {
  productGroupId: string
  discountPercent: bigint
  surchargePercent: bigint
}

export type CorpoDeParcela = {
  number?: number | null
  daysAfterIssue?: number | null
  percent?: number | null
  amountCents?: number | null
}

/**
 * As recusas do CADASTRO da condição — todas 400, e nenhuma aparada em silêncio.
 *
 * Devolve as parcelas já normalizadas (ordenadas, com `bigint` no lugar de
 * `number`) porque validar e converter na mesma passada é o que impede o caso em
 * que a validação olha um valor e a gravação grava outro.
 *
 * **O TETO sai por `type` próprio e ANTES do resto**, e é a única recusa desta
 * função que não é erro de preenchimento: o corpo está certo, a empresa é que não
 * parcela tanto. `fields[]` o levaria ao controle errado — a grade inteira em vez
 * do aviso da tela.
 *
 * **Misturar percentual e valor fixo é 400, e é a única das quatro que é DÍVIDA e
 * não regra.** O legado permite (`Fpp_porc_valor` e `Fpp_PorcentagemDoTotal`
 * convivem na linha), mas a ordem de aplicação — se o fixo sai do total antes de
 * os percentuais incidirem, e o que acontece quando o fixo é maior que o total —
 * nunca foi decidida. Escolher aqui a fixaria no servidor para sempre; recusar
 * deixa a falta visível.
 */
export function conferirCorpoDaCondicao(
  corpo: CorpoDaCondicao,
  teto: number,
): {
  nome: string
  ativo: boolean
  parcelas: ParcelaDaCondicao[]
  /**
   * `undefined` quer dizer "o corpo não mandou o campo, conserve o que está
   * gravado". `[]` quer dizer "apague todos". Ver `CorpoDaCondicao`.
   */
  ajustes: AjustePorGrupo[] | undefined
} {
  const nome = (corpo.name ?? '').trim()
  const parcelas = corpo.installments ?? []

  // Antes de `fields[]`, e de propósito — ver o cabeçalho.
  if (parcelas.length > teto) throw acimaDoTeto(parcelas.length, teto)

  const erros: { path: string; message: string }[] = []
  if (!nome) erros.push({ path: 'name', message: 'Informe o nome da condição.' })
  // O contrato declara os obrigatórios como `["null", ...]`: chave presente, valor
  // anulável. Null aqui é 400 com o campo destacado, não o 500 da violação de
  // `NOT NULL` — mesma escolha de `conferirNomeEAtivo` nos lookups.
  if (corpo.active === null || corpo.active === undefined) {
    erros.push({ path: 'active', message: 'Informe se a condição está ativa.' })
  }
  if (parcelas.length === 0) {
    // Condição sem parcela não diz quando se paga. "À vista" é uma parcela com
    // `daysAfterIssue: 0` e `percent: 1000000` — isso é dado, não ausência dele.
    erros.push({ path: 'installments', message: 'A condição precisa de ao menos uma parcela.' })
  }

  const numeros = parcelas.map((p) => p.number ?? 0)
  const esperados = parcelas.map((_, i) => i + 1)
  if (parcelas.length > 0 && [...numeros].sort((a, b) => a - b).join() !== esperados.join()) {
    // A chave do legado é `(condição, número)`, e uma sequência `1,2,4` não tem
    // leitura única na hora de imprimir.
    erros.push({
      path: 'installments',
      message: 'As parcelas precisam ser numeradas de 1 a N, sem repetir e sem buraco.',
    })
  }

  for (const [i, parcela] of parcelas.entries()) {
    const temPercentual = parcela.percent !== null && parcela.percent !== undefined
    const temValor = parcela.amountCents !== null && parcela.amountCents !== undefined
    if (temPercentual === temValor) {
      // Os dois, ou nenhum. Nunca "vale o percentual e ignora o valor", que é a
      // aparadura silenciosa que faz o operador conferir a soma e não achar o erro.
      erros.push({
        path: `installments[${i}]`,
        message: 'Informe percentual OU valor fixo na parcela — exatamente um dos dois.',
      })
    }
    if ((parcela.daysAfterIssue ?? -1) < 0) {
      erros.push({
        path: `installments[${i}].daysAfterIssue`,
        message: 'Dias não pode ser negativo.',
      })
    }
  }

  const percentuais = parcelas.filter((p) => p.percent !== null && p.percent !== undefined)
  const fixas = parcelas.filter((p) => p.amountCents !== null && p.amountCents !== undefined)
  if (percentuais.length > 0 && fixas.length > 0) {
    erros.push({
      path: 'installments',
      message:
        'Condição mista (percentual e valor fixo) ainda não é suportada — a ordem de aplicação não foi decidida.',
    })
  } else if (parcelas.length > 0 && percentuais.length === parcelas.length) {
    const soma = percentuais.reduce((t, p) => t + BigInt(p.percent ?? 0), 0n)
    if (soma !== PERCENTUAL_TOTAL) {
      // Somar 99,99% e deixar o resto para o arredondamento do servidor põe
      // centavo órfão num documento assinado.
      erros.push({
        path: 'installments',
        message: 'A soma das parcelas precisa fechar exatamente 100%.',
      })
    }
  }

  const ajustes = conferirAjustes(corpo.groupAdjustments, erros)

  if (erros.length > 0) throw camposInvalidos(erros)

  return {
    ajustes,
    nome,
    ativo: corpo.active === true,
    parcelas: parcelas
      .map((p) => ({
        number: p.number as number,
        daysAfterIssue: p.daysAfterIssue as number,
        percent: p.percent === null || p.percent === undefined ? null : BigInt(p.percent),
        amountCents:
          p.amountCents === null || p.amountCents === undefined ? null : BigInt(p.amountCents),
      }))
      .sort((a, b) => a.number - b.number),
  }
}

/**
 * As recusas do AJUSTE POR GRUPO, e nenhuma delas apara em silêncio.
 *
 * Empilha em `erros` em vez de lançar, porque quem chama já está montando um
 * `fields[]`: a tela que recebe um erro por vez conserta um campo, salva, e
 * descobre o seguinte — e o operador conclui que o formulário está quebrado.
 *
 * **A recusa por grupo INEXISTENTE não está aqui, e é decisão.** Ela precisa do
 * banco (`catalog_lookups` com `kind = 'GRUPO_PRODUTO'`), e este arquivo é a
 * regra SEM banco — é o que o deixa exercitável com aritmética e nada mais. Quem
 * a faz é a FK da `0080`, e o módulo a traduz para 400 no lugar de 500.
 *
 * **Os dois lados maiores que zero é 400, e é DÍVIDA e não regra** — mesma
 * família da condição mista: não está decidido se o acréscimo incide antes ou
 * depois do desconto, nem sobre qual base. Dado real do legado não é recusado,
 * porque os três `UPDATE` em massa que preenchem `Forma_PagamentoGrupProd`
 * gravam sempre um dos dois zerado.
 */
function conferirAjustes(
  linhas: readonly CorpoDeAjuste[] | null | undefined,
  erros: { path: string; message: string }[],
): AjustePorGrupo[] | undefined {
  // `undefined` CONSERVA; `null` é o cliente afirmando ausência, que o contrato
  // não publica — e tratá-lo como `undefined` faria um corpo inválido apagar
  // nada em silêncio, que é justamente a aparadura que este módulo recusa.
  if (linhas === undefined) return undefined
  if (linhas === null) {
    erros.push({
      path: 'groupAdjustments',
      message: 'Para apagar os ajustes por grupo, mande uma lista vazia — não `null`.',
    })
    return undefined
  }

  const vistos = new Set<string>()
  for (const [i, linha] of linhas.entries()) {
    const grupo = (linha.productGroupId ?? '').trim()
    if (!grupo) {
      erros.push({
        path: `groupAdjustments[${i}].productGroupId`,
        message: 'Informe o grupo de produto.',
      })
    } else if (vistos.has(grupo)) {
      // A chave da linha é o grupo, como no legado (PK `(Fpg_codigo,
      // GrupoProduto_Codigo)`). Duas linhas do mesmo grupo não dizem qual ajuste
      // vale, e a segunda é a que sobra — é nela que a tela põe o foco.
      erros.push({
        path: `groupAdjustments[${i}].productGroupId`,
        message: 'Cada grupo de produto aparece uma vez só na condição.',
      })
    }
    vistos.add(grupo)

    const desconto = linha.discountPercent
    const acrescimo = linha.surchargePercent
    // Os dois são obrigatórios no contrato: "sem ajuste" é `0`, que é dado. Um
    // ausente aqui viraria zero por acidente, e o operador que digitou 5% e
    // esqueceu o outro campo receberia 200 com a linha gravada errada.
    if (desconto === null || desconto === undefined) {
      erros.push({
        path: `groupAdjustments[${i}].discountPercent`,
        message: 'Informe o desconto do grupo — sem desconto é 0.',
      })
    }
    if (acrescimo === null || acrescimo === undefined) {
      erros.push({
        path: `groupAdjustments[${i}].surchargePercent`,
        message: 'Informe o acréscimo do grupo — sem acréscimo é 0.',
      })
    }
    if (desconto === null || desconto === undefined) continue
    if (acrescimo === null || acrescimo === undefined) continue

    if (desconto < 0) {
      erros.push({
        path: `groupAdjustments[${i}].discountPercent`,
        message: 'Desconto não pode ser negativo — o acréscimo tem campo próprio.',
      })
    }
    if (acrescimo < 0) {
      erros.push({
        path: `groupAdjustments[${i}].surchargePercent`,
        message: 'Acréscimo não pode ser negativo — o desconto tem campo próprio.',
      })
    }
    // Teto SÓ no desconto: acima de 100% a linha do grupo valeria negativo. O
    // acréscimo não tem teto de propósito — dobrar o preço de um grupo é
    // estranho e é legítimo, e um teto inventado recusaria dado real do legado
    // no dia da importação.
    if (desconto > Number(PERCENTUAL_TOTAL)) {
      erros.push({
        path: `groupAdjustments[${i}].discountPercent`,
        message: 'Desconto não passa de 100%.',
      })
    }
    if (desconto > 0 && acrescimo > 0) {
      erros.push({
        path: `groupAdjustments[${i}]`,
        message:
          'Desconto e acréscimo no mesmo grupo ainda não é suportado — a ordem de aplicação não foi decidida.',
      })
    }
  }

  return linhas.map((linha) => ({
    productGroupId: (linha.productGroupId ?? '').trim(),
    discountPercent: BigInt(linha.discountPercent ?? 0),
    surchargePercent: BigInt(linha.surchargePercent ?? 0),
  }))
}

/**
 * `emissao` + dias, em DIA.
 *
 * `Date` do JS é o caminho fácil e é onde mora a armadilha: `new Date('2026-08-22')`
 * é meia-noite UTC, e somar dias perto do fim do mês em fuso negativo pode voltar
 * um dia. Aritmética de calendário sobre inteiros não tem fuso nenhum a errar —
 * e `Date.UTC` com hora 12 seria a outra saída, mas ela guarda um fuso escondido
 * dentro de uma conta que não precisa de nenhum.
 */
export function vencimento(emissao: string, dias: number): string {
  const [ano, mes, dia] = emissao.slice(0, 10).split('-').map(Number)
  // `Date.UTC` só como CALENDÁRIO: entra e sai em UTC, e nada aqui olha o fuso
  // local. O `+ dias` no campo do dia é o que o próprio construtor normaliza —
  // 31 de janeiro + 1 vira 1º de fevereiro sem tabela de meses.
  const base = new Date(Date.UTC(ano as number, (mes as number) - 1, (dia as number) + dias))
  return base.toISOString().slice(0, 10)
}
