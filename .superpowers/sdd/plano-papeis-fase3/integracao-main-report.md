# Integração principal — referências executáveis pós-rebase

Base: `f981af0232289e57302aa46c54325cdebc0660c7`
Implementação: `3302f58` (`fix: migra seed para role id`)

## Alterações

- `semear-producao.ts` insere o vínculo por `role_id` com `INSERT ... SELECT` de
  `org_roles`, somente para slug ativo, e exige exatamente uma linha inserida.
  A procura prévia preserva o erro acionável e a consulta do vínculo preserva a
  idempotência.
- `inventario-de-501.test.ts` passa o operador para o `role_id` de `owner` ativo,
  mantendo o papel exigido pelas rotas da família `owner` antes da sonda 501.
- `semeadura-producao.test.ts` prova que o admin padrão é ligado ao `role_id` de
  `admin` e que a segunda semeadura não cria outro vínculo.

## Evidências

- RED: `pnpm vitest run tests/semeadura-producao.test.ts` falhou em
  `src/core/db/semear-producao.ts:346` com `column "role" of relation
  "employee_company" does not exist`.
- GREEN focal: a asserção passou (`1 test, 1 passed`), incluindo a leitura pelo
  JOIN `employee_company.role_id -> org_roles` e `vinculoCriado === false` na
  segunda rodada.
- A execução focal terminou não-zero apenas no teardown conhecido do Docker:
  `cannot stop container ... permission denied`; nenhuma outra suíte foi rodada
  após as asserções, conforme a restrição.
- `pnpm check` concluiu `Checked 112 files ... No fixes applied`.
- `pnpm check-types` concluiu com exit 0.
- Busca residual encontrou somente a montagem histórica pré-0036 em
  `tests/apoio/banco.ts` e `tests/migracao-papel-do-vinculo.test.ts`, além do
  comentário do contrato gerado; não são referências executáveis pós-rebase.
- `git diff --cached --check` saiu limpo antes do commit.
