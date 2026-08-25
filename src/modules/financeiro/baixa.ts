/**
 * A BAIXA — individual, parcial e em lote.
 *
 * Três invariantes moram aqui, e duas delas moram no BANCO porque código não as
 * segura sozinho:
 *
 * 1. **Não se amortiza mais do que se deve.** O `UPDATE` é condicional e
 *    incremental (`settled_cents = settled_cents + $n WHERE ... <= amount_cents`),
 *    e é ele que trava a linha. Ler o saldo, decidir em JavaScript e escrever
 *    depois deixaria duas baixas simultâneas passarem pela mesma conferência —
 *    o modo de falhar mais caro do módulo, porque o excesso só aparece na
 *    conciliação. Zero linhas afetadas É a recusa; não há caminho em que ela
 *    escape.
 * 2. **O status da parcela não é escrito por ninguém.** É coluna GERADA na
 *    `0071`. Um caminho que esqueça de atualizá-lo não existe.
 * 3. **A baixa é append-only por GRANT.** Corrigir é estornar — linha nova —, e o
 *    estorno entra quando o contrato o declarar. `UPDATE`/`DELETE` em
 *    `financial_settlements` nem estão concedidos ao papel de runtime.
 *
 * **Juros, multa e desconto não amortizam principal.** `amount_cents` é o que sai
 * do saldo da parcela; os três encargos entram em colunas próprias e a soma vira
 * `paid_cents`, gerada. Somar juros ao principal faria uma parcela de R$ 100 paga
 * com R$ 110 (R$ 10 de juros) aparecer como quitada por R$ 110 — e o próximo
 * relatório de recebimentos mediria receita onde havia encargo.
 */

import type { PoolClient } from 'pg'
import { type Poder, poderPermite } from '../../core/auth/permissoes.ts'
import { camposInvalidos, proibido, TIPO } from '../../core/http/problema.ts'
import type { Destino } from '../tesouraria/destino.ts'
import { exigirPeriodoAberto } from '../tesouraria/fechamento.ts'
import { conferirContaAtiva, lancarMovimento } from '../tesouraria/movimento.ts'

/**
 * Os opcionais carregam `| undefined` explícito por causa de
 * `exactOptionalPropertyTypes`: sem ele, repassar um campo ausente de um objeto
 * para outro não compila, e o módulo inteiro é feito disso.
 */
export type Encargos = {
  readonly interestCents?: number | undefined
  readonly fineCents?: number | undefined
  readonly discountCents?: number | undefined
}

export type PedidoDeBaixa = {
  readonly installmentId: string
  /** Quanto do PRINCIPAL amortizar. Menor que o saldo = baixa parcial. */
  readonly amountCents: number
  readonly paymentModeId: string
  /**
   * **Onde o dinheiro entrou ou de onde saiu — e ele é OBRIGATÓRIO.**
   *
   * A api#112 registrou este elo como aberto por dois trilhos: o G6 fez a baixa
   * gravar `payment_mode_id`, o MODO, e saber que foi PIX não diz em qual conta
   * o dinheiro entrou — é a conta que o extrato e a conciliação leem. O contrato
   * fechou o elo tornando o destino obrigatório na ESCRITA, sem coluna nova:
   * quem carrega a conta é o `cash_movement` que esta função grava junto.
   *
   * Opcional, ele reabriria o buraco pela porta mais trafegada — a baixa que
   * "ainda não sabe" a conta seria gravada e nunca mais alguém voltaria nela.
   */
  readonly destino: Destino
  /** `YYYY-MM-DD`. Sem valor, é o dia do BANCO (`CURRENT_DATE`). */
  readonly settledOn?: string | undefined
  readonly notes?: string | null | undefined
  /** Só a baixa em lote preenche — todas as linhas de uma operação partilham o id. */
  readonly batchId?: string | null | undefined
  /** Quem deu a baixa. Nunca vem do corpo: sai da sessão. */
  readonly employeeId?: string | null | undefined
} & Encargos

