-- O timbre da empresa: o que todo documento impresso repete no alto da página.
--
-- A ADR-014 §6.1 nomeia este gap como o PRIMEIRO passo de QUALQUER caminho de
-- impressão — inclusive do client-side, que não precisa de mais nada. Hoje
-- `tenants` sabe `name`, `code` e `cnpj`; o cabeçalho medido nos 5 PDFs reais
-- (`achados-exe-2026-08-11.md` §E) pede sete coisas: logo, razão social,
-- endereço, CNPJ, Inscrição Estadual, fone e e-mail. Faltavam cinco.
--
-- Por que ALTER em `tenants` e não tabela nova: no legado isso mora tudo em
-- `empresa`, uma linha por empresa, e aqui `tenants` É a empresa. Tabela à
-- parte criaria um 1-para-1 que só existiria para ser JOINado em toda
-- impressão, e `tenants` não tem `tenant_id` — não há pacote de RLS a montar.
--
-- E ISSO É O QUE PRECISA FICAR DITO: `tenants` é tabela GLOBAL (a `0001` a
-- classifica assim, ao lado de `employees` e `catalog_lookups`). Ela não tem
-- política de RLS nenhuma. Logo o timbre — o único dado deste repo cuja função
-- é ser CARIMBADO em papel que sai porta afora — não é recortado pelo banco:
-- quem escolhe de qual empresa o cabeçalho vem é a borda, ao escolher o id.
-- Um `SELECT` de timbre com o id errado devolve o timbre errado sem que nada
-- reprove, e o sintoma seria a proposta da empresa A com o CNPJ da empresa B.
-- `tests/timbre.test.ts` afirma essa ausência de propósito, para que o dia em
-- que alguém supuser proteção do banco encontre a afirmação em vez do silêncio.
--
-- Os nomes casam com os de `partners` de propósito (`legal_name`,
-- `state_registration`, `address_*`): é o mesmo dado sobre uma pessoa
-- jurídica, e duas grafias para a mesma coisa é como a whitelist de `sortBy`
-- começa a divergir entre recursos.
--
-- `name` NÃO é a razão social e não vira uma: no legado `EMPRESA` é o fantasia
-- e `razao` é o registrado, e o §E imprime o registrado. Sobrescrever um com o
-- outro apagaria o que distingue os dois.

ALTER TABLE tenants
  -- `empresa.razao` — o nome registrado, que é o que o cabeçalho imprime.
  ADD COLUMN legal_name            varchar(160),
  -- `empresa.INSC`. Mesmo tipo de `partners.state_registration`.
  ADD COLUMN state_registration    varchar(30),
  -- `empresa.ENDER/numero/Emp_complemento/BAIRRO/CIDADE/UF/CEP`, na grafia já
  -- usada por `partners` e `partner_contacts`.
  ADD COLUMN address_zip_code      varchar(9),
  ADD COLUMN address_street        varchar(160),
  ADD COLUMN address_number        varchar(20),
  ADD COLUMN address_complement    varchar(80),
  ADD COLUMN address_district      varchar(80),
  ADD COLUMN address_city          varchar(80),
  ADD COLUMN address_state         varchar(2),
  -- `empresa.TEL` e `empresa.email`.
  ADD COLUMN phone                 varchar(30),
  ADD COLUMN email                 varchar(160),
  -- `empresa.Emp_LogoRelatorio` (varchar 300) — e ele guarda CAMINHO, não
  -- arquivo, exatamente como `Pro_foto`. A ADR-014 §6.3 registra que a decisão
  -- de armazenamento de imagem não foi tomada por ninguém, e §4-B registra que
  -- um dia, se o Chromium do servidor buscar esta URL, ela vira SSRF. A coluna
  -- entra com o nome do que ela é HOJE — uma referência — e a dívida fica
  -- visível aqui em vez de virar um `bytea` que ninguém decidiu.
  ADD COLUMN logo_url              text;

-- O cabeçalho é lido inteiro, toda vez, por empresa: não há filtro nem ordem
-- que peça índice novo. `tenants.id` já é a PK e é por ela que a borda chega.
