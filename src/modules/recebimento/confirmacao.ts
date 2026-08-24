/**
 * As duas TRANSIÇÕES do recebimento: conferir e lançar.
 *
 * `draft` → `checked` → `posted`. A primeira é uma decisão sobre o PAPEL (a
 * conferência acabou, e o que divergiu tem motivo escrito); a segunda é a que
 * mexe no mundo físico — cada linha vira entrada no kardex, com
 * `source_type = 'purchase'` apontando para este documento (`0035`).
 *
 * ## Por que a regra da divergência mora aqui e não num CHECK
 *
 * "Divergiu, então tem de ter motivo" parece invariante de tabela e não é.
 * Durante a conferência a grade passa por todos os estados intermediários: a
 * linha nasce com recebido zero e vai subindo enquanto alguém conta a caixa, e
 * nesse intervalo divergir sem motivo é o estado NORMAL. Um CHECK recusaria a
 * digitação. A regra é da TRANSIÇÃO, e é por isso que ela mora onde a transição
 * mora. Ver o bloco correspondente na `0047`.
 *
 * ## Divergência NÃO bloqueia o lançamento
 *
 * Chegaram 8 das 10 pedidas, com motivo declarado: lança 8. Recusar o
 * lançamento faria a mercadoria que ESTÁ no galpão não existir no sistema — e o
 * estoque parar de descrever a realidade é exatamente o defeito que o kardex
 * existe para não ter. A divergência fica registrada na linha; ela é a pergunta
 * do comprador para o fornecedor, não uma trava do almoxarifado.
 *
 * ## A ordem em que as linhas são lançadas, e por que ela não é a da grade
 *
 * O lançamento pega travas: cada linha faz UPSERT em `stock_balances` da sua
 * variante. Duas transações que tocam as MESMAS variantes em ordens DIFERENTES
 * se enroscam — a primeira segura a peça A e espera a B, a segunda segura a B e
 * espera a A, e o Postgres mata uma delas com `deadlock detected`. `line_number`
 * é a ordem em que o operador digitou, e dois operadores digitam em ordens
 * diferentes, então ela é justamente a ordem que NÃO serve.
 *
 * Lançar em ordem de `variant_id` dá a toda transação a MESMA ordem global de
 * travas, e transações que competem passam a serializar em vez de se enroscarem.
 * É a mesma razão pela qual a sequência DENTRO de um movimento é fixa
 * (`lancamento.ts`), um degrau acima: lá é a ordem entre TABELAS, aqui é a ordem
 * entre LINHAS.
 */

import { eq, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { type BancoTipado, bancoTipado, esquema } from '../../core/db/tipado.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
} from '../../core/http/problema.ts'
import { type LinhaDeMovimento, lancarMovimento } from '../estoque/lancamento.ts'
import {
  type ContaAPagarDoRecebimento,
  gerarContaAPagarDoRecebimento,
} from '../financeiro/titulos.ts'
import { divergiu, type LinhaConferida, lerRecebimento, type Recebimento } from './documento.ts'

/**
 * `draft` → `checked`.
 *
 * Recebimento sem linha nenhuma não fecha: uma conferência vazia declarada
 * "conferida" é a nota dizendo que o caminhão veio vazio, e isso se resolve
 * apagando o rascunho, não fechando-o.
 *
 * A recusa é 400 com `fields[]` — a extensão que o contrato declara — porque ela
 * aponta LINHA a linha o que falta preencher, e é isso que a tela precisa saber
 * para colocar o cursor no lugar certo. Um 409 diria só "não dá".
 */
export async function concluirConferencia(banco: BancoTipado, id: string): Promise<Recebimento> {
  const recebimento = await exigirRecebimento(banco, id)
  if (recebimento.status !== 'draft') {
    throw conflito('Só um recebimento em rascunho pode ser conferido.')
  }
  if (recebimento.itens.length === 0) {
    throw conflito('Recebimento sem itens não pode ser conferido.')
  }

  const erros: ErroDeCampo[] = recebimento.itens
    .filter((linha) => divergiu(linha) && !linha.divergenceReason?.trim())
    .map((linha) => ({
      path: `items[${linha.lineNumber}].divergenceReason`,
      message: 'Informe o motivo da divergência entre pedido e recebido.',
    }))
  if (erros.length > 0) throw camposInvalidos(erros)

  await banco
    .update(esquema.goods_receipts)
    .set({ status: 'checked', updated_at: sql`now()` })
    .where(eq(esquema.goods_receipts.id, id))

  return { ...recebimento, status: 'checked' }
}

