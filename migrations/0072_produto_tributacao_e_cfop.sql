-- O produto ganha a aba `Tributação`, e o CFOP vira tabela.
--
-- Origem, NCM e CEST estão na tela do legado desde sempre (aba 5 do cadastro de
-- produto, `topicos/transcricaosoftlux.md` §6.5) e não existem em lugar nenhum
-- do Cabinet. Sem eles não há o que resolver: a regra fiscal do legado é uma
-- BUSCA por NCM, e um produto sem NCM não acha linha nenhuma.
--
-- ---------------------------------------------------------------------------
-- POR QUE ESTA MIGRAÇÃO ENTRA SEM ROTA NENHUMA
--
-- O contrato (`contracts/openapi-v1.json`, cópia da `main` do `cabinet-erp-web`)
-- não declara nada fiscal: medido em 22/08/2026, ZERO ocorrências de `ncm`,
-- `cest`, `cfop`, `origin`, `tax`, `ibs` ou `cbs` no arquivo inteiro. Pela REGRA
-- DA FASE, rota que não está no contrato não existe, e campo que ele não declara
-- o serializador do Fastify apaga em SILÊNCIO.
--
-- O bloqueio do contrato impede a ROTA. Não impede o schema, o isolamento nem a
-- bateria. Precedente do user, 2026-08-20: "faça a 38 mesmo sem a 250". A dívida
-- está na issue #113, ABERTA, com a lista do que falta e quem herda.
--
-- **O que este arquivo NÃO decide, dito por escrito:** as ALÍQUOTAS. Nenhuma
-- entra aqui, nem em seed, nem em DEFAULT. A pergunta #5 do hub ("há contador
-- para validar CBS/IBS?") segue em aberto, e `Cus_TributacaoICMS` do legado
-- ramifica ICMS em SETE caminhos com ST em 317 de 385 perfis. Estrutura é
-- decidível sem contador; conteúdo não é.
-- ---------------------------------------------------------------------------

-- ------------------------------------------- a tributação do produto --------
--
-- **Por que em `product_tenant` e não em `products`.** É a decisão gravada em
-- `project-core` @modelagem: "product_tenant (estoque + preço + FISCAL por
-- empresa)". O trade-off é real e fica registrado: NCM é classificação da
-- MERCADORIA e não muda entre empresas do mesmo grupo, então guardá-lo por
-- empresa admite que a Vertz e a Via HF classifiquem a mesma peça de dois
-- jeitos — o que é erro de cadastro, não recurso. O que de fato varia por
-- empresa é o REGIME (Simples × regular, UF de origem), e é ele que decide a
-- regra. Mantido por empresa porque a alternativa (NCM na `products`, regime na
-- `product_tenant`) parte o mesmo bloco da tela em duas escritas, e a FORMA
-- dessa escrita é do contrato, que ainda não falou. Se a FASE A publicar a aba
-- inteira num PUT só de produto, esta escolha reaparece — e mover coluna para
-- CIMA (por empresa → da organização) é migração de correção com deduplicação,
-- não `ALTER`.

-- Origem da mercadoria: tabela A da NT 2013.005 da Receita, valores 0 a 8.
-- É enum FECHADO e público (0 nacional … 8 nacional com conteúdo de importação
-- acima de 70%), por isso vive como CHECK e não como `catalog_lookups`: lookup é
-- para lista que o operador edita, e esta o operador não pode editar.
ALTER TABLE product_tenant ADD COLUMN origin smallint;

-- NCM: 8 dígitos, SEM máscara — o legado e a tela mostram `0000.00.00`, mas
-- ponto guardado é ponto que volta em toda comparação. Mesma decisão do CNPJ da
-- casa (`varchar(14)`, sem máscara): normalizar é do servidor. O CHECK recusa o
-- que passar pela borda por outro caminho — migração, seed ou ETL.
ALTER TABLE product_tenant ADD COLUMN ncm varchar(8);

-- CEST: 7 dígitos, sem máscara (`00.000.00` na tela). Só faz sentido para
-- mercadoria sujeita a Substituição Tributária — nulo é o caso COMUM, não a
-- exceção, e por isso não há NOT NULL nem DEFAULT.
ALTER TABLE product_tenant ADD COLUMN cest varchar(7);

ALTER TABLE product_tenant
  ADD CONSTRAINT ck_product_tenant_origin CHECK (origin IS NULL OR origin BETWEEN 0 AND 8),
  ADD CONSTRAINT ck_product_tenant_ncm CHECK (ncm IS NULL OR ncm ~ '^[0-9]{8}$'),
  ADD CONSTRAINT ck_product_tenant_cest CHECK (cest IS NULL OR cest ~ '^[0-9]{7}$');

