-- A ficha do colaborador — e ela mora em DOIS níveis, como o contrato manda.
--
-- Nenhuma tabela nova aqui: `employees` e `employee_company` nasceram na `0001` e
-- a divisão entre elas já estava certa. O que faltava eram as colunas, e é por
-- isso que `ListEmployees` devolvia `sector` e `jobTitle` em `null` fixo, com um
-- comentário dizendo que viraria dado de verdade neste corte. Virou.
--
-- **A linha que separa os dois níveis é a pergunta "muda de empresa para empresa?"**
--
--   `employees`         — a PESSOA na organização. Nome, CPF, e-mail, telefone,
--                         foto. A mesma pessoa entra uma vez e trabalha em quantas
--                         empresas do grupo precisar. Sem `tenant_id`, sem RLS.
--   `employee_company`  — o VÍNCULO com a empresa. Papel, cargo, setor, admissão,
--                         demissão e atendimento ao cliente. Com RLS + FORCE
--                         desde a `0002`.
--
-- E é decisão explícita do user (2026-08-18), registrada no `EmployeeDetailDto`:
-- **o mesmo colaborador pode ser vendedor numa empresa e gerente na outra.** Pôr
-- cargo e setor em `employees` faria gravar a ficha numa empresa reescrever em
-- silêncio o cargo que a pessoa tem na outra — o defeito apareceria como "alguém
-- mudou meu cargo" sem ninguém ter mexido naquela empresa.
--
-- **O que NÃO entra, e não é esquecimento:** salário e o resto do bloco de RH da
-- transcrição §2. O `EmployeeWriteRequest` os deixa de fora com o motivo escrito:
-- a pergunta de LGPD sobre dado sensível de funcionário segue sem resposta, e
-- campo sem regra de acesso é pior que campo ausente. Coluna que nenhuma rota
-- preenche é dado que não existe fingindo existir.
--
-- Sem bloco de procedência: `check:procedencia` cobra o bloco de todo
-- `CREATE TABLE`, e aqui não há nenhum. A procedência das duas tabelas continua
-- onde foi escrita, na `0001`.

-- ------------------------------------------------- a pessoa na organização ----

-- CPF, SEM máscara, como `partners.document`. É o identificador que o legado usa
-- para funcionário — e é por isso que esta ficha não tem código humano nenhum: o
-- `EmployeeDto` documenta que a coluna `Código` saiu da tela em vez de exibir um
-- uuid que ninguém decorou.
--
-- **Sem `UNIQUE`, e de propósito.** O contrato não promete CPF único e o cadastro
-- legado chega com repetição e com vazio; um único aqui faria a primeira carga
-- falhar numa linha e parar a migração inteira. Quem é único é o e-mail, porque
-- ele é a CREDENCIAL — e esse já está garantido desde a `0001`, por
-- `uq_employees_email_lower`.
ALTER TABLE employees ADD COLUMN document   varchar(20);
ALTER TABLE employees ADD COLUMN phone      varchar(30);
ALTER TABLE employees ADD COLUMN photo_url  varchar(500);

-- 11 dígitos ou nada. `NULL` passa (a ficha aceita CPF não informado), `''` não
-- chega até aqui — a borda transforma campo limpo pelo operador em `NULL`, senão
-- string vazia viraria um "CPF" que não é CPF de ninguém.
ALTER TABLE employees ADD CONSTRAINT ck_employees_document
  CHECK (document IS NULL OR document ~ '^[0-9]{11}$');

-- ------------------------------------------------- o vínculo com a empresa ----

-- Cargo e setor são LOOKUP, não texto livre: `catalog_lookups` kind `CARGO` e
-- kind `SETOR`, os mesmos que o contrato cita em `EmployeeDetailDto`. Texto livre
-- faria "Vendedor", "vendedor" e "Vendedora" virarem três cargos, e o relatório
-- por setor contaria os três separados.
--
-- FK SIMPLES, não composta — e isto é a regra sendo seguida, não afrouxada:
-- `catalog_lookups` é tabela GLOBAL da organização, sem `tenant_id`. A FK
-- composta existe para impedir que dado de uma empresa penda de dado de outra, e
-- não há "outra empresa" do lado de lá. É a mesma forma de
-- `products.product_type_id`, que aponta para a mesma tabela.
--
-- O `kind` certo NÃO é garantido pelo banco: a FK só sabe que o uuid existe em
-- `catalog_lookups`, não que ele é um CARGO. Quem confere isso é a borda, com
-- 400 e `fields[]` no campo errado — um CHECK aqui precisaria de subconsulta, que
-- o Postgres não aceita em CHECK, e um trigger esconderia a regra do lugar onde
-- ela é lida.
ALTER TABLE employee_company ADD COLUMN sector_id     uuid REFERENCES catalog_lookups (id);
ALTER TABLE employee_company ADD COLUMN job_title_id  uuid REFERENCES catalog_lookups (id);

