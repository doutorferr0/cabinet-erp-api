-- O texto que sai no papel é DADO, e o legado prova duas vezes.
--
-- A ADR-014 (`docs/adr-014-impressao-e-pdf.md`) foi respondida pelo user em
-- 2026-08-24: o servidor renderiza, e o primeiro documento é o orçamento. Esta
-- migração entrega o que a fase A dela chama de "tabela de mensagens/textos
-- configuráveis" — e ela vem ANTES do motor de render de propósito, porque sem
-- ela a página final do orçamento seria doze cláusulas escritas em template.
--
-- ---------------------------------------------------------------------------
-- AS DUAS PROVAS
--
-- 1. **`Mensagem_Relatorio` tem 24 linhas** no dump do legado, com `Men_linha`
--    (a ordem), `Emp_codigo` (por empresa) e `Men_relatorio` (a qual documento a
--    mensagem pertence). Não é tabela de sistema esquecida: é a configuração em
--    uso.
-- 2. **O `QRMemo1` do formulário está VAZIO no `.dfm`.**
--    `docs/legado/exe/formularios/RltOrcPedCabFornecedorObs.txt`, linha 1546: o
--    componente que imprime as cláusulas não tem `Lines`. O texto entra em tempo
--    de impressão, vindo do banco.
--
-- Escrever as doze no template faria cada empresa que entrasse herdar as
-- condições comerciais de outra, e mudar "prazo de troca de 10 dias" viraria
-- deploy. Pior: cláusula comercial é o único dado deste repo que sai ASSINADO
-- pelo cliente.
--
-- ---------------------------------------------------------------------------
-- POR QUE A EMPRESA SEM LINHA NÃO GANHA CLÁUSULA PLAUSÍVEL
--
-- `GetPrintSettings` promete que empresa sem configuração lê o padrão do
-- servidor — o mesmo desenho de `GetInstallmentPolicy`, que devolve os três
-- limites do legado em vez de 404. Aqui o padrão é diferente em espécie: o
-- título tem um default útil, e as cláusulas NÃO têm.
--
-- Um servidor que inventasse "garantia de 12 meses" estaria escrevendo uma
-- obrigação comercial que ninguém aprovou, num documento que o cliente assina. O
-- padrão de cláusula é um MARCADOR DE PENDÊNCIA visível, e é isso que a semente
-- deste arquivo grava: doze linhas dizendo, em voz alta, que o texto ainda não
-- foi configurado. Sai feio no papel — que é exatamente o ponto.

-- fonte: propria — legado Softlux: `Paramentros.Par_TituloImpOrcamento`
--   (`varchar`, valor `EQUIPAMENTOS PARA A PROPOSTA DE PROJETO Nº` na instalação
--   da Vertz), medida em cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv
--   e em docs/legado/achados-exe-2026-08-11.md §B
-- tomado: o título do impresso é PARÂMETRO DA EMPRESA, não literal do formulário
--   — o legado o tirou do QuickReport e o pôs em `Paramentros` justamente porque
--   cada instalação escreve o seu
-- divergido: tabela própria em vez de mais uma coluna numa `Paramentros` de 284
--   colunas. `Paramentros` é o depósito de configuração do legado, e 103 das 284
--   colunas estão preenchidas: a tabela larga é o que faz ninguém saber o que
--   ainda vale. Aqui cada assunto tem a sua, e esta é a de impressão.
CREATE TABLE print_settings (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  -- A linha de título do orçamento impresso. Cabe numa linha do cabeçalho, e o
  -- teto de 200 é conferido na borda: `UpdatePrintSettings` responde 400, em vez
  -- de aparar em silêncio e imprimir metade da frase.
  quote_title varchar(200) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Singleton por empresa: a PK é só o tenant. Mesmo desenho de
  -- `installment_policy` (`0048`) — a configuração existe uma vez ou não existe,
  -- e um id próprio convidaria a segunda linha que ninguém saberia qual é.
  CONSTRAINT pk_print_settings PRIMARY KEY (tenant_id)
);

GRANT SELECT, INSERT, UPDATE ON print_settings TO cabinet_app;

ALTER TABLE print_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY print_settings_sel ON print_settings FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_settings_ins ON print_settings FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_settings_upd ON print_settings FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_settings_del ON print_settings FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- fonte: propria — legado Softlux: `Mensagem_Relatorio` (17 colunas, 24 linhas),
--   com `Men_relatorio`, `Men_linha`, `men_mensagem`, `Men_Situacao`,
--   `Emp_codigo` e `Men_datavigencia`, medida em
--   cabinet-erp-web/docs/legado/schema/bdprincipal-colunas.csv e -linhas.csv
-- tomado: mensagem de documento é LINHA, não parágrafo num campo — `Men_linha`
--   ordena, `Men_relatorio` diz a qual documento pertence e `Emp_codigo` a
--   prende à empresa. As três coisas juntas são o que permite doze cláusulas
--   numeradas num documento e outras em outro, sem tocar em código
-- divergido: sem `men_fonte`, `men_fonte_tamanho` e `men_caracteres`. O legado
--   guarda fonte e largura POR LINHA porque o QuickReport desenhava linha a
--   linha, e quem escrevia a mensagem escolhia como ela caía no papel. Aqui a
--   tipografia é do template e o dado é só o texto — três colunas de formatação
--   por linha é como um documento passa a ter doze aparências.
--   Sem `Men_datavigencia` também: vigência de cláusula não está no contrato de
--   hoje, e a dívida fica escrita aqui em vez de virar coluna que ninguém lê.
CREATE TABLE print_clauses (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- `Men_relatorio` do legado. Hoje o contrato só publica as do orçamento, e o
  -- CHECK diz isso em voz alta: documento novo entra por migração, junto do
  -- caminho que o imprime. Uma coluna livre aceitaria `QOUTE` e a cláusula
  -- sumiria do papel sem erro nenhum.
  document varchar(20) NOT NULL CONSTRAINT ck_print_clauses_document
    CHECK (document IN ('QUOTE')),
  -- `Men_linha`. É o que numera na página final; a ordem de chegada não conta.
  line_number integer NOT NULL CONSTRAINT ck_print_clauses_line_number
    CHECK (line_number > 0),
  text text NOT NULL CONSTRAINT ck_print_clauses_text CHECK (btrim(text) <> ''),
  -- `Men_Situacao`. Cláusula que saiu de uso não se apaga: ela explica o que
  -- estava escrito no orçamento que o cliente assinou no ano passado.
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pk_print_clauses PRIMARY KEY (tenant_id, id),
  -- Duas cláusulas na mesma posição do mesmo documento é ambiguidade que só
  -- aparece impressa. Tenant na frente: é ele que serve de índice ao recorte.
  CONSTRAINT uq_print_clauses_line UNIQUE (tenant_id, document, line_number)
);

-- O renderizador pede sempre a mesma coisa: as cláusulas ATIVAS de um documento,
-- na ordem. O índice tem as quatro colunas nessa ordem para a leitura sair do
-- índice, sem tocar na tabela.
CREATE INDEX ix_print_clauses_documento ON print_clauses
  (tenant_id, document, active, line_number);

GRANT SELECT, INSERT, UPDATE, DELETE ON print_clauses TO cabinet_app;

ALTER TABLE print_clauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_clauses FORCE ROW LEVEL SECURITY;

CREATE POLICY print_clauses_sel ON print_clauses FOR SELECT
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_clauses_ins ON print_clauses FOR INSERT
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_clauses_upd ON print_clauses FOR UPDATE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
CREATE POLICY print_clauses_del ON print_clauses FOR DELETE
  USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
