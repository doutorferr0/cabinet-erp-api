-- A etiqueta é objeto FÍSICO, e o que muda é o rolo de papel.
--
-- Fase A do G10 (issue #163), decisão do user em 2026-08-24. O contrato entrou
-- pela web#333.
--
-- ---------------------------------------------------------------------------
-- A CONTAGEM DE LINHAS DECIDIU ESTA TABELA, E DESFEZ A PRIMEIRA VERSÃO DELA
--
-- O legado tem DUAS maneiras de descrever uma etiqueta, e as duas estavam no
-- desenho aprovado. Uma delas nunca foi usada:
--
--   `EtiquetaPronta`      21 linhas   medidas da folha e da etiqueta
--   `Etiquetas`            0 linhas   o editor: modelo + SQL próprio
--   `Etiquetas_Campos`     0 linhas   campo posicionado (x, y, fonte, cor)
--   `Etiquetas_Textos`     0 linhas   texto fixo posicionado
--   `Etiqueta_Grupo`       0 linhas
--   `EtiquetaGrupoDet`     0 linhas
--
-- (medido em cabinet-erp-web/docs/legado/schema/bdprincipal-linhas.csv)
--
-- O editor de posicionamento livre existe há seis anos e **nunca gravou nada**.
-- As guardas deste repo teriam aprovado a tabela vazia sem uma palavra: elas
-- conferem RLS, política e procedência — forma, nunca povoamento. Quem porta
-- uma feature morta paga o preço inteiro dela e não recebe uso nenhum.
--
-- Fica só o que tem 21 linhas: a folha, as quatro margens, as colunas, o espaço
-- entre elas, a altura da etiqueta e qual campo vira código de barras.
--
-- ---------------------------------------------------------------------------
-- A LARGURA DA ETIQUETA NÃO É COLUNA
--
-- Ela é `(page_width_mm − margem esq − margem dir − (columns − 1) × gap) /
-- columns`, e é assim que o legado faz: `Etiquetas` guarda `etq_AlturaColunas`
-- e `etq_NumColunas`, e largura nenhuma. Guardar as duas coisas deixaria a folha
-- se contradizer com a etiqueta no dia em que uma mudasse sem a outra — e o
-- sintoma seria a última coluna saindo cortada, descoberto depois do rolo gasto.

-- fonte: propria — legado Softlux: `EtiquetaPronta` (15 colunas, 21 linhas) e
--   `Etiquetas` (18 colunas, 0 linhas), medidas em
--   cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv e -linhas.csv;
--   o motor é o QuickReport do binário (`Page.Columns`, `PaperSize = Custom`)
-- tomado: a geometria em MILÍMETROS e os defaults da instalação — folha 210×297,
--   as quatro margens em 10, uma coluna, espaço zero, altura 100. Etiqueta é
--   papel comprado por medida, e milímetro é a unidade em que o insumo é vendido
-- divergido: sem `etq_SQL`. O legado guarda a QUERY da etiqueta numa
--   `varchar(2000)` e a executa — aqui isso seria injeção por construção, e
--   passaria por cima do recorte por empresa que o resto do repo inteiro
--   sustenta. O que a etiqueta imprime é do renderizador, não do dado.
--   Sem `EtqPront_Porta` (porta serial da impressora): é config da MÁQUINA de
--   quem imprime, e este servidor devolve PDF, não fala com impressora.
--   Sem `EtqPront_MargemEsqZebra` e `EtqPront_EspacoEntreEtiquetaHorizontal`:
--   ajuste de impressora térmica Zebra, que não tem uso medido nas 21 linhas.
--   E `etq_Tabela` vira `target` com CHECK de um valor só — o legado aceita
--   qualquer nome de tabela ali, e nome de tabela vindo do cliente é a mesma
--   porta do `etq_SQL` com outra fechadura.
CREATE TABLE label_layouts (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- `etq_NomeModelo`.
  name varchar(60) NOT NULL,
  -- `etq_Tabela`. Hoje só produto do catálogo — `FrmSelEtiqFornecedor` do
  -- legado. Alvo novo entra por migração, junto do caminho que o imprime.
  target varchar(20) NOT NULL DEFAULT 'PRODUCT' CONSTRAINT ck_label_layouts_target
    CHECK (target IN ('PRODUCT')),

  -- Geometria. `numeric`, nunca float: meio milímetro de erro acumulado em
  -- quatro colunas é a última etiqueta saindo fora da folha, e ponto flutuante
  -- é veto neste repo pela mesma razão em que ele é veto no dinheiro.
  page_width_mm numeric(7, 2) NOT NULL DEFAULT 210,
  page_height_mm numeric(7, 2) NOT NULL DEFAULT 297,
  margin_top_mm numeric(7, 2) NOT NULL DEFAULT 10,
  margin_bottom_mm numeric(7, 2) NOT NULL DEFAULT 10,
  margin_left_mm numeric(7, 2) NOT NULL DEFAULT 10,
  margin_right_mm numeric(7, 2) NOT NULL DEFAULT 10,
  -- `etq_NumColunas`.
  columns integer NOT NULL DEFAULT 1,
  -- `etq_EspacoColunas`.
  column_gap_mm numeric(7, 2) NOT NULL DEFAULT 0,
  -- `etq_AlturaColunas` — a altura de UMA etiqueta, não da folha.
  label_height_mm numeric(7, 2) NOT NULL DEFAULT 100,

  -- `EtqPront_codigobarra`, com vocabulário fechado no lugar do `varchar(50)`
  -- livre. `NULL` é etiqueta sem código de barras, que é o caso das 21 linhas
  -- em que a coluna está vazia.
  barcode_field varchar(20) CONSTRAINT ck_label_layouts_barcode_field
    CHECK (barcode_field IS NULL OR barcode_field IN ('code', 'barcode')),

  -- Um padrão por empresa. A unicidade é PARCIAL, mais abaixo: `UNIQUE` cheio
  -- proibiria o segundo `false`, que é o caso normal.
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pk_label_layouts PRIMARY KEY (tenant_id, id),
  CONSTRAINT uq_label_layouts_name UNIQUE (tenant_id, name),

  -- A grade tem de caber na folha, e o banco é quem recusa.
  --
  -- A borda também confere, para responder 400 com mensagem em vez de 500 — mas
  -- a regra mora aqui porque handler não é o único caminho até a tabela: seed,
  -- ETL e correção manual entram por baixo dele. Guarda que só existe no
  -- handler é guarda que o `psql` do dia do incidente não tem.
  CONSTRAINT ck_label_layouts_cabe_na_largura CHECK (
    margin_left_mm + margin_right_mm + (columns - 1) * column_gap_mm < page_width_mm
  ),
  CONSTRAINT ck_label_layouts_cabe_na_altura CHECK (
    margin_top_mm + margin_bottom_mm + label_height_mm <= page_height_mm
  ),
  CONSTRAINT ck_label_layouts_columns CHECK (columns BETWEEN 1 AND 20),
  CONSTRAINT ck_label_layouts_medidas_positivas CHECK (
    page_width_mm > 0 AND page_height_mm > 0 AND label_height_mm > 0
      AND margin_top_mm >= 0 AND margin_bottom_mm >= 0
      AND margin_left_mm >= 0 AND margin_right_mm >= 0 AND column_gap_mm >= 0
  )
);

-- UM padrão por empresa. Índice único PARCIAL: ele só enxerga as linhas
-- marcadas, então o resto pode ser `false` à vontade. Trocar o padrão é
-- desmarcar e marcar na mesma transação — é troca, não acúmulo.
CREATE UNIQUE INDEX uq_label_layouts_padrao ON label_layouts (tenant_id, target)
  WHERE is_default;

-- A listagem lê os ativos da empresa em ordem de nome.
CREATE INDEX ix_label_layouts_nome ON label_layouts (tenant_id, active, name);

-- Sem `DELETE`: ver `active` acima. A regra é do banco, não do handler.
GRANT SELECT, INSERT, UPDATE ON label_layouts TO cabinet_app;

ALTER TABLE label_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE label_layouts FORCE ROW LEVEL SECURITY;

CREATE POLICY label_layouts_sel ON label_layouts FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY label_layouts_ins ON label_layouts FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY label_layouts_upd ON label_layouts FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY label_layouts_del ON label_layouts FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