-- A busca da regra parte do NCM, e a listagem de produto por NCM é a tela da
-- FASE C. `tenant_id` na frente porque toda consulta já chega recortada pelo
-- RLS — índice que não começa pelo recorte não é usado por ele.
CREATE INDEX ix_product_tenant_ncm ON product_tenant (tenant_id, ncm);

-- ------------------------------------------------------- o CFOP -------------

-- fonte: propria — tabela oficial de CFOP (Convênio S/Nº de 1970, Ajuste SINIEF
--   11/89 e alterações), dado público da Receita/CONFAZ
-- tomado: nenhum
-- divergido: nenhum — não há modelagem a tomar de terceiro aqui. O CFOP é uma
--   lista fechada e nacional, e a única decisão de desenho é NÃO ser por
--   empresa: a mesma "5102" significa a mesma coisa em toda a federação, e
--   copiá-la por empresa criaria N verdades para um número que tem uma só.
--   Fica FORA de `catalog_lookups` pelo mesmo motivo de `origin`: lookup é
--   lista que o operador edita, e esta ele não edita — ela chega por seed
--   versionado do dado oficial, nunca por digitação (`project-core` @regras,
--   3ª rodada de fontes: "tabelas oficiais NCM/CEST/CFOP/CST entram por seed
--   versionado, não por digitação").
CREATE TABLE cfop (
  -- O código É a chave. 4 dígitos, e o primeiro carrega o sentido e o âmbito:
  -- 1/2/3 = entrada, 5/6/7 = saída; 1 e 5 internos, 2 e 6 interestaduais,
  -- 3 e 7 com o exterior. As duas colunas abaixo são esse dígito DERIVADO e
  -- materializado, para a regra poder filtrar sem fatiar string.
  code        varchar(4)   NOT NULL,
  description varchar(300) NOT NULL,
  -- 'in' | 'out' — entrada ou saída. Texto e não enum: `erasableSyntaxOnly`
  -- proíbe enum no TS e o CHECK aqui já fecha o domínio no banco.
  direction   varchar(3)   NOT NULL,
  -- 'internal' | 'interstate' | 'foreign'
  scope       varchar(10)  NOT NULL,
  active      boolean      NOT NULL DEFAULT true,
  created_at  timestamptz  NOT NULL DEFAULT now(),
  updated_at  timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT pk_cfop PRIMARY KEY (code),
  CONSTRAINT ck_cfop_code CHECK (code ~ '^[1-7][0-9]{3}$'),
  CONSTRAINT ck_cfop_direction CHECK (direction IN ('in', 'out')),
  CONSTRAINT ck_cfop_scope CHECK (scope IN ('internal', 'interstate', 'foreign')),
  -- O primeiro dígito e as duas colunas não podem divergir. Sem isto, uma linha
  -- "5102 / entrada" entra calada e a regra passa a resolver pelo sentido
  -- errado — o tipo de defeito que só aparece na apuração, meses depois.
  CONSTRAINT ck_cfop_digito_bate_com_sentido CHECK (
    (left(code, 1) IN ('1', '2', '3') AND direction = 'in') OR
    (left(code, 1) IN ('5', '6', '7') AND direction = 'out')
  ),
  CONSTRAINT ck_cfop_digito_bate_com_ambito CHECK (
    (left(code, 1) IN ('1', '5') AND scope = 'internal') OR
    (left(code, 1) IN ('2', '6') AND scope = 'interstate') OR
    (left(code, 1) IN ('3', '7') AND scope = 'foreign')
  )
);

CREATE INDEX ix_cfop_direction_scope ON cfop (direction, scope) WHERE active;

-- Sem `tenant_id`, e é o desenho: tabela NACIONAL, como `services` é da
-- organização. Tabela sem `tenant_id` é tabela que a bateria de isolamento não
-- cobra — e a lista dela é DESCOBERTA no catálogo do Postgres, então se um dia
-- o CFOP virar por empresa, o teste reprova até que o RLS venha junto.
-- Sem `DELETE` no GRANT: CFOP que já foi usado num documento não sai da tabela,
-- ele sai de circulação por `active = false`. Apagar deixaria documento emitido
-- apontando para o nada.
GRANT SELECT, INSERT, UPDATE ON cfop TO cabinet_app;
