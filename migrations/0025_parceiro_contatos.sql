-- Bloco 2 do comparativo Softlux × Cabinet: o parceiro tem N pessoas de contato,
-- e o cadastro só tinha lugar para UMA.
--
-- A `0021` deu a `partners` quatro telefones e um e-mail — os do PARCEIRO. O que
-- o legado tem além disso é uma tabela `contatos` à parte: as pessoas dentro do
-- cliente (o comprador, a esposa que decide, o arquiteto da obra), cada uma com
-- o próprio telefone e o próprio vínculo. Sem esta tabela, quem operasse o
-- Cabinet teria de escolher UM contato e escrever o resto na observação — que é
-- exatamente o que o operador do legado faz quando o campo acaba, e o motivo de
-- ninguém conseguir ligar para a pessoa certa dois meses depois.
--
-- ## O que esta migração NÃO faz, e por quê
--
-- A issue #43 pede duas coisas: os contatos N **e** os endereços de cobrança e
-- comercial do cliente. Só a primeira está aqui. A segunda depende de uma decisão
-- que o CONTRATO fixa (colunas achatadas, como a `0021`, ou tabela de endereços),
-- e o contrato do bloco 2 (`cabinet-erp-web#255`) ainda não mergeou. Migração
-- aplicada é passado: não dá para "completar a 0025" depois, então os endereços
-- entram em arquivo PRÓPRIO quando a decisão existir. O nome do arquivo diz só o
-- que ele faz.
--
-- ## Camada
--
-- Tabela da ORGANIZAÇÃO, como `partners`: sem `tenant_id`, sem RLS, sem as quatro
-- políticas. Não é afrouxamento — é a mesma decisão da `0005`. O contato é do
-- CADASTRO, e o cadastro é do grupo; quem recorta por empresa é `partner_tenant`,
-- que não muda aqui. Duas empresas do mesmo grupo que atendem o mesmo cliente
-- veem a mesma lista de pessoas, e é isso que se quer: o comprador do cliente é o
-- mesmo comprador nas duas.
--
-- Consequência que precisa estar escrita: **o piso da prova negativa não muda**
-- (22 e 31), porque não há linha a recortar. Tabela com `tenant_id` nasceria com
-- o pacote completo e com o piso MEDIDO de novo — não é o caso, e o teste
-- `toda tabela com tenant_id tem RLS habilitado` descobre a lista no catálogo do
-- Postgres, então uma troca de camada aqui reprovaria lá, não em revisão.

-- fonte: propria — tabela `contatos` do legado Softlux (colunas `Con_*`), comparativo de Cadastros bloco 2 (Cowork, 2026-08-20)
-- tomado: nenhum
-- divergido: `ContactMech`/`PartyContactMech` do OFBiz não foi seguido — lá cada telefone e cada e-mail é uma LINHA tipada, ligada ao party por papel e com vigência, o que resolveria também os quatro telefones da `0021`; aqui a pessoa de contato é uma linha só com as colunas do legado, porque é o que a tela do comparativo mostra e o contrato vai publicar
CREATE TABLE partner_contacts (
  id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `ON DELETE CASCADE` como `partner_tenant` (0004): a pessoa de contato não
  -- existe fora do cadastro em que está. `SET NULL` deixaria contato órfão, que é
  -- linha que ninguém lista e ninguém apaga.
  partner_id      uuid         NOT NULL REFERENCES partners (id) ON DELETE CASCADE,
  name            varchar(160) NOT NULL,
  -- O vínculo da pessoa com o cliente (`Con_Vinculo`): "Comprador", "Esposa",
  -- "Arquiteto da obra". Texto livre e não lookup: no legado é digitado, o
  -- comparativo não mostra combo, e transformar em lista de apoio agora obrigaria
  -- a inventar o vocabulário — decisão que ninguém tomou. Vira `catalog_lookups`
  -- no dia em que a tela pedir combo.
  relationship    varchar(60),
  -- Os mesmos tipos da `0021`, e de propósito: telefone de contato e telefone de
  -- parceiro são o mesmo dado em lugares diferentes. Divergir no tamanho faria a
  -- migração do legado truncar de um lado e não do outro.
  mobile_phone    varchar(30),
  business_phone  varchar(30),
  email           varchar(160),
  -- Anotação sobre a PESSOA ("só atende de manhã"), separada de `partners.notes`,
  -- que é sobre o cadastro. `text` sem teto, mesma razão da `0023`.
  notes           text,
  -- A ordem que o operador arrastou na tela. `integer` e não a ordem física da
  -- tabela: sem isto a lista troca de ordem entre dois GET do mesmo parceiro, que
  -- é o defeito que `ORDER BY` explícito resolve em `variantesDe`.
  sort_order      integer      NOT NULL DEFAULT 0,
  active          boolean      NOT NULL DEFAULT true,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now()
);

-- O índice que a única consulta desta tabela usa: "os contatos DESTE parceiro, na
-- ordem da tela". `partner_id` na frente porque é o que recorta; `sort_order`
-- junto porque a leitura já sai ordenada e evita o sort em cima.
--
-- Não há índice por nome, e é a mesma regra da `0023`: nada aqui entra na
-- whitelist de `sortBy`/`filters` de `/api/partners`. Publicar o dado não é
-- publicar a consulta, e índice para consulta que o contrato não publica é custo
-- de escrita sem leitor.
CREATE INDEX ix_partner_contacts_partner ON partner_contacts (partner_id, sort_order);

-- Tabela nova precisa do GRANT explícito: o laço da `0002` percorre uma lista
-- FIXA de tabelas, escrita quando elas eram sete. Sem esta linha o runtime
-- (`cabinet_runtime`, membro de `cabinet_app`) responde `permission denied` na
-- primeira leitura — e o servidor sobe, e o `/health` passa.
GRANT SELECT, INSERT, UPDATE, DELETE ON partner_contacts TO cabinet_app;
