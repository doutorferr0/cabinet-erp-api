-- AS TRÊS CONSULTAS DO HISTÓRICO — o formato de entrada da fase 4 do ETL.
--
-- Rode no SQL Server Management Studio contra `bdprincipal`, uma de cada vez, com
-- `Query > Results To > Results to File`, e nas opções de resultado:
--
--   Output format ......... Custom delimiter
--   Custom delimiter ...... ;          (a vírgula é o separador DECIMAL do dado)
--   Text qualifier ........ nenhum     (o dialeto não tem citação)
--   Include headers ....... sim
--   Encoding .............. UTF-8
--
-- **As três saem da MESMA foto do banco.** O histórico é um documento em três
-- arquivos, costurado por `Ven_CodigoPre`: exportar o cabeçalho hoje e os itens
-- amanhã produz orçamento sem grade e item órfão, e o ETL vai contar os dois
-- sem saber que a culpa é do relógio.
--
-- Todas as colunas de cada tabela saem, inclusive as que o Cabinet não guarda. É
-- de propósito: o relatório conta e nomeia cada uma como "sem destino", e essa
-- lista é o inventário do documento de venda que falta construir. Exportar só o
-- que o mapa consome faria o inventário medir zero e não medir nada.
--
-- **O `REPLACE` não é opcional.** `Ven_DescricaoVenda`, `VenAmb_Descricao`,
-- `VenPro_aplicacao` e `VenPro_Obs` (que é `ntext`) são texto livre digitado por
-- gente ao longo de onze anos, e o dialeto não tem escape. O `REPLACE` troca
-- CR/LF por espaço e `;` por vírgula NA ORIGEM, que é o único lugar onde ainda se
-- sabe onde o valor terminava. Esquecê-lo não passa despercebido: o leitor recusa
-- a linha e diz qual linha olhar.
--
-- O `ORDER BY` não é enfeite: é o que faz duas exportações produzirem o mesmo
-- arquivo, e o `.sql` gerado poder ser comparado com o de ontem por `diff`.
--
-- O que sai daqui é a operação da empresa — preço praticado com cada cliente ao
-- longo de onze anos. NÃO entra em repositório nenhum. Ver `LEIA-ME.md`.

-- === 1. O CABEÇALHO (`Venda`, 34.136 linhas) =================================
--
-- `Cli_Nome` vem por `LEFT JOIN`, e não por `JOIN`: `customer_name` é CONGELADO e
-- `NOT NULL` no destino, então documento sem cliente tem de CHEGAR ao ETL para
-- ser rejeitado com nome e número. Com `JOIN` ele sumiria do dump, e o relatório
-- diria que a carga está completa.
--
-- A junção é `Ven_CodVinculo = Cli_Codigo`: são 86 junções assim nos dois dumps
-- de SQL do binário, e ZERO com qualquer outra tabela. `Ven_TpVinculo`, que
-- deveria dizer o que o vínculo aponta, não aparece comparado a literal em nenhum
-- dos 5.774 comandos — o domínio dele segue sem dado, e o ETL só o CONTA.