export type BaixaRegistrada = {
  readonly id: string
  readonly installmentId: string
  readonly amountCents: number
  readonly paidCents: number
  /** Quanto ainda falta nesta parcela depois desta baixa. Zero = quitada. */
  readonly remainingCents: number
  readonly installmentSettled: boolean
  /** A data com que a baixa entrou — resolvida aqui quando o corpo a omite. */
  readonly settledOn: string
  /** A linha de extrato que esta baixa produziu. Uma por baixa, sempre. */
  readonly movementId: string
  /** A alçada usada, quando esta baixa abateu menos que o saldo. */
  readonly excecao: QuitacaoAMenor | null
}

/** O que a leitura de alçada precisa saber da parcela e do título dela. */
type ParcelaParaBaixa = {
  readonly saldo: number
  readonly direction: 'payable' | 'receivable'
  readonly tituloCancelado: boolean
  readonly titleNumber: string
  readonly partnerName: string
  readonly sequence: number
  readonly costCenterId: string | null
}

/**
 * O que a recusa significa — o chamador é quem decide qual status HTTP é cada
 * uma.
 *
 * **`saldo-insuficiente` virou DUAS**, e a separação é o contrato: a tela faz
 * coisas diferentes com elas. `parcela-ja-quitada` diz "esta conta já foi paga",
 * e a ação é tirar a linha da seleção; `valor-acima-do-saldo` diz "confira o
 * valor", e a ação é corrigir o campo. Um motivo só para as duas mandava o
 * operador ler a frase para descobrir qual era — que é exatamente o que o
 * vocabulário de URN existe para não exigir.
 */
export type MotivoDaRecusa =
  | 'parcela-inexistente'
  | 'parcela-ja-quitada'
  | 'valor-acima-do-saldo'
  | 'modo-nao-quita'
  | 'titulo-cancelado'

export class BaixaRecusada extends Error {
  // Campo declarado e atribuído no corpo, e não `parameter property`: Node 24
  // executa TypeScript apagando os tipos, e `erasableSyntaxOnly` proíbe a
  // sintaxe que precisa ser TRANSFORMADA em vez de apagada.
  readonly motivo: MotivoDaRecusa

  constructor(motivo: MotivoDaRecusa, mensagem: string) {
    super(mensagem)
    this.name = 'BaixaRecusada'
    this.motivo = motivo
  }
}

/**
 * Uma baixa. Parcial é o caso normal, não a exceção.
 *
 * A transação já está aberta e a empresa declarada — quem chama é a borda, e o
 * `ROLLBACK` dela desfaz baixa e amortização juntas.
 */
