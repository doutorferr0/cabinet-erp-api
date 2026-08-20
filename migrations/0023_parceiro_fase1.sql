-- Fase 1 do comparativo Softlux × Cabinet: seis campos que o operador preenche
-- hoje e o cadastro não tinha onde guardar.
--
-- Mesma classe do defeito do Celular (#37, migração `0021`): o formulário do
-- legado pede Inscrição Estadual, Categoria, Indicador, Observação e as redes; o
-- corpo do POST/PUT é montado a partir do contrato; campo sem lastro é descartado
-- no caminho, sem erro e sem aviso. A diferença é que aqui o levantamento veio do
-- comparativo de telas (Cadastros, 2026-08-20), não de um par ao vivo.
--
-- `partners` é tabela da ORGANIZAÇÃO — não tem `tenant_id`, como `employees` e
-- `catalog_lookups`. Não há pacote de RLS a acrescentar: quem recorta por empresa
-- é `partner_tenant`, e ela não muda. As duas FKs novas apontam para tabelas da
-- MESMA camada (ORG), então também não há FK composta a montar — a regra da
-- `0005` vale para tabela COM `tenant_id`, e nenhuma das três tem.
--
-- Sem índice, e é decisão, não esquecimento: nenhum dos seis entra na whitelist
-- de `sortBy`/`filters` de `/api/partners` (publicar o dado ≠ publicar a
-- consulta — decisão de `web#246`). `ix_partners_parent` existe porque `parentId`
-- É filtrável; `category_id` e `specifier_id` não são, e os JOINs que trazem
-- `categoryName`/`specifierName` batem na PK do outro lado, não nestas colunas.
-- Índice para consulta que o contrato não publica é custo de escrita sem leitor.
--
-- Colunas novas em tabela existente, então a procedência é das COLUNAS e fica
-- aqui em cima: a guarda (`pnpm check:procedencia`) só olha `CREATE TABLE`.
--
-- fonte: OFBiz applications/datamodel/entitydef/party-entitymodel.xml — PartyIdentification/PartyClassification/PartyRelationship (Apache-2.0)
-- tomado: documento fiscal, classificação e indicação são ATRIBUTOS do party ligados por chave, não texto solto: identificação tem tipo, classificação aponta para um grupo cadastrado, e indicação é party→party
-- divergido: coluna fixa em vez de linha tipada — `PartyIdentification` guarda N documentos por tipo, `PartyClassification` tem vigência (`fromDate`/`thruDate`) e `PartyRelationship` tipa a relação por papel; aqui o contrato publica DOIS documentos, UMA categoria sem histórico e UM especificador
ALTER TABLE partners
  -- Inscrição Estadual (`Cli_IE_rg` / `For_IE` no legado). `varchar(30)` e não
  -- numérico: o campo carrega `ISENTO` em boa parte das linhas, e as UFs formatam
  -- de jeitos diferentes (com ponto, com barra, com dígito verificador colado).
  -- Guardar como veio é o que permite migrar o legado sem perder linha.
  ADD COLUMN state_registration            varchar(30),
  -- Inscrição de Produtor Rural (`Cli_IEProdRural`). Coluna PRÓPRIA e não um
  -- segundo uso da de cima: são dois documentos que coexistem na mesma ficha, e
  -- o formulário mostra os dois campos lado a lado.
  ADD COLUMN rural_producer_registration   varchar(30),
  -- Categoria do parceiro (`CatCli_Codigo`), lista de apoio como as três de
  -- `products` (`product_type_id`, `brand_id`, `factory_id`) — mesmo precedente,
  -- mesma forma, sem `ON DELETE`: apagar categoria em uso é recusado pelo banco,
  -- não convertido em nulo silencioso.
  --
  -- A FK não sabe conferir o `kind` do lookup, e isso é dívida herdada do
  -- precedente: nada no banco impede apontar `category_id` para uma linha de
  -- `kind='MARCA'`. Quem recusa é o servidor, na escrita.
  ADD COLUMN category_id                   uuid REFERENCES catalog_lookups (id),
  -- Especificador (`Ind_codigo`): o profissional que indicou a obra. **NÃO é
  -- `parent_id`** — `parent_id` é hierarquia de cadastro (escritório ↔
  -- profissional dele) e continua intocado. Os dois coexistem na mesma linha, e o
  -- mesmo cliente pode ter pai nenhum e especificador sim.
  ADD COLUMN specifier_id                  uuid REFERENCES partners (id) ON DELETE SET NULL,
  -- Observação livre (`Cli_OBS` / `for_obs`). `text` sem teto: é campo de
  -- anotação do operador, e truncar anotação é perder o motivo pelo qual alguém
  -- escreveu ali.
  ADD COLUMN notes                         text,
  -- Redes sociais (`Cli_Facebook` etc.). `varchar(120)` cabe URL de perfil e
  -- também o `@handle` solto, que é como metade do legado guarda.
  ADD COLUMN facebook                      varchar(120),
  ADD COLUMN instagram                     varchar(120),
  -- Espelha `ck_partners_pai_nao_e_ele_mesmo`: laço de um nó só barrado no banco.
  -- Diferente do pai, aqui NÃO há checagem de laço maior no servidor — indicação
  -- não é árvore que se percorra (A indica B, B indica A é situação real: dois
  -- profissionais que se indicam), então só o auto-laço é erro.
  ADD CONSTRAINT ck_partners_especificador_nao_e_ele_mesmo
    CHECK (specifier_id IS NULL OR specifier_id <> id);