export type Lancamento = {
  readonly recebimento: Recebimento
  /** Um movimento por linha COM quantidade — ver `movimentaveis`. */
  readonly movimentos: readonly LinhaDeMovimento[]
  /**
   * A conta a pagar que a nota gerou — e as linhas que ficaram FORA dela.
   *
   * O título vem ausente quando nenhuma linha recebida tinha ordem de compra
   * atrás: mercadoria avulsa entra no estoque e não vira dívida, porque não há
   * preço acordado para cobrar. `linhasSemPreco` é o que impede essa omissão de
   * ser silenciosa numa nota MISTA, em que parte das linhas tem ordem e parte
   * não — ali o CP cobre menos do que a nota, e quem lançou precisa saber.
   */
  readonly contaAPagar: ContaAPagarDoRecebimento
}

/**
 * `checked` → `posted`: cada linha com quantidade vira entrada no kardex.
 *
 * Roda dentro da transação que o chamador já abriu e já recortou — quem abre
 * transação é a borda, nunca um módulo de negócio
 * (`tests/arquitetura.test.ts`). O efeito é ATÔMICO por construção: ou o
 * documento fica `posted` com todos os seus movimentos, ou o `ROLLBACK` desfaz
 * os dois. Um lançamento que gravasse metade dos movimentos e caísse deixaria
 * saldo sem documento, que é a divergência que ninguém consegue reconciliar
 * depois.
 *
 * **Lançar de novo é 409, não repetição em silêncio.** O `status` é lido dentro
 * da mesma transação, e a linha do cabeçalho é travada pelo próprio `UPDATE`
 * final — dois lançamentos simultâneos do MESMO documento serializam, e o
 * segundo encontra `posted`. Sem isso, um duplo clique dobraria o estoque.
 *
 * ## Lançar a nota também faz nascer a DÍVIDA
 *
 * O mesmo ato que põe a mercadoria no galpão põe o fornecedor na lista de quem
 * tem a receber. Separar as duas coisas em transações diferentes é o que produz
 * estoque que ninguém pagou — e a reconciliação de um mês inteiro depois. Por
 * isso o CP nasce aqui dentro, DEPOIS do `UPDATE` que carimba `posted`: a
 * geração lê o próprio estado que acabou de ser gravado, e o `ROLLBACK` desfaz a
 * nota, os movimentos e o título de uma vez.
 *
 * **Recebimento avulso continua lançando.** Sem ordem de compra não há preço
 * acordado, então não há título — e recusar o lançamento faria a mercadoria que
 * ESTÁ no galpão não existir no sistema, exatamente o defeito que a divergência
 * já não comete aqui.
 *
 * ## Por que esta função recebe o `PoolClient` e `concluirConferencia` não
 *
 * A assimetria é a diferença real entre as duas transições. Conferir mexe só no
 * documento, e a camada tipada basta. Lançar faz nascer o financeiro, e o módulo
 * de títulos fala SQL cru — os dois têm de andar sobre o MESMO cliente, ou o
 * título cai fora da transação da nota. Receber o cliente e embrulhá-lo aqui
 * torna isso impossível de errar; receber os dois por parâmetro deixaria alguém
 * passar um cliente e um `bancoTipado` de conexões diferentes.
 */