export async function baixar(
  cliente: PoolClient,
  empresaId: string,
  pedido: PedidoDeBaixa,
  poder: Poder | null = null,
): Promise<BaixaRegistrada> {
  if (!Number.isInteger(pedido.amountCents) || pedido.amountCents <= 0) {
    throw camposInvalidos([
      { path: 'amountCents', message: 'o valor da baixa é inteiro positivo, em centavos' },
    ])
  }

  await conferirModo(cliente, pedido.paymentModeId)

  // A LEITURA que decide a ALÇADA, e ela não substitui o `UPDATE` condicional
  // lá embaixo — some com ele e a corrida volta. O que ela decide é outra
  // pergunta, que o `UPDATE` não sabe responder: **este valor é uma quitação a
  // MENOR?** Isso depende de comparar o pedido com o saldo, e a resposta muda o
  // status (403, não 409) e o interlocutor (quem pede, não o que se pede).
  //
  // Se o saldo mudar entre esta leitura e a escrita, o pior caso é a alçada ser
  // exigida (ou dispensada) por um centavo — e o dinheiro continua protegido
  // pelo `WHERE` do `UPDATE`, que é quem nunca deixa amortizar além do devido.
  const parcelaAntes = await lerParcela(cliente, pedido.installmentId)
  if (parcelaAntes === undefined) {
    throw new BaixaRecusada(
      'parcela-inexistente',
      `parcela ${pedido.installmentId} não existe nesta empresa`,
    )
  }
  if (parcelaAntes.tituloCancelado) {
    throw new BaixaRecusada('titulo-cancelado', 'o título desta parcela está cancelado')
  }
  if (parcelaAntes.saldo <= 0) {
    throw new BaixaRecusada('parcela-ja-quitada', 'esta parcela já está quitada')
  }
  if (pedido.amountCents > parcelaAntes.saldo) {
    throw new BaixaRecusada(
      'valor-acima-do-saldo',
      `a parcela tem saldo de ${parcelaAntes.saldo} centavos e a baixa pede ${pedido.amountCents}`,
    )
  }
  const excecao = exigirAlcadaParaQuitarAMenor(poder, pedido.amountCents, parcelaAntes.saldo)

  // A conta tem de existir, ser desta empresa e estar ATIVA; e a data não pode
  // cair em período já conferido. As duas ANTES da primeira escrita — quem chama
  // pode capturar a recusa para responder 409, e capturar dentro da transação
  // faria o `comEmpresa` commitar o que já tivesse passado.
  const settledOn = pedido.settledOn ?? (await hojeNoBanco(cliente))
  await conferirContaAtiva(cliente, pedido.destino)
  await exigirPeriodoAberto(cliente, pedido.destino, settledOn)

  // **A conferência e a escrita são o MESMO comando.** O `WHERE` carrega as DUAS
  // regras — o saldo e o título vivo —, e `RETURNING` traz o estado depois: não
  // há janela entre decidir e gravar. `status` é coluna gerada e já vem
  // recalculada.
  //
  // O `EXISTS` do título cancelado mora AQUI e não numa consulta anterior pelo
  // mesmo motivo do saldo: entre ler e escrever cabe um cancelamento, e o
  // dinheiro entraria num documento anulado. Foi um caminho MORTO na primeira
  // escrita deste módulo — `explicarRecusa` já sabia dizer `titulo-cancelado` e
  // o `UPDATE` deixava passar, então a recusa existia só no texto.
  const { rows } = await cliente.query<{
    amount_cents: string
    settled_cents: string
    status: string
    title_id: string
  }>(
    `UPDATE financial_installments i
        SET settled_cents = i.settled_cents + $2,
            updated_at = now()
      WHERE i.id = $1
        AND i.settled_cents + $2 <= i.amount_cents
        AND EXISTS (SELECT 1 FROM financial_titles t
                     WHERE t.tenant_id = i.tenant_id
                       AND t.id = i.title_id
                       AND t.status <> 'cancelled')
      RETURNING i.amount_cents, i.settled_cents, i.status, i.title_id`,
    [pedido.installmentId, pedido.amountCents],
  )

  const parcela = rows[0]
  if (parcela === undefined) throw await explicarRecusa(cliente, pedido)

  const baixa = await cliente.query<{ id: string; paid_cents: string }>(
    `INSERT INTO financial_settlements
       (tenant_id, installment_id, settled_on, amount_cents,
        interest_cents, fine_cents, discount_cents, payment_mode_id, batch_id, notes)
     VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, paid_cents`,
    [
      empresaId,
      pedido.installmentId,
      settledOn,
      pedido.amountCents,
      pedido.interestCents ?? 0,
      pedido.fineCents ?? 0,
      pedido.discountCents ?? 0,
      pedido.paymentModeId,
      pedido.batchId ?? null,
      pedido.notes ?? null,
    ],
  )
  const registro = baixa.rows[0]
  if (registro === undefined) throw new Error('INSERT da baixa não devolveu linha')

  // **O DINHEIRO APARECE NO EXTRATO AQUI, na mesma transação.**
  //
  // O valor do movimento é `paid_cents` — principal MAIS juros e multa, MENOS
  // desconto —, e não `amount_cents`. É a diferença entre o que a dívida
  // amortizou e o que a conta bancária viu: quem paga R$ 100 de principal com
  // R$ 10 de juros teve R$ 110 saindo do banco, e um extrato que mostrasse 100
  // não fecharia com o do banco na conciliação, que é a única coisa que se pede
  // dele.
  //
  // O sentido sai da DIREÇÃO do título, não do corpo: `payable` é dinheiro
  // saindo (`out`), `receivable` é entrando (`in`). Deixar isso ao cliente seria
  // deixá-lo declarar que pagar uma conta aumenta o caixa.
  //
  // O CENTRO DE CUSTO é herdado do título, e a conta contábil NÃO — e a
  // assimetria não é escolha, é a dívida da `0065` aparecendo onde ela morde.
  //
  // As duas colunas se chamam igual nas duas tabelas e apontam para lugares
  // DIFERENTES: `financial_titles.chart_account_id` referencia
  // `chart_of_accounts` (`0070`, por empresa, em árvore), e
  // `cash_movements.chart_account_id` referencia `catalog_lookups` (kind
  // `PLANO_CONTA`, lista plana da organização). Copiar de uma para a outra
  // recusa na chave estrangeira — medido, `23503`. `cost_center_id` aponta
  // `cost_centers` nos DOIS lados, e por isso viaja.
  //
  // A `0065` declara essa dívida por escrito e nomeia o conserto: migração
  // POSTERIOR à `0070` repontando a coluna do movimento e removendo o kind. No
  // dia em que ela entrar, a conta contábil passa a ser herdada por esta mesma
  // linha — até lá, o rateio contábil do extrato vem do lançamento manual, e o
  // da baixa fica no título.
  const movimento = await lancarMovimento(cliente, empresaId, {
    destino: pedido.destino,
    direction: parcelaAntes.direction === 'payable' ? 'out' : 'in',
    amountCents: Number(registro.paid_cents),
    occurredOn: settledOn,
    description: descricaoDoMovimento(parcelaAntes),
    origem: { tipo: 'settlement', documento: registro.id },
    costCenterId: parcelaAntes.costCenterId,
    employeeId: pedido.employeeId ?? null,
  })

  await atualizarStatusDoTitulo(cliente, parcela.title_id)

  const restante = Number(parcela.amount_cents) - Number(parcela.settled_cents)
  return {
    id: registro.id,
    installmentId: pedido.installmentId,
    amountCents: pedido.amountCents,
    paidCents: Number(registro.paid_cents),
    remainingCents: restante,
    installmentSettled: parcela.status === 'settled',
    settledOn,
    movementId: movimento.id,
    excecao,
  }
}

