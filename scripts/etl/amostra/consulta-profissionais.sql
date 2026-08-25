-- A CONSULTA DO DUMP DE PROFISSIONAIS — o formato de entrada da fase 4 do ETL.
--
-- `FrmIndicacoes` é o "Cadastro de Profissional Externo" do Softlux, e o cadastro
-- são DUAS tabelas: `Indicacoes` (40 colunas, 1.316 linhas) é o cabeçalho, e
-- `Indicacoes_Detalhe` (53 colunas, 1.344) é quem guarda o CPF/CNPJ, o tipo de
-- pessoa, o RG/inscrição, o registro no conselho, o site, a observação e a data
-- de nascimento em formato utilizável.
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
-- `bdprincipal` e MAIS NADA: `bdprodutos` é staging descartável (decidido em
-- 2026-08-10) e não tem cadastro de profissional nenhum.
--
-- ## Uma linha por profissional, e a que sobra é MEDIDA
--
-- São 1.344 detalhes para 1.316 cabeçalhos: alguns profissionais têm mais de uma
-- ficha. O `OUTER APPLY ... TOP 1 ORDER BY IndDet_codigo` traz a mais ANTIGA — o
-- cadastro original —, e `IndDet_quantos` traz quantas existem. Assim o dump é uma
-- linha por `Ind_codigo` POR CONSTRUÇÃO (a guarda de âncora repetida do leitor
-- continua valendo inteira) e o relatório ainda consegue dizer quantos tinham mais
-- de uma. Deduplicar sem medir esconderia o descarte.
--
-- `OUTER APPLY`, e não `CROSS APPLY`: o profissional SEM detalhe tem de sair
-- assim mesmo, com as colunas do detalhe vazias. Ele existe, indicou clientes, e
-- recusá-lo por não ter a segunda ficha o apagaria do Cabinet.
--
-- Para NOMEAR os que têm mais de uma ficha (o relatório só os conta):
--
--   SELECT Ind_codigo, COUNT(*) AS fichas
--   FROM Indicacoes_Detalhe GROUP BY Ind_codigo HAVING COUNT(*) > 1
--   ORDER BY fichas DESC, Ind_codigo;
--
-- ## As SETE colunas renomeadas, e por que o apelido não é enfeite
--
-- `Ind_codigo`, os quatro `usr_*`, `fun_codigo` e `Emp_codigo` existem NAS DUAS
-- tabelas. Duas colunas de mesmo nome fariam o acesso por nome devolver sempre a
-- última, em silêncio — então o leitor RECUSA o dump inteiro quando acha nome
-- repetido no cabeçalho. O prefixo `IndDet_` desempata, e as sete continuam
-- saindo: sumir com elas mediria o inventário a menos.
--
-- ## As colunas embrulhadas, e por que o embrulho é na ORIGEM
--
-- `IndDet_obs` é `varchar(max)`: texto livre digitado por gente, com
-- ponto-e-vírgula e quebra de linha dentro, e o dialeto não tem escape.
-- `Ind_vinculo` e `Ind_profissao` são livres também, e mais curtos. O `REPLACE`
-- troca CR/LF por espaço e `;` por vírgula aqui, que é o único lugar onde ainda se
-- sabe onde o valor terminava. Esquecê-lo não passa despercebido: o leitor recusa
-- a linha e diz qual `Ind_codigo` olhar.
--
-- ## A ORDEM das colunas importa
--
-- `Ind_codigo` tem de ser a PRIMEIRA: a guarda de forma do leitor lê o primeiro
-- campo por posição, e um dump com as colunas trocadas seria recusado inteiro com
-- uma mensagem falando de quebra de linha que não existe.
--
-- O `ORDER BY` não é enfeite: ele é o que faz duas exportações produzirem o mesmo
-- arquivo, e o `.sql` gerado poder ser comparado com o de ontem por `diff`.
--
-- O arquivo que sai daqui tem nome, CPF, endereço, telefone, data de nascimento e
-- dados bancários de gente real. Ele NÃO entra em repositório nenhum — nem neste,
-- nem no do front. Ver `LEIA-ME.md`.

