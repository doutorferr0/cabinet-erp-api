-- Bloco 2 do comparativo: o cliente tem TRÊS endereços, não um.
--
-- O legado guarda `Cli_*` (cadastro), `Cli_*_cob` (cobrança) e `Cli_*_cor`
-- (comercial). A `0021` trouxe só o primeiro, porque era só ele que o contrato
-- publicava; o bloco 2 (`cabinet-erp-web#259`) publicou os outros dois, reusando
-- `PartnerAddress` nos três. Reusar o schema é o que decide a forma daqui: se o
-- contrato tivesse criado uma coleção de endereços com finalidade, esta migração
-- seria uma TABELA. Ele não criou, então são colunas — e a decisão é dele.
--
-- Junto do endereço comercial vêm quatro campos que descrevem o MESMO vínculo de
-- trabalho: onde a pessoa trabalha, o cargo, o CNPJ da empregadora e a data de
-- fundação dela. Ficam aqui e não em cadastro separado porque a Vertz vende para
-- a PESSOA — a empresa dela é contexto de crédito e de contato, não um segundo
-- parceiro com papel, vínculo e ficha própria.
--
-- Por que não uma tabela `partner_addresses` mesmo assim: o contrato nomeia os
-- três (`address`, `billingAddress`, `businessAddress`) e não oferece jeito de
-- pedir um quarto. Tabela daria linha sem leitor, e a finalidade viraria texto
-- que nada valida. Quando o contrato publicar endereço de ENTREGA ou de OBRA, aí
-- a forma muda — e `partner_contacts` da `0025` já é o precedente de como.
--
-- `partners` é tabela da ORGANIZAÇÃO: sem `tenant_id`, sem RLS, sem pacote de
-- políticas a acrescentar. Quem recorta por empresa é `partner_tenant`, e ela não
-- muda. Nada de `GRANT` também — `partners` já recebeu DML na `0002`; diferente
-- da `0025`, que criou tabela NOVA e por isso precisou do `GRANT` explícito.
--
-- Sem índice, e é decisão: nenhum dos dezoito entra na whitelist de
-- `sortBy`/`filters` de `/api/partners` (o contrato diz isso na descrição de cada
-- um). Índice para consulta que o contrato não publica é custo de escrita sem
-- leitor — mesma conta da `0021` e da `0023`.
--
-- Colunas novas em tabela existente, então a procedência é das COLUNAS e fica
-- aqui em cima: a guarda (`pnpm check:procedencia`) só olha `CREATE TABLE`.
--
-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PartyContactMechPurpose/ContactMechPurposeType sobre PostalAddress (Apache-2.0)
-- tomado: o party tem N endereços distinguidos por FINALIDADE, e a finalidade é o que separa cobrança de cadastro — não é o mesmo endereço repetido
-- divergido: três blocos de colunas fixas em vez de linha por finalidade; o contrato nomeia exatamente três endereços e não publica como pedir um quarto, então a lista aberta do OFBiz daria linha sem leitor
ALTER TABLE partners
  -- COBRANÇA (`Cli_*_cob`): para onde vai o boleto. `null` quando é o mesmo
  -- endereço do cadastro, que é o caso comum — repetir o principal aqui
  -- obrigaria a tela a manter os dois em sincronia e a errar na primeira
  -- mudança de um só.
  --
  -- Os tamanhos acompanham os da `0021`, coluna a coluna, e isso não é
  -- cosmético: é o mesmo `PartnerAddress` do contrato nos três: um CEP que
  -- coubesse no cadastro e não na cobrança seria erro de gravação que só
  -- aparece no dia do boleto.
  ADD COLUMN billing_address_zip_code    varchar(9),
  ADD COLUMN billing_address_street      varchar(160),
  ADD COLUMN billing_address_number      varchar(20),
  ADD COLUMN billing_address_complement  varchar(80),
  ADD COLUMN billing_address_district    varchar(80),
  ADD COLUMN billing_address_city        varchar(80),
  ADD COLUMN billing_address_state       varchar(2),
  -- COMERCIAL (`Cli_*_cor`): onde a pessoa trabalha. No cliente pessoa física é
  -- o endereço da empresa dela, e é por isso que os quatro campos abaixo andam
  -- com este bloco e não com o de cobrança.
  ADD COLUMN business_address_zip_code   varchar(9),
  ADD COLUMN business_address_street     varchar(160),
  ADD COLUMN business_address_number     varchar(20),
  ADD COLUMN business_address_complement varchar(80),
  ADD COLUMN business_address_district   varchar(80),
  ADD COLUMN business_address_city       varchar(80),
  ADD COLUMN business_address_state      varchar(2),
  -- `Cli_empresa_cor` — a empregadora. `varchar(160)` como `legal_name`: é um
  -- nome de empresa, e o dia em que virar cadastro de verdade o dado migra sem
  -- truncar.
  ADD COLUMN business_name               varchar(160),
  -- `Cli_cargo_cor`. Texto livre, não `catalog_lookups`: no legado é digitado, e
  -- o cargo AQUI é o da empresa do cliente, não o da Vertz — reusar o kind
  -- `CARGO`, que existe para o colaborador, misturaria duas listas com o mesmo
  -- nome e significados diferentes.
  ADD COLUMN business_role               varchar(80),
  -- `cli_CNPJComercial` — o CNPJ da empregadora, NÃO o do cadastro. Coluna
  -- própria porque gravar em `document` trocaria a identidade do cliente pela da
  -- empresa dele, e `document` é UNIQUE no grupo: dois funcionários da mesma
  -- empregadora colidiriam num 409 que não descreve nada.
  --
  -- `varchar(14)` e sem máscara, como `document`. Não entra no
  -- `uq_partners_document`: ele existe para impedir cadastro duplicado, e a
  -- empregadora não é cadastro.
  ADD COLUMN business_document           varchar(14),
  -- `Cli_DataFundacao_cor`. `date` e não `timestamptz`: fundação é dia de
  -- calendário, e guardar com fuso faria a mesma data mudar de dia conforme
  -- quem lê — o contrato declara `format: date` justamente por isso.
  ADD COLUMN founded_on                  date;