/**
 * A frase que o operador lê no extrato.
 *
 * Número do título e ordinal da parcela, porque é assim que ele procura: "a 3ª
 * do 1042". O nome do parceiro entra junto porque o extrato é lido sem o
 * documento na mão — e sem ele a linha vira "pagamento", que não distingue nada.
 */
function descricaoDoMovimento(parcela: ParcelaParaBaixa): string {
  const lado = parcela.direction === 'payable' ? 'Pagamento' : 'Recebimento'
  return `${lado} ${parcela.titleNumber}/${parcela.sequence} — ${parcela.partnerName}`.slice(0, 200)
}

/**
 * A ALÇADA da quitação a MENOR — a permissão especial nº 45 do legado.
 *
 * `PERMITIR QUITAÇÃO COM VALOR A MENOS QUE O VALOR DO VENCIMENTO`
 * (`config/sisopcoes_especial.csv`). Abater menos que o saldo é decisão
 * comercial — o desconto que se fecha no balcão —, e o contrato a trata como o
 * teto de desconto da venda: **403, porque a recusa depende de QUEM pede.** O
 * mesmo corpo, byte por byte, grava para um papel e não grava para outro.
 *
 * **A assimetria com `valor-acima-do-saldo` é a decisão que vale ler:** pagar
 * mais do que se deve não tem alçada nenhuma que libere, e por isso é 409. Não é
 * escolha de ninguém — é erro de digitação ou baixa duplicada, e um papel que
 * pudesse confirmá-lo transformaria o engano de um em prejuízo do outro.
 *
 * `poder` é `null` fora do domínio e sem empresa ativa — casos em que a borda já
 * respondeu antes. Se um deles chegar aqui assim mesmo, a resposta é recusar:
 * exceção comercial concedida por ausência de dado é o modo de falhar que este
 * desenho existe para não ter.
 */
