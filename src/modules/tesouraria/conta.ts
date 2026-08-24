/**
 * A CONTA DE DINHEIRO — banco ou caixa, nunca os dois, nunca nenhum.
 *
 * A `0065` grava isso em duas colunas exclusivas (`bank_account_id` e
 * `cash_register_id`, amarradas pelo `ck_cash_movements_uma_conta`). Este
 * arquivo é a mesma invariante escrita no TIPO, e é a diferença entre o par
 * incoerente não compilar e o par incoerente virar 500 num caminho que só a
 * transferência entre bancos exercita.
 *
 * Mesmo precedente de `src/modules/estoque/origem.ts`: união discriminada, e
 * não dois campos opcionais. Dois opcionais deixariam `{}` e
 * `{ bancoId, caixaId }` representáveis — e as duas formas erradas só falhariam
 * no banco, depois de a transação já ter escrito o outro lado.
 */

/** De onde (ou para onde) o dinheiro vai. `id` é o da conta na empresa ativa. */
export type ContaDeDinheiro =
  | { readonly tipo: 'banco'; readonly id: string }
  | { readonly tipo: 'caixa'; readonly id: string }

/** As duas colunas do par exclusivo, prontas para o INSERT. */
export type ColunasDaConta = {
  readonly bank_account_id: string | null
  readonly cash_register_id: string | null
}

/**
 * Traduz a conta nas duas colunas — o único lugar do módulo que sabe qual coluna
 * é de quem.
 *
 * Ter UM tradutor é o que impede a próxima consulta de escrever o par ao
 * contrário: um `bank_account_id` recebendo id de caixa passa pelo CHECK (ele só
 * confere que exatamente uma está preenchida) e morre na chave estrangeira, com
 * mensagem sobre `fk_cash_movements_conta` que não diz nada a quem lançou.
 */
export function colunasDaConta(conta: ContaDeDinheiro): ColunasDaConta {
  return conta.tipo === 'banco'
    ? { bank_account_id: conta.id, cash_register_id: null }
    : { bank_account_id: null, cash_register_id: conta.id }
}

/** Duas contas são a MESMA quando tipo e id batem — transferir para si é erro. */
export function mesmaConta(a: ContaDeDinheiro, b: ContaDeDinheiro): boolean {
  return a.tipo === b.tipo && a.id === b.id
}

/** Como a conta aparece em mensagem de erro, sem vazar o uuid para o operador. */
export function nomeDoTipo(conta: ContaDeDinheiro): string {
  return conta.tipo === 'banco' ? 'conta bancária' : 'caixa'
}