SELECT
  i.Ind_codigo,
  i.Ind_Nome,
  i.Ind_Endereco,
  i.Ind_numero,
  i.Ind_complemento,
  i.Ind_Bairro,
  i.Ind_CodCidade,
  i.Ind_Cidade,
  i.Ind_UF,
  i.Ind_CEP,
  i.Ind_Dtnacimento,
  i.Ind_situacao,
  REPLACE(REPLACE(REPLACE(CAST(i.Ind_vinculo AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Ind_vinculo,
  i.Ind_Ativo,
  REPLACE(REPLACE(REPLACE(CAST(i.Ind_profissao AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS Ind_profissao,
  i.Ind_estadocivil,
  i.Ind_conjuge,
  i.Ind_dtnasc_conjuge,
  i.Ind_comercial,
  i.Ind_residencial,
  i.Ind_fax,
  i.Ind_celular,
  i.Ind_email,
  i.usr_cod_criacao,
  i.usr_dt_hr_criacao,
  i.usr_cod_alteracao,
  i.usr_dt_hr_alteracao,
  i.ind_banco,
  i.ind_num_banco,
  i.ind_num_agencia,
  i.ind_num_conta,
  i.ind_banco_endereco,
  i.ind_banco_end_numero,
  i.ind_banco_complemento,
  i.ind_banco_bairro,
  i.ind_banco_cidade,
  i.ind_banco_uf,
  i.fun_codigo,
  i.Emp_codigo,
  i.CatProfExt_Codigo,
  d.IndDet_codigo,
  d.Ind_codigo AS IndDet_Ind_codigo,
  d.IndDet_Nome,
  d.IndDet_Endereco,
  d.IndDet_numero,
  d.IndDet_complemento,
  d.IndDet_Bairro,
  d.IndDet_CodCidade,
  d.IndDet_CEP,
  d.IndDet_Dtnacimento,
  d.IndDet_situacao,
  d.IndDet_vinculo,
  d.IndDet_Ativo,
  d.IndDet_profissao,
  d.IndDet_estadocivil,
  d.IndDet_conjuge,
  d.IndDet_dtnasc_conjuge,
  d.IndDet_comercial,
  d.IndDet_residencial,
  d.IndDet_fax,
  d.IndDet_celular,
  d.IndDet_email,
  d.Ban_Codigo,
  d.IndDet_num_agencia,
  d.IndDet_num_conta,
  d.IndDet_banco_endereco,
  d.IndDet_banco_end_numero,
  d.IndDet_banco_complemento,
  d.IndDet_banco_bairro,
  d.IndDet_banco_CodCidade,
  d.IndDet_TipoPessoa,
  d.IndDet_RazaSocial,
  d.IndDet_CNPJCPF,
  d.IndDet_RGInscricao,
  d.IndDet_TipoComunic1,
  d.IndDet_TipoComunic2,
  d.IndDet_EnderecoComunic1,
  d.IndDet_EnderecoComunic2,
  d.usr_cod_criacao AS IndDet_usr_cod_criacao,
  d.usr_dt_hr_criacao AS IndDet_usr_dt_hr_criacao,
  d.usr_cod_alteracao AS IndDet_usr_cod_alteracao,
  d.usr_dt_hr_alteracao AS IndDet_usr_dt_hr_alteracao,
  d.IndDet_NIB,
  d.IndDet_crea,
  d.IndDet_site,
  d.fun_codigo AS IndDet_fun_codigo,
  d.Emp_codigo AS IndDet_Emp_codigo,
  d.OrgReg_Codigo,
  d.IndDet_NumRegistro,
  d.IndDet_PIS,
  REPLACE(REPLACE(REPLACE(CAST(d.IndDet_obs AS nvarchar(max)), CHAR(13), ' '), CHAR(10), ' '), ';', ',') AS IndDet_obs,
  d.IndDet_Facebook,
  d.IndDet_Instagram,
  (SELECT COUNT(*) FROM Indicacoes_Detalhe q WHERE q.Ind_codigo = i.Ind_codigo)
    AS IndDet_quantos
FROM Indicacoes i
OUTER APPLY (
  SELECT TOP 1 dd.*
  FROM Indicacoes_Detalhe dd
  WHERE dd.Ind_codigo = i.Ind_codigo
  ORDER BY dd.IndDet_codigo
) d
ORDER BY i.Ind_codigo;
