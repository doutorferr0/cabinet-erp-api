-- A regra fiscal, redesenhada. A tabela do legado NÃO migra.
--
-- A tela do legado (`topicos/transcricaosoftlux.md` §6.5, bloco "Busca
-- automática dos Impostos da NFe vinculada ao NCM") resolve imposto pela
-- combinação **NCM × Operação × CFOP × Consumidor Final × UF**. Essa chave é o
-- que se toma dela, e é o único pedaço que sobrevive: a mesma transcrição
-- registra que **nenhum grupo IBS/CBS aparece** ali. O legado é pré-Reforma por
-- construção — ele não tem onde guardar os dois tributos que passam a ser
-- obrigatórios, e uma migração de dados traria a chave junto com um vazio que
-- teria de ser preenchido à mão de qualquer jeito.
--
-- ---------------------------------------------------------------------------
-- O PRAZO, MEDIDO EM 22/08/2026 — e ele mudou desde o registro da memória
--
-- `topicos/conformidade-fiscal-br.md` (2026-06-18) registra "NFe sem IBS/CBS
-- rejeitada em 03/08/2026". Essa data JÁ PASSOU, e o que aconteceu nela não foi
-- o que estava previsto: o **Ato Conjunto RFB/CGIBS nº 1/2026** adiou as REGRAS
-- DE VALIDAÇÃO (a UB12-10, "Rejeição: IBS/CBS não informado"), e o documento
-- deixou de ser rejeitado por falta dos grupos. A Receita e o CGIBS anunciaram
-- "suspensão" em 01/08 e se corrigiram em 06/08: **a obrigação de preencher não
-- foi prorrogada** — só a rejeição automática saiu, e o não preenchimento segue
-- sujeito a multa pela regulamentação do IBS/CBS.
--
-- Por que isso importa para o desenho e não é só nota de rodapé: a urgência
-- deixou de ser a DATA e passou a ser a ESTRUTURA. Não há mais um dia em que
-- tudo quebra; há uma obrigação contínua que o schema tem de conseguir
-- expressar. Daí as colunas dos dois regimes conviverem ABAIXO, lado a lado, em
-- vez de as novas substituírem as velhas: durante a transição a mesma operação
-- informa ICMS/IPI/PIS/COFINS *e* IBS/CBS, e um schema que trocasse um pelo
-- outro obrigaria a reescrever tudo de novo no fim do período.
-- ---------------------------------------------------------------------------
--
-- **O QUE ESTA MIGRAÇÃO NÃO DECIDE.** Nenhuma alíquota entra aqui — nem em
-- seed, nem em DEFAULT, nem em CHECK que insinue valor. A pergunta #5 do hub
-- ("há contador/consultor fiscal para validar CBS/IBS?") segue EM ABERTO, e o
-- legado mostra o tamanho do que se decide errado: `Cus_TributacaoICMS` ramifica
-- o cálculo de ICMS em SETE caminhos, com ST em **317 de 385** perfis de custo.
-- Estrutura é decidível sem contador; conteúdo não é. A issue #113 fica ABERTA
-- até os casos dele entrarem.

-- fonte: OFBiz applications/datamodel/entitydef/accounting-entitymodel.xml — TaxAuthorityRateProduct (Apache-2.0)
-- tomado: alíquota é LINHA de uma tabela de regra resolvida por combinação
--   (autoridade fiscal × categoria de produto × tipo de imposto), com vigência
--   própria — nunca coluna no produto. É o mesmo formato a que a tela do legado
--   chegou por outro caminho, e é o que permite a mesma peça ser tributada de
--   dois jeitos em UFs diferentes sem duplicar o cadastro.
-- divergido: a chave de resolução é a do legado brasileiro (NCM × operação ×
--   CFOP × consumidor final × UF), não a `taxAuthGeoId`+`productCategoryId` de
--   lá — NCM é classificação fiscal nacional e não categoria comercial, e
--   "consumidor final" não tem equivalente no modelo americano. E as colunas de
--   tributo são DUAS FAMÍLIAS lado a lado (legado + Reforma) em vez de um
--   `taxAuthorityRateTypeId` genérico por linha: o genérico obrigaria N linhas
--   para a mesma operação e tornaria impossível o CHECK que exige coerência
--   interna entre alíquota de ST e MVA.
CREATE TABLE tax_rules (
  tenant_id      uuid        NOT NULL REFERENCES tenants (id),
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),

  -- ---------------------------------------------------------- a chave -------
  -- NCM é NOT NULL e não há linha coringa, e isto é decisão consciente: regra
  -- genérica exige PRECEDÊNCIA (qual vence quando duas casam), e precedência
  -- fiscal errada é justamente o que o contador existe para decidir. Resolução
  -- EXATA não tem essa pergunta — casa ou não casa. Coringa entra depois, com
  -- quem souber ordenar.
  ncm            varchar(8)  NOT NULL,
  -- A operação (venda, devolução, transferência, bonificação, remessa…) vem de
  -- `catalog_lookups` com kind `OPERACAO_FISCAL`, e NÃO de um CHECK com lista
  -- fechada aqui. Fechar a lista seria adivinhar o vocabulário do legado, que a
  -- transcrição mostra como COMBO e não enumera; e lookup é a porta que aceita
  -- vocabulário novo sem PR de contrato no front (ADR-011). FK simples porque
  -- `catalog_lookups` é da organização, como `services`.
  operation_id   uuid        NOT NULL REFERENCES catalog_lookups (id),
  cfop           varchar(4)  NOT NULL REFERENCES cfop (code),
  -- Consumidor final muda a tributação (DIFAL, ST) e é da OPERAÇÃO, não do
  -- parceiro: o mesmo cliente compra para revenda hoje e para uso amanhã.
  final_consumer boolean     NOT NULL,
  -- UF de DESTINO da operação. Duas letras, maiúsculas, sem 'EX' — operação com
  -- o exterior se distingue pelo âmbito do CFOP (3xxx/7xxx), que já é coluna
  -- própria em `cfop`, e repetir isso aqui criaria duas verdades sobre o mesmo
  -- fato.
  uf             char(2)     NOT NULL,

  -- ------------------------------------------- regime legado (transição) ----
  -- Percentuais com QUATRO casas implícitas, na escala da casa: 10000 = 1% e
  -- 1000000 = 100%, igual a `quotes.discount_percent` (0007) e à probabilidade
  -- do CRM (0010). Inteiro pelo mesmo motivo que dinheiro é inteiro — float em
  -- alíquota erra centavo por linha e a apuração fecha errada no mês.
  icms_cst              varchar(3),
  icms_rate             integer,
  -- Redução de BASE, não de alíquota. São coisas diferentes e o legado guarda
  -- as duas: 30% de redução de base com alíquota de 18% não é 12,6% de alíquota
  -- quando há ST no meio.
  icms_base_reduction   integer,
  icms_st_mva           integer,
  icms_st_rate          integer,
  ipi_cst               varchar(3),
  ipi_rate              integer,
  pis_rate              integer,
  cofins_rate           integer,

  -- ------------------------------------------------ Reforma: IBS e CBS ------
  -- O par que o legado não tem e que esta tabela existe para carregar. Nulos
  -- HOJE porque ninguém validou os valores; a coluna existir é o ponto — quando
  -- o contador entrar, é seed, não migração de estrutura.
  --
  -- Referência de ordem de grandeza para o período de teste de 2026, registrada
  -- em `topicos/conformidade-fiscal-br.md` e NÃO semeada aqui: CBS 0,9% e
  -- IBS 0,1%. Estão no comentário porque são dado público de referência; ficam
  -- fora do DEFAULT porque DEFAULT vira valor real sem ninguém decidir.
  ibs_cst               varchar(3),
  ibs_rate              integer,
  ibs_base_reduction    integer,
  cbs_cst               varchar(3),
  cbs_rate              integer,
  cbs_base_reduction    integer,

  -- ------------------------------------------------------- vigência ---------
  -- Alíquota TEM vigência — é o que a Reforma torna inescapável, com transição
  -- ano a ano até 2033. `valid_to` nulo = vigente. Mesma forma que
  -- `project-core` já registrou para preço ("preço tem vigência, histórico, não
  -- coluna").
  valid_from     date        NOT NULL,
  valid_to       date,

  active         boolean     NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pk_tax_rules PRIMARY KEY (tenant_id, id),
  CONSTRAINT ck_tax_rules_ncm CHECK (ncm ~ '^[0-9]{8}$'),
  CONSTRAINT ck_tax_rules_uf CHECK (uf ~ '^[A-Z]{2}$'),
  CONSTRAINT ck_tax_rules_vigencia CHECK (valid_to IS NULL OR valid_to >= valid_from),
  -- Percentual não negativo e com teto. MVA passa de 100% na vida real (é
  -- margem presumida), por isso o teto dele é dez vezes maior — teto igual ao
  -- dos outros recusaria linha legítima.
  CONSTRAINT ck_tax_rules_percentuais CHECK (
    COALESCE(icms_rate, 0)           BETWEEN 0 AND 1000000 AND
    COALESCE(icms_base_reduction, 0) BETWEEN 0 AND 1000000 AND
    COALESCE(icms_st_rate, 0)        BETWEEN 0 AND 1000000 AND
    COALESCE(ipi_rate, 0)            BETWEEN 0 AND 1000000 AND
    COALESCE(pis_rate, 0)            BETWEEN 0 AND 1000000 AND
    COALESCE(cofins_rate, 0)         BETWEEN 0 AND 1000000 AND
    COALESCE(ibs_rate, 0)            BETWEEN 0 AND 1000000 AND
    COALESCE(ibs_base_reduction, 0)  BETWEEN 0 AND 1000000 AND
    COALESCE(cbs_rate, 0)            BETWEEN 0 AND 1000000 AND
    COALESCE(cbs_base_reduction, 0)  BETWEEN 0 AND 1000000
  ),
  CONSTRAINT ck_tax_rules_mva CHECK (
    COALESCE(icms_st_mva, 0) BETWEEN 0 AND 10000000
  ),
  -- ST sem MVA é regra pela metade: a base da substituição não sai do nada.
  -- Este é o único CHECK que fala de CONTEÚDO, e fala de COERÊNCIA interna, não
  -- de valor — não depende de contador para estar certo.
  CONSTRAINT ck_tax_rules_st_completa CHECK (
    (icms_st_rate IS NULL AND icms_st_mva IS NULL) OR
    (icms_st_rate IS NOT NULL AND icms_st_mva IS NOT NULL)
  )
);

-- A regra vigente é ÚNICA por combinação, e é isso que dispensa precedência.
-- Índice PARCIAL sobre `active`: linha desativada pode conviver com a que a
-- substituiu, e histórico não pode brigar com o presente pela mesma chave.
-- `tenant_id` na frente porque toda consulta chega recortada pelo RLS.
CREATE UNIQUE INDEX ux_tax_rules_chave_vigente
  ON tax_rules (tenant_id, ncm, operation_id, cfop, final_consumer, uf, valid_from)
  WHERE active;

-- O caminho da RESOLUÇÃO: a consulta do motor entra por aqui, e a tela da FASE C
-- busca regra por NCM pelo mesmo índice.
CREATE INDEX ix_tax_rules_resolucao ON tax_rules (tenant_id, ncm, uf) WHERE active;

GRANT SELECT, INSERT, UPDATE, DELETE ON tax_rules TO cabinet_app;

ALTER TABLE tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_rules FORCE ROW LEVEL SECURITY;

CREATE POLICY tax_rules_sel ON tax_rules FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tax_rules_ins ON tax_rules FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tax_rules_upd ON tax_rules FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY tax_rules_del ON tax_rules FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