export function exigirAlcadaParaQuitarAMenor(
  poder: Poder | null,
  amountCents: number,
  saldo: number,
  campo = 'amountCents',
): QuitacaoAMenor | null {
  if (amountCents >= saldo) return null
  if (poder !== null && poderPermite(poder, 'financeiro:quitacao-a-menor')) {
    // **Concedida, ela vira RASTRO.** Devolver o override em vez de um `void` é
    // o que permite ao handler registrar por que a baixa foi permitida — o
    // mesmo desenho de `orcamento/especiais.ts`. Exceção permitida e não
    // auditada é indistinguível de regra que não existe.
    return {
      permissao: 'financeiro:quitacao-a-menor',
      campo,
      pedido: `${amountCents} centavos`,
      limite: `${saldo} centavos (saldo da parcela)`,
    }
  }
  // A frase nomeia o CAMPO e a PERMISSÃO, como a da venda: sem o campo a tela
  // sabe que recusou e não sabe qual controle destravar; sem a permissão, quem
  // for pedir autorização não sabe o que pedir.
  throw proibido(
    `O papel \`${poder?.papel ?? 'sem papel'}\` não pode quitar a menor: ` +
      `\`${campo}\` abate ${amountCents} centavos e o saldo da parcela é ${saldo} ` +
      `(\`financeiro:quitacao-a-menor\`).`,
    TIPO.papelInsuficiente,
  )
}

/**
 * Uma exceção CONCEDIDA, na forma que o `audit_log` guarda.
 *
 * Mesmos campos de `Override` em `orcamento/especiais.ts`, e é de propósito: a
 * pergunta que se faz do log é a mesma nos dois módulos ("quem furou o quê, de
 * quanto"), e duas formas para a mesma pergunta obrigariam quem consulta a
 * conhecer o módulo antes de perguntar.
 */
export type QuitacaoAMenor = {
  readonly permissao: 'financeiro:quitacao-a-menor'
  readonly campo: string
  readonly pedido: string
  readonly limite: string
}

/**
 * Uma linha do lote. `amountCents` ausente = **o saldo integral da parcela**, que
 * é o caso normal: quem quita em lote está marcando um pacote de contas como
 * pagas de uma vez.
 *
 * Presente e MENOR que o saldo, ele é quitação a menor e pede a alçada — a mesma
 * regra da baixa avulsa, aplicada item a item. É o contrato: "quando QUALQUER
 * item do lote abate menos que o saldo da sua parcela".
 */
export type ItemDoLote = {
  readonly installmentId: string
  readonly amountCents?: number | null | undefined
} & Encargos

export type PedidoDeLote = {
  readonly itens: readonly ItemDoLote[]
  readonly paymentModeId: string
  readonly destino: Destino
  readonly settledOn?: string | undefined
  readonly notes?: string | null | undefined
  readonly employeeId?: string | null | undefined
} & Encargos

export type LoteRegistrado = {
  readonly batchId: string
  readonly baixas: readonly BaixaRegistrada[]
  readonly totalCents: number
}

