/**
 * Os cinco papéis de vínculo, e a única ordem entre eles.
 *
 * **Papel não é cargo.** Cargo é `job_title_id` (lookup `CARGO`) e muda com a
 * empresa sem mexer em permissão nenhuma. Papel é `employee_company.role`, e é
 * o que decide se a escrita passa.
 *
 * **Papel é POR EMPRESA, nunca da pessoa.** A mesma pessoa é `viewer` numa e
 * `admin` em outra — por isso ele sai da linha de vínculo, dentro da transação
 * já recortada, e nunca da sessão: o cookie guarda id, não poder.
 *
 * A escala é LINEAR de propósito, e isso é uma afirmação verificável sobre a
 * matriz decidida com o user: tudo que `operator-sales` escreve, `operator-full`
 * também escreve; tudo que `operator-full` escreve, `admin` também. Se um dia a
 * regra deixar de ser aninhada — um papel que pode X mas não Y enquanto outro
 * pode Y mas não X —, esta escala para de servir e vira matriz de verdade. Até
 * lá, comparar número é honesto e cabe numa linha.
 */

/**
 * Conjunto FECHADO, o mesmo dos dois lados. Fonte: `src/data/papeis.ts` do
 * `cabinet-erp-web`; a migração `0014` grava o mesmo conjunto no CHECK
 * `ck_employee_company_role`.
 */
export const PAPEIS = ['owner', 'admin', 'operator-full', 'operator-sales', 'viewer'] as const

export type Papel = (typeof PAPEIS)[number]

/** Ordem crescente de poder. O número não vai para o banco nem para a resposta. */
const NIVEL: Record<Papel, number> = {
  viewer: 0,
  'operator-sales': 1,
  'operator-full': 2,
  admin: 3,
  owner: 4,
}

/** `papel` chega ao mínimo exigido? */
export function alcanca(papel: Papel, minimo: Papel): boolean {
  return NIVEL[papel] >= NIVEL[minimo]
}

/**
 * O valor veio do banco, e o banco tem CHECK — mas quem lê uma coluna `text`
 * recebe `string`. Estreitar aqui evita que um papel novo, gravado por migração
 * futura sem passar por esta lista, entre no comparador como `undefined` e saia
 * comparando `undefined >= 4` — que é `false`, mas por acidente.
 */
export function ehPapel(valor: string): valor is Papel {
  return (PAPEIS as readonly string[]).includes(valor)
}
