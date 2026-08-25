-- A CONSULTA DO DUMP DE FORNECEDORES — o formato de entrada da fase 4 do ETL.
--
-- Rode no SQL Server Management Studio contra `bdprincipal`, com
-- `Query > Results To > Results to File`, e nas opções de resultado:
--
--   Output format ......... Custom delimiter
--   Custom delimiter ...... ;          (a vírgula é o separador DECIMAL do dado)
--   Text qualifier ........ nenhum     (o dialeto não tem citação)
--   Include headers ....... sim
--   Encoding .............. UTF-8
--
-- `bdprincipal` e MAIS NADA. `bdprodutos` é staging descartável (decidido em
-- 2026-08-10) e tem uma `ProdutosFornecedores` própria com 3.415 linhas contra as
-- 108.604 daqui — ler de lá traria um recorte parcial com cara de cadastro.
--
-- As 58 colunas saem TODAS, inclusive as que o Cabinet ainda não guarda. É de
-- propósito: o relatório do ETL conta e nomeia cada uma como "sem destino", e
-- essa lista é o inventário do cadastro de fornecedor que falta construir.
-- Exportar só o que o mapa consome faria o inventário medir zero e não medir nada.
--
-- ## As DUAS colunas embrulhadas, e por que o embrulho é na ORIGEM
--
-- `for_obs` é `text`: dez anos de texto livre digitado por gente juntaram
-- ponto-e-vírgula e quebra de linha, e o dialeto não tem escape. O `REPLACE`
-- troca CR/LF por espaço e `;` por vírgula aqui, que é o único lugar onde ainda
-- se sabe onde o valor terminava. Esquecê-lo não passa despercebido: o leitor
-- recusa a linha e diz qual `For_codigo` olhar.
--
-- `for_faturamento_minimo` é `float`, e o destino é `bigint` em CENTAVOS —
-- float para dinheiro é veto do projeto. O `CONVERT` para `decimal(18,2)` tira a
-- notação científica que o `float` produz, e o `REPLACE` põe a VÍRGULA, que é o
-- separador decimal deste dialeto. O leitor recusa o ponto de propósito:
-- `1.500,00` poderia ser milhar brasileiro e `1.500` decimal americano, e as duas
-- leituras diferem por um fator de MIL num campo de dinheiro.
--
-- O `ISNULL(..., 0)` NÃO inventa mínimo: sem ele o `CONVERT` de um `float` nulo
-- sairia como campo vazio, que é o que o leitor já entende como "não preenchido".
-- Ele existe porque `CONVERT(varchar, NULL)` mais `REPLACE` devolve NULL, e o
-- SSMS grava NULL como a palavra `NULL` — três letras que virariam recusa de
-- formato em toda linha sem mínimo declarado.
--
-- O `ORDER BY` não é enfeite: ele é o que faz duas exportações produzirem o mesmo
-- arquivo, e o `.sql` gerado poder ser comparado com o de ontem por `diff`.
--
-- O arquivo que sai daqui tem dado de pessoa e de negociação comercial. Ele NÃO
-- entra em repositório nenhum — nem neste, nem no do front. Ver `LEIA-ME.md`.

SELECT
  For_codigo,
  For_Sigla,
  For_cnpj_cpf,
  For_IE,
  For_Nome,
  For_Razao,
  For_Endereco,
  For_numero,
  For_complemento,
  For_Bairro,
  For_codcidade,
  For_Cidade,
  For_UF,
  For_CEP,
  For_tp_material,
  For_fone1,
  For_fone2,
  For_fax,
  For_web,
  For_email,
  For_prazo_entrega,
  usr_cod_criacao,
  usr_dt_hr_criacao,
  usr_cod_alteracao,
  usr_dt_hr_alteracao,
  for_classificacao,
  REPLACE(REPLACE(REPLACE(CAST(for_obs AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS for_obs,
  for_nome_especial,
  for_banco,
  for_cod_agencia,
  for_conta,
  for_operacao,
  for_codigo_banco,
  For_prazo_medio_pag,
  REPLACE(CONVERT(varchar(30), CONVERT(decimal(18,2), ISNULL(for_faturamento_minimo, 0))), '.', ',') AS for_faturamento_minimo,
  For_TipoComunic1,
  For_TipoComunic2,
  For_EnderecoComunic1,
  For_EnderecoComunic2,
  ban_codigo,
  Tra_codigo,
  col_cidade,
  col_uf,
  for_situacao,
  For_NIB,
  For_Iban,
  For_BicSwift,
  Emp_CodClienteFornec,
  For_Tipopessoa,
  For_suframa,
  For_JuntarCodigoAcabOrdem,
  For_ForneceTipoProduto,
  Emp_codigo,
  Fpg_codigo,
  For_Email_Ordem,
  For_Facebook,
  For_Instagram,
  For_EmpresaCompradora
FROM fornecedor
ORDER BY For_codigo;