/**
 * Quitação em LOTE: cada parcela pelo SALDO INTEGRAL, todas com o mesmo
 * `batch_id`.
 *
 * **Lote não faz baixa parcial.** Quem quita em lote está marcando um pacote de
 * contas como pagas de uma vez — escolher quanto pagar de cada uma é a tela
 * individual. Cada linha é baixada pelo que resta nela.
 *
 * **Tudo ou nada, e ele NÃO se apoia no `ROLLBACK`.** Toda conferência — o modo
 * e o saldo de cada parcela — acontece ANTES da primeira escrita. A tentação é
 * deixar o loop estourar e confiar que a transação desfaz, e isso é frágil por um
 * motivo medido: quem chama pode capturar a recusa para responder 409, e capturar
 * DENTRO da transação faz o `comEmpresa` COMMITAR as baixas que já passaram — o
 * lote quita metade e reporta erro, que é o pior estado possível num módulo de
 * dinheiro. Validando antes, não existe estado intermediário para preservar.
 *
 * O `ROLLBACK` continua sendo a rede para o que só o banco pode recusar: duas
 * quitações simultâneas da mesma parcela, onde a segunda descobre no `UPDATE`
 * que o saldo mudou depois da conferência.
 *
 * Os encargos, quando informados, valem para CADA parcela do lote. É o que a
 * tela de quitação em lote do legado faz com a multa do dia.
 */
export async function baixarEmLote(
  cliente: PoolClient,
  empresaId: string,
  pedido: PedidoDeLote,
  poder: Poder | null = null,
): Promise<LoteRegistrado> {
  if (pedido.itens.length === 0) {
    throw camposInvalidos([{ path: 'items', message: 'o lote não tem parcela nenhuma' }])
  }
  // **Parcela repetida na mesma requisição é 400, e não duas baixas.** A segunda
  // ocorrência quitaria o que a primeira acabou de quitar — quase sempre um
  // duplo clique na grade de seleção —, e o efeito seria uma delas recusar por
  // saldo e derrubar o lote inteiro. Recusar aqui diz o que aconteceu; recusar
  // lá diria "valor acima do saldo" sobre uma parcela que estava aberta quando o
  // operador a marcou.
  const repetida = primeiraRepetida(pedido.itens.map((i) => i.installmentId))
  if (repetida !== null) {
    throw camposInvalidos([
      { path: 'items', message: `a parcela ${repetida} aparece mais de uma vez no lote` },
    ])
  }

  const { rows } = await cliente.query<{ id: string }>('SELECT gen_random_uuid() AS id')
  const batchId = rows[0]?.id
  if (batchId === undefined) throw new Error('não foi possível gerar o id do lote')

  // --- conferência COMPLETA, antes de escrever qualquer coisa ---
  //
  // O destino e o período são conferidos UMA vez para o lote inteiro: as N
  // baixas partilham conta e data, então N conferências dariam a mesma resposta
  // N vezes — e a primeira já derruba tudo.
  await conferirModo(cliente, pedido.paymentModeId)
  const settledOn = pedido.settledOn ?? (await hojeNoBanco(cliente))
  await conferirContaAtiva(cliente, pedido.destino)
  await exigirPeriodoAberto(cliente, pedido.destino, settledOn)

  const saldos = await lerSaldos(
    cliente,
    pedido.itens.map((i) => i.installmentId),
  )
  const aQuitar: Array<{ item: ItemDoLote; amountCents: number }> = []

  for (const item of pedido.itens) {
    const saldo = saldos.get(item.installmentId)
    if (saldo === undefined) {
      throw new BaixaRecusada(
        'parcela-inexistente',
        `parcela ${item.installmentId} não existe nesta empresa`,
      )
    }
    if (saldo <= 0) {
      throw new BaixaRecusada('parcela-ja-quitada', `parcela ${item.installmentId} já está quitada`)
    }
    const valor = item.amountCents ?? saldo
    if (valor > saldo) {
      throw new BaixaRecusada(
        'valor-acima-do-saldo',
        `parcela ${item.installmentId} tem saldo de ${saldo} centavos e o lote pede ${valor}`,
      )
    }
    // A alçada é conferida AQUI, na fase de conferência, e não dentro de
    // `baixar` — para que um lote com dez linhas onde só a sétima é a menor
    // recuse ANTES de gravar as seis primeiras. Dentro, o 403 chegaria com meia
    // escrita feita e dependendo do `ROLLBACK` de quem chamou.
    exigirAlcadaParaQuitarAMenor(poder, valor, saldo, `items.${aQuitar.length}.amountCents`)
    aQuitar.push({ item, amountCents: valor })
  }

  // --- só agora, escrita ---
  const baixas: BaixaRegistrada[] = []
  for (const { item, amountCents } of aQuitar) {
    baixas.push(
      await baixar(
        cliente,
        empresaId,
        {
          installmentId: item.installmentId,
          amountCents,
          paymentModeId: pedido.paymentModeId,
          destino: pedido.destino,
          settledOn,
          notes: pedido.notes,
          batchId,
          employeeId: pedido.employeeId ?? null,
          // Os encargos do ITEM vencem os do lote quando informados: a multa do
          // dia costuma ser a mesma para todas, mas juros por atraso não são —
          // cada parcela venceu num dia.
          interestCents: item.interestCents ?? pedido.interestCents,
          fineCents: item.fineCents ?? pedido.fineCents,
          discountCents: item.discountCents ?? pedido.discountCents,
        },
        poder,
      ),
    )
  }

  return {
    batchId,
    baixas,
    totalCents: baixas.reduce((soma, b) => soma + b.paidCents, 0),
  }
}