export async function lancarRecebimento(
  cliente: PoolClient,
  pedido: { readonly empresa: string; readonly id: string },
): Promise<Lancamento> {
  const banco = bancoTipado(cliente)
  const recebimento = await travarParaLancar(banco, pedido.id)
  if (recebimento.status === 'posted') throw conflito('Recebimento já foi lançado.')
  if (recebimento.status !== 'checked') {
    throw conflito('Só um recebimento conferido pode ser lançado.')
  }

  const movimentos: LinhaDeMovimento[] = []
  for (const linha of movimentaveis(recebimento.itens)) {
    movimentos.push(
      await lancarMovimento(banco, {
        empresa: pedido.empresa,
        varianteId: linha.variantId,
        localId: recebimento.locationId,
        delta: linha.quantityReceived,
        motivo: motivoDoMovimento(linha),
        // O documento na mão é ESTE, e é isso que a `0035` pede: origem com
        // documento nasce de quem tem o documento. Nada disso vem do cliente —
        // seria a tela afirmando que uma entrada saiu de uma compra que ninguém
        // conferiu.
        origem: { tipo: 'purchase', documento: recebimento.id },
        funcionarioId: recebimento.employeeId,
      }),
    )
  }

  await banco
    .update(esquema.goods_receipts)
    .set({ status: 'posted', posted_at: sql`now()`, updated_at: sql`now()` })
    .where(eq(esquema.goods_receipts.id, pedido.id))

  // Depois do carimbo, de propósito: a geração exige `posted` e lê o que este
  // `UPDATE` acabou de gravar, dentro da mesma transação.
  const contaAPagar = await gerarContaAPagarDoRecebimento(cliente, pedido.empresa, pedido.id)

  return { recebimento: { ...recebimento, status: 'posted' }, movimentos, contaAPagar }
}

/**
 * As linhas que viram movimento, na ordem de trava — ver o cabeçalho.
 *
 * **Recebido zero não gera movimento, e isso não é otimização.** Um movimento de
 * delta zero é uma linha no kardex que não move saldo nenhum: ela afirma que
 * algo aconteceu com a peça naquele instante, e nada aconteceu. O que aconteceu
 * — "esta peça foi pedida e não veio" — está registrado onde deve estar, na
 * linha do recebimento, com a divergência e o motivo.
 */
function movimentaveis(itens: readonly LinhaConferida[]): LinhaConferida[] {
  return itens
    .filter((linha) => linha.quantityReceived > 0)
    .sort((a, b) => (a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0))
}

/**
 * O `reason` do kardex, que é campo obrigatório desde a `0018`.
 *
 * Ele diz o que a linha do kardex significa para quem lê o extrato da peça sem
 * abrir o documento — e por isso carrega a divergência quando ela existe. Quem
 * quiser o documento inteiro segue por `source_id`, que é o caminho tipado que a
 * `0035` abriu justamente para esta pergunta não depender de texto livre.
 */
function motivoDoMovimento(linha: LinhaConferida): string {
  return divergiu(linha) ? 'Recebimento de compra (divergência)' : 'Recebimento de compra'
}

/**
 * Lê o documento com a linha do cabeçalho TRAVADA até o fim da transação.
 *
 * `SELECT ... FOR UPDATE` sobre `goods_receipts` é o que faz dois lançamentos
 * simultâneos do mesmo documento serializarem: o segundo espera o primeiro
 * confirmar e então lê `posted`, em vez de os dois lerem `checked` e cada um
 * gravar a sua metade do estoque. A trava é do CABEÇALHO — as linhas não
 * precisam da sua, porque ninguém as altera sem passar por ele.
 *
 * Nenhum `WHERE tenant_id`: quem recorta é a política, e um documento de outra
 * empresa simplesmente não é encontrado.
 */
async function travarParaLancar(banco: BancoTipado, id: string): Promise<Recebimento> {
  const travadas = await banco.execute(
    sql`SELECT id FROM goods_receipts WHERE id = ${id} FOR UPDATE`,
  )
  if (travadas.rows[0] === undefined) throw naoEncontrado('Recebimento não encontrado.')
  return await exigirRecebimento(banco, id)
}

async function exigirRecebimento(banco: BancoTipado, id: string): Promise<Recebimento> {
  const recebimento = await lerRecebimento(banco, id)
  if (recebimento === undefined) throw naoEncontrado('Recebimento não encontrado.')
  return recebimento
}
