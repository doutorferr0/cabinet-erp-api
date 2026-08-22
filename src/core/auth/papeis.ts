/**
 * Os cinco papéis que EXISTIAM quando o poder era um degrau — hoje, só a lista
 * de valores que a escrita de vínculo aceita.
 *
 * **Papel não é cargo.** Cargo é `job_title_id` (lookup `CARGO`) e muda com a
 * empresa sem mexer em permissão nenhuma. Papel é `employee_company.role`, e é
 * o que decide se a escrita passa.
 *
 * **Papel é POR EMPRESA, nunca da pessoa.** A mesma pessoa é `viewer` numa e
 * `admin` em outra — por isso ele sai da linha de vínculo, dentro da transação
 * já recortada, e nunca da sessão: o cookie guarda id, não poder.
 *
 * ## O que saiu daqui em 2026-08-22, e por quê
 *
 * `alcanca()` e a escala numérica (`viewer` 0 … `owner` 4) foram embora com a
 * issue #84. O comentário que morava aqui dizia que a escala linear só seria
 * honesta enquanto a matriz fosse ANINHADA, e que no dia em que um papel pudesse
 * X e não Y enquanto outro pudesse Y e não X ela pararia de servir. Papel montado
 * por checkbox é exatamente esse dia: "Financeiro" e "Vendedor externo" não têm
 * ordem entre si.
 *
 * Quem decide escrita agora é `permissoes.ts` — um CONJUNTO de ações, resolvido
 * do banco pelo `slug` deste papel. As duas funções não ficaram para trás por
 * compatibilidade: função que não decide nada mas parece decidir é a pior
 * herança que uma troca de modelo pode deixar. A afirmação de que a conversão
 * preservou o comportamento dos cinco vive onde ela pode reprovar, em
 * `tests/permissoes.test.ts`, com a escala antiga congelada lá dentro.
 *
 * ## O que esta lista ainda faz
 *
 * Ela é a whitelist que `src/modules/pessoas/rotas.ts` usa para responder **400
 * com o campo destacado** quando alguém grava um vínculo com papel inventado.
 * A rede por baixo dela deixou de ser o CHECK da `0014` e passou a ser a FK da
 * `0031` (`employee_company.role` → `org_roles.slug`), que sabe de papel criado
 * pelo admin — coisa que um CHECK com cinco textos escritos à mão nunca saberia.
 *
 * **Ela vai encolher, não crescer.** Quando o CRUD de papéis existir (fase 3), a
 * validação da borda passa a consultar `org_roles` e esta constante some junto
 * com a última linha que a lê.
 */

/**
 * Conjunto FECHADO, o mesmo dos dois lados. Fonte: `src/data/papeis.ts` do
 * `cabinet-erp-web`; a migração `0031` grava o mesmo conjunto como `slug` em
 * `org_roles`, e a FK de `employee_company` aponta para lá.
 */
export const PAPEIS = ['owner', 'admin', 'operator-full', 'operator-sales', 'viewer'] as const

export type Papel = (typeof PAPEIS)[number]