function primeiraRepetida(ids: readonly string[]): string | null {
  const vistos = new Set<string>()
  for (const id of ids) {
    if (vistos.has(id)) return id
    vistos.add(id)
  }
  return null
}

/**
 * O modo tem de existir, estar ativo e SERVIR para quitar.
 *
 * **Divergência declarada do legado:** lá o `mdo_codigo not in (1000, 1001)`
 * aparece só na quitação em LOTE — a tela individual aceita os pseudo-modos. Aqui
 * a regra vale nos dois caminhos, porque um modo que não representa dinheiro
 * andando não representa dinheiro andando em caminho nenhum; a exceção do legado
 * é a porta pela qual o lançamento interno vira recebimento no relatório.
 */
async function conferirModo(cliente: PoolClient, modoId: string): Promise<void> {
  const { rows } = await cliente.query<{ usable_in_settlement: boolean; active: boolean }>(
    'SELECT usable_in_settlement, active FROM payment_modes WHERE id = $1',
    [modoId],
  )
  const modo = rows[0]
  if (modo === undefined) {
    throw new BaixaRecusada(
      'modo-nao-quita',
      `modo de pagamento ${modoId} não existe nesta empresa`,
    )
  }
  if (!modo.usable_in_settlement || !modo.active) {
    throw new BaixaRecusada(
      'modo-nao-quita',
      `modo de pagamento ${modoId} não serve para quitar (inativo ou de uso interno)`,
    )
  }
}

/**
 * A parcela com o que a ALÇADA e o MOVIMENTO precisam saber — saldo, direção do
 * título, classificação e a identificação que vai virar a frase do extrato.
 *
 * Uma consulta só para as três perguntas: sem ela seriam três idas ao banco por
 * baixa, e o lote as multiplicaria pelo número de linhas.
 */
async function lerParcela(
  cliente: PoolClient,
  installmentId: string,
): Promise<ParcelaParaBaixa | undefined> {
  const { rows } = await cliente.query<{
    saldo: string
    direction: 'payable' | 'receivable'
    title_status: string
    number: string
    partner_name: string
    sequence: number
    cost_center_id: string | null
  }>(
    `SELECT (i.amount_cents - i.settled_cents) AS saldo,
            t.direction, t.status AS title_status, t.number, t.partner_name,
            i.sequence, t.cost_center_id
       FROM financial_installments i
       JOIN financial_titles t ON t.tenant_id = i.tenant_id AND t.id = i.title_id
      WHERE i.id = $1`,
    [installmentId],
  )
  const linha = rows[0]
  if (linha === undefined) return undefined
  return {
    saldo: Number(linha.saldo),
    direction: linha.direction,
    tituloCancelado: linha.title_status === 'cancelled',
    titleNumber: String(linha.number),
    partnerName: linha.partner_name,
    sequence: linha.sequence,
    costCenterId: linha.cost_center_id,
  }
}

