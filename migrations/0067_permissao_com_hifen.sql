-- 0067 — a chave de permissão passa a aceitar hífen na AÇÃO.
--
-- A `0031` gravou o formato da chave num CHECK: `^[a-z]+:[a-z]+$`. Ele valia para
-- todo o catálogo daquele dia, em que ação era sempre uma palavra (`editar`,
-- `movimentar`, `gerenciar`).
--
-- As EXCEÇÕES da venda (`SisPermissaoEspecial` do legado) não cabem nesse molde:
-- `venda:desconto-acima-do-teto` e `venda:alterar-valor` nomeiam uma condição, e
-- não um verbo. Encurtá-las para caber (`venda:descontoalto`) trocaria clareza da
-- tela de checkbox por conformidade com uma expressão regular — e é a tela que
-- decide se o admin marca a caixa certa.
--
-- **Migração NOVA e não edição da `0031`:** o migrador guarda sha256 e recusa
-- arquivo já aplicado. Correção se faz para a frente.
--
-- O CHECK continua fechado no que importa: minúsculas, um `:` só, sem espaço, sem
-- hífen no começo nem no fim de segmento. O prefixo até o primeiro `:` é o que o
-- catálogo publicado (`src/modules/papeis/catalogo.ts`) usa como MÓDULO, e um
-- segundo `:` quebraria esse agrupamento sem quebrar nada visível antes.

ALTER TABLE org_role_permissions
  DROP CONSTRAINT ck_org_role_permissions_formato;

ALTER TABLE org_role_permissions
  ADD CONSTRAINT ck_org_role_permissions_formato
    CHECK (permission ~ '^[a-z]+:[a-z]+(-[a-z]+)*$');