SELECT
  v.Ven_codigo,
  v.Ven_Situacao,
  v.ParSV_serie,
  v.Ven_CodigoPre,
  v.Pasta_codigo,
  v.Ven_Tipo,
  v.Ven_TpVinculo,
  v.Ven_CodVinculo,
  v.Ven_Orcamento,
  v.Ven_DataEmissao,
  v.Ven_DataValidade,
  v.Ven_DataFechaVenda,
  v.Ven_DataConclusao,
  v.Emp_codigo,
  v.Ven_Eletricista,
  v.Ven_SubTotal,
  v.Ven_AcrescimoPorc,
  v.Ven_Acrescimo,
  v.Ven_DescontoPorc,
  v.Ven_Desconto,
  v.Ven_Total,
  v.Ven_formaPag,
  v.Obr_codigo,
  v.Ven_PagReduzido,
  v.Ven_SubTotalProd,
  v.Ven_AcrescimoPorcProd,
  v.Ven_AcrescimoProd,
  v.Ven_DescontoPorcProd,
  v.Ven_DescontoProd,
  v.Ven_TotalProd,
  v.Ven_SubTotalServ,
  v.Ven_AcrescimoPorcServ,
  v.Ven_AcrescimoServ,
  v.Ven_DescontoPorcServ,
  v.Ven_DescontoServ,
  v.Ven_TotalServ,
  v.CatVen_Codigo,
  v.Ven_DescGanhoVenda,
  v.Ven_AcrescGanhoVenda,
  v.Ven_RtAutomatico,
  v.Ven_RtCalcular,
  v.Ven_LimiteDesconto,
  v.Ven_Requisicao,
  v.Ven_TipoDesc,
  v.par_ParcelarVlAcima,
  v.par_VlMinParcela,
  v.par_QuantMaxParcela,
  v.Ven_TemFinanceiro,
  v.Ven_TemCompra,
  v.Ven_TemEstoque,
  v.cen_codigo,
  v.Fun_codigo,
  v.Ind_codigo,
  REPLACE(REPLACE(REPLACE(CAST(v.Ven_FormaPagExtra AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Ven_FormaPagExtra,
  v.Ven_Exportacao,
  v.Ven_ValorCredito,
  v.Ven_Migrado,
  v.Par_ComissaoVincParc,
  v.usr_dt_hr_criacao,
  v.usr_cod_alteracao,
  v.usr_dt_hr_alteracao,
  v.usr_cod_criacao,
  v.Mod_codigo,
  v.Ven_formaPagHist,
  v.Ven_LimiteDescontoFixo,
  v.Ven_LimiteDescontoFixoFormaPag,
  v.Ven_LimiteDescFixoFormaPagVl,
  v.Ven_CupomFiscalDAV,
  v.Ven_FixaDescontoComissao,
  v.Ven_ComAmbiente,
  REPLACE(REPLACE(REPLACE(CAST(v.Ven_DescricaoVenda AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Ven_DescricaoVenda,
  v.Ven_ICMSBase,
  v.Ven_ICMSValor,
  v.Ven_ICMSSTBase,
  v.Ven_ImpostoRetido,
  v.Ven_ICMSSTValor,
  v.Par_impostofixoRT,
  v.Par_impostofixoComissao,
  v.TEF_CodFormaPag_Venda,
  v.Pco_codigo,
  v.Ven_DataEnvioDesm,
  v.Ven_ValorDIFAL,
  v.Ven_ValorFrete,
  v.Ven_HabilitarFrete,
  v.Ven_PorcentagemFrete,
  v.Ven_LiberaSeparacao,
  v.Ven_LiberaEntrega,
  v.Ven_EnviarEmailEstoque,
  v.Ven_DataPrevEntrega,
  REPLACE(REPLACE(REPLACE(CAST(v.Ven_TipoEntrega AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Ven_TipoEntrega,
  REPLACE(REPLACE(REPLACE(CAST(c.Cli_Nome AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Cli_Nome
FROM Venda v
LEFT JOIN Clientes c ON c.Cli_Codigo = v.Ven_CodVinculo
ORDER BY v.Ven_CodigoPre;

-- === 2. OS AMBIENTES (`VendaAmbiente`, 144.674 linhas) =======================
--
-- `Emp_Codigo` tem **C maiúsculo** aqui e minúsculo em `Venda` e `VendaProduto`.
-- É literal do catálogo. Esta tabela é NOT NULL nele, e é por isso que ela é a
-- primeira satélite que o ETL consulta quando o cabeçalho não diz a empresa.
--
-- `DescAmbiente` do catálogo `Ambiente` vem junto como fallback: `VenAmb_Descricao`
-- é o nome CONGELADO no documento e pode estar vazio nos mais antigos.

SELECT
  a.VenAmb_TpDoc,
  a.VenAmb_NDocPre,
  a.CodAmbiente,
  a.Emp_Codigo,
  REPLACE(REPLACE(REPLACE(CAST(a.VenAmb_Descricao AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenAmb_Descricao,
  a.usr_cod_criacao,
  a.usr_dt_hr_criacao,
  a.usr_cod_alteracao,
  a.usr_dt_hr_alteracao,
  REPLACE(REPLACE(REPLACE(CAST(amb.DescAmbiente AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS DescAmbiente
FROM VendaAmbiente a
LEFT JOIN Ambiente amb ON amb.CodAmbiente = a.CodAmbiente
ORDER BY a.VenAmb_NDocPre, a.CodAmbiente;

-- === 3. A GRADE (`VendaProduto`, 549.830 linhas) =============================
--
-- `Pro_descricao` vem do cadastro de HOJE, e é o blocker B6 em forma de coluna:
-- `VendaProduto` não congela descrição — o legado a busca em `produtos` na hora
-- de imprimir. O ETL só a usa com `--descricao-de-hoje` LIGADO, e diz no
-- cabeçalho do `.sql` que a usou. Sem a bandeira, ela é exportada e ignorada.
--
-- `LEFT JOIN` outra vez: produto apagado do cadastro não pode sumir com a linha
-- da grade — o item entra pelo pré-produto, ou é contado como "sem descrição".

SELECT
  p.Ven_Codigo,
  p.Ven_Tipo,
  p.VenPro_Item,
  p.Ven_CodigoPre,
  p.Pro_codnosso,
  p.CodAcabamento,
  p.CodAmbiente,
  p.VenPro_Seq,
  p.VenPro_SeqItem,
  p.VenPro_Quantidade,
  p.VenPro_QuantidadeOriginal,
  p.VenPro_VlUnitario,
  p.VenPro_VlItem,
  p.VenPro_Vldesconto,
  p.VenPro_VlDescontoProc,
  p.VenPro_Vlimposto,
  p.VenPro_ProdutoPai,
  p.VenPro_ProdutoSubPai,
  p.VenPro_ItemPai,
  p.VenPro_ItemSubPai,
  p.Ven_ValorCredito,
  REPLACE(REPLACE(REPLACE(CAST(p.pld_codindice AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS pld_codindice,
  p.usr_dt_hr_criacao,
  p.usr_cod_alteracao,
  p.usr_dt_hr_alteracao,
  p.usr_cod_criacao,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_PreProduto AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_PreProduto,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_circuito AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_circuito,
  p.VenPro_DataEntrega,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_PreProdFoto AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_PreProdFoto,
  p.VenPro_ICMSBase,
  p.VenPro_ICMSValor,
  p.VenPro_ICMSSTBase,
  p.VenPro_ImpostoRetido,
  p.VenPro_ICMSSTValor,
  p.TbImp_codigo,
  p.CFOP_codigo,
  p.VenPro_CodigoPre,
  p.Emp_codigo,
  p.prom_codigo,
  p.VenPro_VlPromocao,
  p.VenPro_ProcPromocao,
  p.VenPro_VlCadastroPromocao,
  p.VenPro_codigo,
  p.VenPro_tipoprod,
  p.tam_codigo,
  p.ProdCaract_codigo,
  p.VenPro_DataRetornoPrevDesm,
  p.VenPro_DataEntregaDesm,
  p.VenPro_ValorDIFAL,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_simbolo AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_simbolo,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_aplicacao AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_aplicacao,
  REPLACE(REPLACE(REPLACE(CAST(p.VenPro_Obs AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS VenPro_Obs,
  REPLACE(REPLACE(REPLACE(CAST(pr.Pro_descricao AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Pro_descricao
FROM VendaProduto p
LEFT JOIN produtos pr ON pr.Pro_codnosso = p.Pro_codnosso
ORDER BY p.Ven_CodigoPre, p.VenPro_Item;
