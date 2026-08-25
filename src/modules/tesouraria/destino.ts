/**
 * O DESTINO de um lançamento: uma conta bancária OU um caixa, nunca os dois.
 *
 * O par exclusivo mora em três lugares do banco — `cash_movements`,
 * `treasury_closings` e (por herança) todo lançamento que aponte para eles —, e
 * `ck_cash_movements_uma_conta` é quem o garante. Este módulo existe para que a
 * mesma decisão não seja reescrita em cada caminho que precisa dela: a baixa, o
 * movimento manual e as duas pontas da transferência fazem a MESMA pergunta, e
 * uma cópia que divergisse deixaria um dos caminhos aceitando o que os outros
 * recusam.
 *
 * **É um tipo SOMA e não um objeto com dois opcionais**, e essa é a diferença
 * que carrega a regra: um `{ bankAccountId?, cashRegisterId? }` deixa o estado
 * inválido ser escrito sem o compilador reclamar, e a recusa passa a depender de
 * alguém lembrar do `if`. Aqui o estado inválido não tem como ser construído
 * depois de `conferirDestino`.
 */

import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'

export type Destino =
  | { readonly especie: 'bank'; readonly contaId: string }
  | { readonly especie: 'cash'; readonly contaId: string }

/** O par como o contrato o escreve nos corpos de escrita. */
export type ParDeDestino = {
  readonly bankAccountId?: string | null | undefined
  readonly cashRegisterId?: string | null | undefined
}

/**
 * O par do corpo virando `Destino`, com **400 nos dois modos de errar**.
 *
 * Ausente e duplicado são erros diferentes e a tela faz coisas diferentes com
 * eles — um pede que se escolha a conta, o outro que se desmarque uma das duas
 * —, então cada um sai com a sua frase. Os dois vêm em `fields[]` porque são
 * conferíveis pelo cliente antes de mandar, que é o critério do 400 neste
 * repositório.
 *
 * `prefixo` existe por causa da transferência: lá são DOIS pares no mesmo corpo
 * (`fromBankAccountId`/`fromCashRegisterId` e o `to...`), e um erro que não
 * dissesse qual lado falhou mandaria o operador adivinhar.
 */
export function conferirDestino(
  par: ParDeDestino,
  campoBanco: string,
  campoCaixa: string,
): Destino {
  const banco = par.bankAccountId ?? null
  const caixa = par.cashRegisterId ?? null

  if (banco !== null && caixa !== null) {
    throw camposInvalidos([
      erro(campoBanco, 'o lançamento é de uma conta OU de um caixa, não dos dois'),
      erro(campoCaixa, 'o lançamento é de uma conta OU de um caixa, não dos dois'),
    ])
  }
  if (banco === null && caixa === null) {
    throw camposInvalidos([
      erro(campoBanco, `informe ${campoBanco} ou ${campoCaixa}`),
      erro(campoCaixa, `informe ${campoBanco} ou ${campoCaixa}`),
    ])
  }
  return banco !== null
    ? { especie: 'bank', contaId: banco }
    : { especie: 'cash', contaId: caixa as string }
}

/** As duas colunas, na ordem em que todo `INSERT` deste módulo as escreve. */
export function colunasDoDestino(destino: Destino): readonly [string | null, string | null] {
  return destino.especie === 'bank' ? [destino.contaId, null] : [null, destino.contaId]
}

/** Dois destinos apontando a mesma conta — a transferência que não move nada. */
export function mesmoDestino(a: Destino, b: Destino): boolean {
  return a.especie === b.especie && a.contaId === b.contaId
}

function erro(campo: string, mensagem: string): ErroDeCampo {
  return { path: campo, message: mensagem }
}
