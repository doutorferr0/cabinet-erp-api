-- O contrato do bloco 2 publicou o contato, e a `0025` não tem a mesma forma.
--
-- A `0025` foi escrita ANTES do contrato existir (issue #43, entrada "por
-- baixo"), com a forma tirada do legado. Quando `cabinet-erp-web#259` publicou
-- `PartnerContactDto`, duas colunas ficaram fora de lugar. Esta migração acerta
-- as duas — e só elas.
--
-- Migração aplicada é passado: a `0025` não pode ser editada, e o sha256 que o
-- migrador guarda é justamente o que impede. Correção se faz com arquivo NOVO.
--
-- `partner_contacts` é da ORGANIZAÇÃO (sem `tenant_id`, sem RLS) e continua
-- assim. Nada aqui mexe em política, `FORCE` ou `GRANT` — o `GRANT` foi dado na
-- `0025`, e `ADD COLUMN`/`RENAME COLUMN` não o afetam: a permissão é da TABELA.
-- Logo o piso da prova negativa não muda.
--
-- Sem bloco de procedência: não há `CREATE TABLE` aqui, e a origem da tabela
-- (OFBiz `PartyContactMech`, via `Contatos` do legado) está gravada na `0025`.

-- --------------------------------------------------------------- o fax ------

-- `PartnerContactDto.fax` é REQUIRED no contrato e não existia na tabela. Sem a
-- coluna sobram duas saídas ruins: devolver `null` sempre — o campo mente, e a
-- tela mostra vazio para quem tem fax cadastrado no legado — ou omitir a chave,
-- e aí o serializador do Fastify entrega um objeto que não casa com o schema.
--
-- `varchar(30)` como os telefones de `partners` desde a `0021`, e pelo mesmo
-- motivo: o dado vem do legado (`Con_fax`) com formato que ninguém controla.
ALTER TABLE partner_contacts ADD COLUMN fax varchar(30);

-- ------------------------------------------- `business_phone` vira `phone` ---

-- No contrato o campo é `phone`, e no legado é `Con_fone` — telefone da pessoa,
-- sem qualificação. `business_phone` qualificava algo que o dado não diz.
--
-- O que torna o rename mais que cosmético: `partners.business_phone` JÁ EXISTE
-- (`0021`) e significa outra coisa — o telefone COMERCIAL do parceiro, ao lado
-- de `mobile_phone`, `home_phone` e `fax`. Duas colunas com o mesmo nome em
-- tabelas vizinhas, uma qualificada e outra não, é o tipo de falso paralelo que
-- faz alguém copiar a consulta errada e só descobrir quando o telefone sai
-- trocado na tela.
--
-- `mobile_phone` NÃO é renomeada: ela casa com `mobilePhone` do contrato.
ALTER TABLE partner_contacts RENAME COLUMN business_phone TO phone;

-- --------------------------------------- o que NÃO muda, e por quê -----------

-- `relationship` continua `relationship`, embora o contrato chame o campo de
-- `role`. Duas razões, e a segunda é a que decide:
--
-- 1. A descrição do próprio contrato diz o que o campo é: "o VÍNCULO dele com o
--    cadastro (`Con_vinculo`): representante, gerente, comprador, cônjuge. Texto
--    livre — não é cargo formal". `relationship` descreve isso melhor que `role`.
-- 2. **`role` já tem dono neste banco.** `employee_company.role` é o PAPEL de
--    autorização (`viewer`, `admin`, `owner`), e é dele que a borda tira o poder
--    de escrita. Uma coluna `role` em `partner_contacts` leria como permissão —
--    e o dia em que alguém procurar "onde o papel é decidido" acharia duas.
--
-- O nome do contrato viaja no DTO; o mapeamento vive em `contatos.ts`, que é
-- onde `MapaDeCampos` já separa nome-do-contrato de nome-de-coluna para o
-- `sortBy`. Renomear a coluna resolveria uma tradução e criaria uma colisão.
--
-- `notes` também fica: o contrato não a publica, então ela vira coluna SEM
-- LEITOR até que publique. Não é apagada porque `DROP COLUMN` destrói o que já
-- foi gravado, e o custo de mantê-la é zero. Está anotado em `contatos.ts`.
