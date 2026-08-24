-- ============================================================================
-- O AJUSTE DA CONDIÇÃO DE PAGAMENTO POR GRUPO DE PRODUTO
--
-- Paga a última dívida do trilho G1 (api#161). A `0048` criou a condição, as
-- parcelas e a política por empresa, e escreveu no cabeçalho que o ajuste por
-- grupo ficava de fora porque grupo de produto não tinha id. A `0037` repetiu a
-- nota ao criar `partner_group_minimum`, dizendo em voz alta que a dívida do
-- `PaymentTermDto` "não é quitada aqui".
--
-- Agora é. `catalog_lookups` com `kind = 'GRUPO_PRODUTO'` é o id, o mesmo que
-- `QuoteItemDto.productGroupId` carrega, e o contrato publicou `groupAdjustments`
-- (web#329).
--
-- ## As duas colunas de percentual, e por que as DUAS
--
-- No legado `Fpgprod_desconto` e `Fpgprod_acrescimo` são o par que dá sentido à
-- linha: condição à vista desconta, condição em 6× acresce — o juro embutido, por
-- grupo. Guardar só o desconto perderia metade das 169 linhas na importação.
--
-- **O acréscimo ainda não tem onde pousar no DOCUMENTO, e isso está declarado no
-- contrato, não escondido aqui.** `quote_group_discounts` carimba desconto e nada
-- mais — e não por omissão nossa: `VendaDesconto` do legado também só tem
-- `VenDesc_DescontoPorc`/`_DescontoValor`. No legado, acréscimo por grupo nunca
-- foi carimbado em documento nenhum. Esta tabela é CADASTRO; onde o acréscimo
-- entra na conta do documento é decisão que ninguém tomou.
--
-- ## Esta linha é o PADRÃO, não o carimbo
--
-- O que vale no documento é `quote_group_discounts` (`VendaDesconto`), que já é
-- congelado na emissão. Trocar o ajuste aqui NÃO reescreve documento gravado — e
-- o legado não tem essa garantia: `frmPreview_orcamento` lê esta tabela na hora de
-- IMPRIMIR, então o orçamento impresso hoje sai diferente do de ontem sem ninguém
-- ter tocado no documento.
-- ============================================================================

-- fonte: propria — legado Softlux: `Forma_PagamentoGrupProd`, PK
--   `(Fpg_codigo, GrupoProduto_Codigo)`, colunas `Fpgprod_desconto` e
--   `Fpgprod_acrescimo` (169 linhas, com `Emp_codigo`)
-- tomado: a identidade é o PAR (condição, grupo) — não há id próprio, e é por isso
--   que a linha viaja EMBUTIDA no `PaymentTermDto`, como a parcela da `0048`
-- divergido: as SEIS colunas de desconto/acréscimo do CABEÇALHO da condição
--   (`Fpg_desconto`, `Fpg_acrescimo` e os pares `_lu`/`_ma`/`_se`) NÃO entram, e o
--   motivo é medido e não estético: `sql-do-codigo.sql:379-381` do executável são
--   três `UPDATE ... FROM` em massa que copiam `_lu` para o grupo 1, `_ma` para os
--   grupos 2..999 e `_se` para o grupo 1000. Elas são o GERADOR destas linhas, e
--   guardar os dois lados deixaria duas verdades sobre o mesmo número — mesma
--   decisão que a `0048` tomou com `Fpg_DiasPrimeiraParcela`. Divergimos também no
--   tipo: `float` no legado, inteiro com 4 casas implícitas aqui, porque a escala
--   é a mesma de `quotes.discount_percent` e float em conta de dinheiro é veto
CREATE TABLE payment_term_group_adjustments (
  tenant_id        uuid    NOT NULL REFERENCES tenants (id),
  payment_term_id  uuid    NOT NULL,
  -- `catalog_lookups` é tabela GLOBAL, sem `tenant_id` e sem RLS (a `0022` diz
  -- isso por escrito, e a `0037` repete no mesmo caso). FK SIMPLES, portanto —
  -- não há tenant para levar junto. Não é exceção à regra da FK composta: a regra
  -- vale entre tabelas POR EMPRESA, e esta ponta não é uma.
  product_group_id uuid    NOT NULL REFERENCES catalog_lookups (id),
  -- `Fpgprod_desconto` — int com 4 casas implícitas, `1000000` = 100%. MESMA
  -- escala de `payment_term_installments.percent` e de `quotes.discount_percent`.
  -- `0` é "sem desconto", e é dado: os três `UPDATE` do legado gravam zero
  -- explicitamente (`case when ... > 0 then ... else 0 end`), nunca NULL.
  discount_percent integer NOT NULL DEFAULT 0,
  -- `Fpgprod_acrescimo`, mesma escala.
  surcharge_percent integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- Tenant-first, e é a PK que entrega o índice obrigatório com `tenant_id` na
  -- frente. O par (condição, grupo) é a chave: um grupo aparece uma vez só na
  -- condição, como no legado — duas linhas do mesmo grupo não dizem qual ajuste
  -- vale, e o módulo devolve 400 antes de o banco precisar recusar.
  CONSTRAINT pk_payment_term_group_adjustments
    PRIMARY KEY (tenant_id, payment_term_id, product_group_id),
  -- COMPOSTA: sem `tenant_id` nas duas pontas, o ajuste da empresa A poderia
  -- pender da condição da empresa B. O RLS não pega isso — ele filtra LINHA e não
  -- valida REFERÊNCIA, e integridade referencial ignora política SEMPRE.
  -- `CASCADE` porque o ajuste não sobrevive à condição: ele é parte dela, e o
  -- `PUT` que substitui a condição inteira apaga e reinsere.
  CONSTRAINT fk_payment_term_group_adjustments_term
    FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms (tenant_id, id)
    ON DELETE CASCADE,
  -- Teto SÓ no desconto: acima de 100% ele faria a linha do grupo valer negativo.
  CONSTRAINT ck_payment_term_group_adjustments_desconto
    CHECK (discount_percent BETWEEN 0 AND 1000000),
  -- O acréscimo NÃO tem teto, e a assimetria é decisão: dobrar o preço de um grupo
  -- é estranho e é legítimo, e um teto inventado aqui recusaria dado real do
  -- legado no dia da importação. O piso existe porque acréscimo negativo é
  -- desconto escrito ao contrário, e a coluna do desconto está ao lado.
  CONSTRAINT ck_payment_term_group_adjustments_acrescimo
    CHECK (surcharge_percent >= 0),
  -- Um dos dois é ZERO. Não está decidido se o acréscimo incide antes ou depois do
  -- desconto, nem sobre qual base — mesma família do `ck_..._um_modo` da parcela,
  -- e, como lá, dado real do legado não é recusado: os três `UPDATE` em massa
  -- gravam sempre um dos dois zerado. Recusar deixa a falta visível em vez de
  -- fixar uma ordem de aplicação por omissão.
  CONSTRAINT ck_payment_term_group_adjustments_um_lado
    CHECK (discount_percent = 0 OR surcharge_percent = 0)
);

-- `DELETE` entra, ao contrário de `payment_terms`: o ajuste é parte da condição e
-- o `PUT` integral o apaga e reinsere, exatamente como a parcela da `0048`.
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_term_group_adjustments TO cabinet_app;

ALTER TABLE payment_term_group_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_term_group_adjustments FORCE ROW LEVEL SECURITY;

CREATE POLICY payment_term_group_adjustments_sel ON payment_term_group_adjustments FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_group_adjustments_ins ON payment_term_group_adjustments FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_group_adjustments_upd ON payment_term_group_adjustments FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY payment_term_group_adjustments_del ON payment_term_group_adjustments FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