/**
 * O dia do BANCO, e não o do processo.
 *
 * `new Date()` no Node daria o dia do container, que pode estar em outro fuso —
 * e a comparação com `closed_through` do fechamento é sobre o dia de caixa. Duas
 * fontes de "hoje" fariam a mesma baixa cair dentro ou fora do período conforme
 * onde o servidor roda, que é exatamente o que a `0065` recusou ao guardar
 * `date` em vez de `timestamptz`.
 */
async function hojeNoBanco(cliente: PoolClient): Promise<string> {
  const { rows } = await cliente.query<{ hoje: string }>('SELECT CURRENT_DATE::text AS hoje')
  const hoje = rows[0]?.hoje
  if (hoje === undefined) throw new Error('o banco não devolveu CURRENT_DATE')
  return hoje
}

/**
 * O `UPDATE` não pegou linha — e agora isso quase sempre é CORRIDA.
 *
 * As três causas antigas (parcela inexistente, título cancelado, saldo) já foram
 * conferidas por `lerParcela` antes da escrita, porque a alçada precisava do
 * saldo de qualquer jeito. O que sobra para esta função é o caso que só o banco
 * vê: alguém quitou a mesma parcela entre a leitura e o `UPDATE`, ou cancelou o
 * título nesse intervalo. Ela continua distinguindo os motivos porque o status
 * HTTP difere — e porque uma corrida diagnosticada como "não existe" mandaria o
 * operador procurar um id que está lá.
 */
async function explicarRecusa(cliente: PoolClient, pedido: PedidoDeBaixa): Promise<BaixaRecusada> {
  const parcela = await lerParcela(cliente, pedido.installmentId)
  if (parcela === undefined) {
    return new BaixaRecusada(
      'parcela-inexistente',
      `parcela ${pedido.installmentId} não existe nesta empresa`,
    )
  }
  if (parcela.tituloCancelado) {
    return new BaixaRecusada('titulo-cancelado', 'o título desta parcela está cancelado')
  }
  if (parcela.saldo <= 0) {
    return new BaixaRecusada('parcela-ja-quitada', 'esta parcela já está quitada')
  }
  return new BaixaRecusada(
    'valor-acima-do-saldo',
    `a parcela tem saldo de ${parcela.saldo} centavos e a baixa pede ${pedido.amountCents}`,
  )
}

/**
 * Título fica `settled` quando NENHUMA parcela dele continua aberta — e volta a
 * `open` se deixar de ser verdade.
 *
 * O `WHERE status = 'open'`/`'settled'` evita reescrever a linha quando nada
 * mudou, e o `cancelled` fica de fora dos dois: título cancelado não muda de
 * estado por causa de parcela.
 */
async function atualizarStatusDoTitulo(cliente: PoolClient, tituloId: string): Promise<void> {
  await cliente.query(
    `UPDATE financial_titles t
        SET status = CASE
              WHEN EXISTS (SELECT 1 FROM financial_installments i
                            WHERE i.tenant_id = t.tenant_id AND i.title_id = t.id
                              AND i.status = 'open')
              THEN 'open' ELSE 'settled' END,
            updated_at = now()
      WHERE t.id = $1
        AND t.status <> 'cancelled'`,
    [tituloId],
  )
}

async function lerSaldos(
  cliente: PoolClient,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await cliente.query<{ id: string; saldo: string }>(
    `SELECT id, (amount_cents - settled_cents) AS saldo
       FROM financial_installments
      WHERE id = ANY($1::uuid[])`,
    [[...ids]],
  )
  return new Map(rows.map((linha) => [linha.id, Number(linha.saldo)]))
}