-- Admissão e demissão NESTA empresa. `date` e não `timestamptz`, divergindo da
-- convenção geral do repo pelo mesmo motivo que `quotes.issued_at` diverge na
-- `0007`: o contrato as declara como `format: date`, e admissão é dia de
-- calendário, não instante. Guardada como `timestamptz`, ela viraria meia-noite
-- num fuso e o dia mudaria ao ser lida noutro — o operador veria a data
-- retroceder um dia sem ninguém ter editado nada.
--
-- `dismissed_at` preenchida = vínculo encerrado AQUI, sem apagar a pessoa da
-- organização. É o contraste que a modelagem inteira existe para permitir.
ALTER TABLE employee_company ADD COLUMN hired_at      date;
ALTER TABLE employee_company ADD COLUMN dismissed_at  date;

-- `Atendimento ao cliente` do legado: é quem aparece no combo de Consultor(a) do
-- orçamento. `NOT NULL DEFAULT false` porque a pergunta sempre tem resposta —
-- `NULL` aqui viraria "não sei se atende", e a tela teria de escolher entre
-- oferecer quem talvez não atenda e esconder quem talvez atenda.
--
-- O `EmployeeDetailDto` o declara anulável, e não é contradição: lá o `null`
-- significa "não há vínculo nesta empresa", que é a linha inteira ausente — não
-- uma linha com a coluna vazia.
ALTER TABLE employee_company ADD COLUMN customer_facing boolean NOT NULL DEFAULT false;

-- Demitido antes de admitido não é vínculo: é engano de digitação que o relatório
-- de tempo de casa contaria como negativo.
ALTER TABLE employee_company ADD CONSTRAINT ck_employee_company_datas
  CHECK (dismissed_at IS NULL OR hired_at IS NULL OR dismissed_at >= hired_at);

-- ------------------------------------------------------ o conjunto de papéis ---

-- **O papel vira conjunto FECHADO, no banco.**
--
-- `EmployeeLinkRequest.role` diz "conjunto validado pelo servidor; valor fora
-- dele é 400", e o front já o trata como fechado: `src/data/papeis.ts` do
-- `cabinet-erp-web` lista os cinco e registra que o schema canônico do ERP tem
-- este mesmo CHECK. Até aqui a coluna era `varchar(30)` livre desde a `0001` —
-- um papel digitado errado entrava e a pessoa ficava com uma permissão que
-- nenhuma tela sabe conceder nem revogar.
--
-- A validação da borda continua existindo e não é redundância: ela responde 400
-- com o campo destacado, enquanto o CHECK responderia 500. O CHECK é a rede por
-- baixo — ele pega o INSERT que não passou pela borda (seed, carga, correção
-- manual), que é justamente onde o papel inventado costuma entrar.
--
-- `super-admin` fica de fora de propósito: o `project-core.md` registra que ele
-- precisa ser quebrado em dois (admin-da-organização ≠ suporte-da-plataforma), e
-- criá-lo agora seria gravar a confusão no schema.
ALTER TABLE employee_company ADD CONSTRAINT ck_employee_company_role
  CHECK (role IN ('owner', 'admin', 'operator-full', 'operator-sales', 'viewer'));

-- ------------------------------------------------------------------ índices ---

-- Tenant-first, como toda tabela por empresa. Serve o combo de Consultor(a) do
-- orçamento, que é a consulta quente: "quem, nesta empresa, atende cliente e está
-- com o vínculo ativo?". Parcial porque a resposta é sempre esse recorte — índice
-- cheio guardaria também as linhas que a consulta nunca vai querer.
CREATE INDEX ix_employee_company_atendimento
  ON employee_company (tenant_id, employee_id)
  WHERE customer_facing AND active;

-- Sem GRANT novo: `ALTER TABLE ... ADD COLUMN` não mexe em privilégio, e
-- `employees`, `employee_company` e `catalog_lookups` já têm o DML de
-- `cabinet_app` desde a `0002`. Sem política nova: as quatro de
-- `employee_company` são sobre a LINHA (`tenant_id`), não sobre a coluna, e
-- continuam valendo sem alteração.
