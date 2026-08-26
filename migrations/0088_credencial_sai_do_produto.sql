-- A CREDENCIAL SAI DAQUI — a outra metade da promoção do nível 1 a banco.
--
-- Par obrigatório de `migrations-controle/0001_controle.sql`. Lá nasceram
-- `credentials` e `sessions`; aqui elas morrem, e é a mesma decisão vista do
-- outro lado (2026-08-17/18).
--
-- ## Por que APAGAR, e não deixar quieto
--
-- Coluna de credencial esquecida no produto não é neutra. Ela guarda hash de
-- senha real, que envelhece sem ninguém trocar, e cria a pergunta mais cara que
-- um sistema de acesso pode ter: **qual das duas manda?** Um `UPDATE` num script
-- antigo, um restore de dump velho, e o banco passa a ter uma senha que a
-- aplicação não usa e um administrador acha que usou. Some junto o pior caso:
-- um caminho que volte a ler daqui autentica sem passar pelo controle, e a
-- organização deixa de ser escolhida por quem entra.
--
-- Por isso `DROP COLUMN`, e não `SET DEFAULT ''` com um comentário pedindo para
-- não usar.
--
-- ## A ficha continua inteira
--
-- Sai o que decide ACESSO (hash, pendência de troca, unicidade global do
-- e-mail). Fica tudo o que é PESSOA: nome, documento, telefone, foto, situação,
-- vínculo, papel, comissão, auditoria — e o `id`, que é o mesmo
-- `credentials.employee_id` do controle. Nenhuma FK deste banco muda.
--
-- ## `organizations` FICA, com outra função
--
-- Ela deixou de ser o registro do grupo (isso é o controle) e virou a ASSINATURA
-- deste banco: uma linha dizendo de quem ele é. É o que permite ao roteador
-- conferir o destino depois de abrir o pool, em vez de confiar no registry —
-- ver `src/core/tenancy/roteador.ts`. Um banco de produto com duas linhas aqui
-- passa a ser erro de subida, e não um detalhe histórico.

-- ---------------------------------------------------------------- sessão ----

-- A sessão mora no controle desde a `migrations-controle/0001`: é ela que diz
-- QUAL banco abrir, então não pode morar dentro de um deles.
DROP TABLE IF EXISTS sessions;

-- ------------------------------------------------------------ credencial ----

ALTER TABLE employees DROP COLUMN IF EXISTS password_hash;
ALTER TABLE employees DROP COLUMN IF EXISTS must_change_password;

-- A UNICIDADE do e-mail muda de ALCANCE, não desaparece: era única neste banco,
-- passa a ser única na instalação inteira (`uq_credentials_email_lower`, no
-- controle). Tem de ser lá porque o login não escolhe organização — o mesmo
-- e-mail em duas obrigaria a perguntar "qual delas?" a quem ainda não provou ser
-- ninguém.
--
-- O índice continua existindo aqui, sem `UNIQUE`, porque a consulta continua
-- existindo: `src/modules/pessoas/consulta.ts` procura pessoa por e-mail dentro
-- da organização. Sem ele, `lower(email)` volta a forçar varredura.
DROP INDEX IF EXISTS uq_employees_email_lower;
CREATE INDEX ix_employees_email_lower ON employees (lower(email));
