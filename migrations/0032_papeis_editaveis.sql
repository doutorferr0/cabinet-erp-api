-- O papel deixa de ser só leitura: chega o CRUD, e com ele as duas coisas que a
-- `0031` deixou de fora DE PROPÓSITO.
--
-- A `0031` escreveu, no bloco de GRANTs: "dar DML agora seria conceder a um papel
-- de runtime o poder de reescrever a própria autorização, meses antes de existir
-- código que o use. O GRANT que falta entra na migração que trouxer as rotas."
-- Esta é a migração que traz as rotas — `web#292` mergeou (contrato
-- `d80123d95228`) e publicou `/api/roles` e `/api/permissions`.
--
-- Duas mudanças, e as duas saem do CONTRATO, não de preferência:
--
--   1. `active` — `RoleDto.active` e `RoleWriteRequest.active` são obrigatórios,
--      e a semântica declarada lá é DESATIVAÇÃO LÓGICA: "papel aposentado some
--      da escolha do vínculo e continua legível em quem já o tem". Sem a coluna,
--      o servidor teria de inventar um valor constante — e a tela desenharia um
--      botão que não faz nada.
--   2. `INSERT`/`UPDATE` para `cabinet_app`. **`DELETE` continua fora**, e isso
--      é decisão: o contrato não declara operação de remoção, e papel apagado
--      deixaria `employee_company.role` apontando para o vazio. A FK da `0031`
--      recusaria, mas o erro chegaria como 500 de integridade em vez do 409 que
--      a tela sabe ler. Aposentar é `active = false`.
--
-- Estas tabelas são da ORGANIZAÇÃO, não da empresa: não têm `tenant_id`, não têm
-- RLS e não entram em `src/core/tenancy/tabelas.ts` nem no piso da prova
-- negativa. Quem recorta o alcance do papel é o VÍNCULO, que é por empresa.

-- --------------------------------------------------- a desativação lógica ---

-- `DEFAULT true` e `NOT NULL`: os cinco templates que a `0031` semeou nascem
-- ativos, que é o que eles já eram na prática.
ALTER TABLE org_roles ADD COLUMN active boolean NOT NULL DEFAULT true;

-- Papel de SISTEMA não se desativa. É a mesma trava que o handler devolve como
-- 409 `urn:cabinet:erro:papel-de-sistema`, escrita também aqui — a borda pode
-- ter um caminho que ninguém previu, e o banco não tem caminho nenhum.
-- `owner` desativado é uma organização sem dono.
ALTER TABLE org_roles ADD CONSTRAINT ck_org_roles_sistema_sempre_ativo
  CHECK (active OR kind <> 'system');

-- O nome é o que o admin digita e o que o contrato promete único
-- (`RoleWriteRequest.name`: "Único na organização; repetido é 409"). O `slug`
-- já era único desde a `0031`, mas ele é gerado — o nome é que colide, porque
-- duas pessoas batizam o papel igual sem combinar.
--
-- `lower(btrim(...))` porque "Financeiro" e "financeiro " são o mesmo papel para
-- quem lê a lista, e deixar os dois passarem transforma a tela numa escolha
-- entre duas linhas idênticas.
CREATE UNIQUE INDEX ux_org_roles_name ON org_roles (lower(btrim(name)));

-- ------------------------------------------------------------------ grants ---

-- Agora existe código que os usa: `src/modules/papeis/rotas.ts`.
-- Sem `DELETE`, pelo motivo do cabeçalho.
GRANT INSERT, UPDATE ON org_roles TO cabinet_app;
-- Aqui `DELETE` É necessário, e a diferença é real: `PUT` substitui o conjunto
-- INTEIRO de permissões (o contrato diz "substitui o que havia, não acrescenta"),
-- e substituir conjunto é apagar as linhas que saíram. São linhas de LIGAÇÃO, não
-- o papel — apagar uma não perde histórico de ninguém.
GRANT INSERT, DELETE ON org_role_permissions TO cabinet_app;
