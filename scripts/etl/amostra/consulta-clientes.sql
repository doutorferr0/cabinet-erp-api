-- A CONSULTA DO DUMP DE CLIENTES — o formato de entrada da fase 2 do ETL.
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
-- As 97 colunas saem TODAS, inclusive as que o Cabinet ainda não guarda. É de
-- propósito: o relatório do ETL conta e nomeia cada uma como "sem destino", e
-- essa lista é o inventário do cadastro de cliente que falta construir. Exportar
-- só o que o mapa consome faria o inventário medir zero e não medir nada.
--
-- `Cli_OBS` é a única coluna embrulhada, e é `ntext`: dez anos de texto livre
-- digitado por gente juntaram ponto-e-vírgula e quebra de linha, e o dialeto não
-- tem escape. O `REPLACE` troca CR/LF por espaço e `;` por vírgula NA ORIGEM,
-- que é o único lugar onde ainda se sabe onde o valor terminava. Esquecê-lo não
-- passa despercebido: o leitor recusa a linha e diz qual `Cli_Codigo` olhar.
--
-- O `ORDER BY` não é enfeite: ele é o que faz duas exportações produzirem o mesmo
-- arquivo, e o `.sql` gerado poder ser comparado com o de ontem por `diff`.
--
-- O arquivo que sai daqui tem dado pessoal de gente real. Ele NÃO entra em
-- repositório nenhum — nem neste, nem no do front. Ver `LEIA-ME.md`.

SELECT
  Cli_Codigo,
  Cli_cnpj_cpf,
  Cli_IE_RG,
  Cli_tp_pessoa,
  Cli_rg_org,
  Cli_rg_org_uf,
  Cli_Nome,
  Cli_Endereco,
  Cli_numero,
  Cli_complemento,
  Cli_Bairro,
  Cli_codcidade,
  Cli_Cidade,
  Cli_UF,
  Cli_CEP,
  Cli_Endereco_cob,
  Cli_numero_cob,
  Cli_complemento_cob,
  Cli_Bairro_cob,
  Cli_Cidade_cob,
  Cli_codcidade_cob,
  Cli_UF_cob,
  Cli_CEP_cob,
  Cli_Construcao,
  REPLACE(REPLACE(REPLACE(CAST(Cli_OBS AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Cli_OBS,
  Cli_Fcomercial,
  Cli_Fresidencial,
  Cli_fax,
  Cli_celular,
  Ind_codigo,
  Cli_dataNasc,
  Cli_estadocivil,
  Cli_conjuge,
  Cli_dtnasc_conjuge,
  Cli_conj_Fcomercial,
  Cli_conj_Fresidencial,
  Cli_conj_celular,
  Cli_email,
  usr_cod_criacao,
  usr_dt_hr_criacao,
  usr_cod_alteracao,
  usr_dt_hr_alteracao,
  cli_situacao,
  Cli_LimitCredVend,
  Cli_LimitCredTotal,
  cli_LimiteDesconto,
  Cli_TipoConsumidor,
  Cli_Endereco_cor,
  Cli_numero_cor,
  Cli_complemento_cor,
  Cli_Bairro_cor,
  Cli_codcidade_cor,
  Cli_UF_cor,
  Cli_CEP_cor,
  Cli_empresa_cor,
  Cli_cargo_cor,
  Cli_banco,
  Cli_agencia,
  Cli_conta,
  Cli_EnderecoBanco,
  Cli_SWIFT_BIC,
  Cli_ABA,
  Cli_IBAN,
  cli_naturalidade,
  cli_nacionalidade,
  cli_CNPJComercial,
  cli_TempoCtbancaria,
  cli_pai,
  cli_mae,
  cli_PropCFP,
  cli_PropRG,
  cli_PropRgOrg,
  cli_PropRgOrgUF,
  cli_PropNome,
  cli_PropEndereco,
  cli_PropNumero,
  cli_PropComplemento,
  cli_PropCodCidade,
  cli_PropCEP,
  cli_PropBairro,
  Emp_CodClienteFornec,
  Cli_Suframa,
  COD_ATIVID,
  Cli_DataFundacao_cor,
  CatCli_Codigo,
  cli_sexo,
  cli_NomeFantasia,
  cli_isento,
  Cli_CaminhoFoto,
  Cli_EnderecoCompl,
  Cli_NumCompl,
  Cli_ComplEndereco,
  Emp_codigo,
  Cli_Facebook,
  Cli_Instagram,
  Cli_IEProdRural,
  Cli_Contribuinte
FROM Clientes
ORDER BY Cli_Codigo;
