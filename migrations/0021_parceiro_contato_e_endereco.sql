-- O parceiro ganha telefone e endereço — a tela já pedia os dois.
--
-- Levantado num par local (front na PR #224, api em `:3010`): o operador
-- preencheu `Celular` no cadastro de cliente, gravou, e o valor não voltou. Não
-- era defeito de tela — o formulário desenha o bloco de Endereço inteiro e um
-- Celular OBRIGATÓRIO desde o mockup aprovado, e nem o contrato nem esta tabela
-- tinham onde guardá-los. O campo era descartado no caminho, em silêncio.
--
-- Colunas na PRÓPRIA `partners`, não tabela à parte. É endereço ÚNICO por
-- parceiro; tabela separada só se justifica quando houver N (entrega, cobrança,
-- obra), e isso não está no contrato. Quando estiver, migra — inventar a tabela
-- agora seria modelar para um requisito que ninguém pediu.
--
-- Colunas simples, não `jsonb`. `payout_*` é o precedente no mesmo lugar: campo
-- estruturado e conhecido vira coluna. `jsonb` aqui perderia a checagem do banco
-- (tamanho, UF de duas letras) sem ganhar nada — o DTO agrupa em `address`, e
-- quem compõe é o mapeador, exatamente como faz com a conta de comissão.
--
-- Sem índice, e isso é decisão: nenhum dos onze entra na whitelist de
-- `sortBy`/`filters` de `/api/partners`. Índice para consulta que o contrato não
-- publica é custo de escrita sem leitor.
--
-- `partners` é tabela da ORGANIZAÇÃO — não tem `tenant_id`, como `employees` e
-- `catalog_lookups`. Por isso não há pacote de RLS a acrescentar aqui: quem
-- recorta por empresa é `partner_tenant`, e ela não muda.
--
-- Colunas novas em tabela existente, então a procedência é das COLUNAS e fica
-- aqui em cima: a guarda (`pnpm check:procedencia`) só olha `CREATE TABLE`.
--
-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PostalAddress/TelecomNumber via ContactMech (Apache-2.0)
-- tomado: endereço e telefone como ATRIBUTOS do party, com CEP/logradouro/número/complemento/bairro/cidade/UF separados — não uma linha de texto livre
-- divergido: coluna na própria `partners` em vez de ContactMech + PartyContactMech: o contrato publica UM endereço e quatro telefones fixos, não uma lista de meios de contato com vigência
ALTER TABLE partners
  -- Os quatro telefones do contrato. `varchar(30)` acompanha `document`, que já
  -- é folgado de propósito: o dado vem do legado com formatos que ninguém
  -- controla ("19 3200-0000", "+55 19 99999-9999", ramal colado no fim).
  ADD COLUMN mobile_phone          varchar(30),
  ADD COLUMN business_phone        varchar(30),
  ADD COLUMN home_phone            varchar(30),
  ADD COLUMN fax                   varchar(30),
  -- CEP sem máscara são 8 dígitos; `varchar(9)` cabe o traço que escapar de uma
  -- importação antiga em vez de truncar o CEP e gravar endereço errado.
  ADD COLUMN address_zip_code      varchar(9),
  ADD COLUMN address_street        varchar(160),
  -- Número é TEXTO: `s/n` e `120-A` são endereço tanto quanto `120`.
  ADD COLUMN address_number        varchar(20),
  ADD COLUMN address_complement    varchar(80),
  ADD COLUMN address_district      varchar(80),
  -- O NOME da cidade, não um id. A tela guarda também um código de cidade, mas
  -- ele vem de uma tabela de apoio que só existe no mock do front — gravar aqui
  -- um id que este banco não conhece daria chave morta. Quando houver cadastro
  -- de cidade, entra o par `address_city_id` + `address_city`.
  ADD COLUMN address_city          varchar(80),
  ADD COLUMN address_state         varchar(2);
