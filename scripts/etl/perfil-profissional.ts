/**
 * O MAPA do PROFISSIONAL EXTERNO do Softlux — o arquiteto que indica.
 *
 * `FrmIndicacoes` chama a tela de "Cadastro de Profissional Externo", e é ela que
 * alimenta `partners.is_professional`. 1.316 linhas em `Indicacoes`.
 *
 * ## O achado que muda a forma: o cadastro são DUAS tabelas
 *
 * `Indicacoes` (40 colunas, 1.316 linhas) é o cabeçalho — nome, endereço,
 * telefone, banco. **Ela não tem coluna de CPF/CNPJ.** Quem tem é
 * `Indicacoes_Detalhe` (53 colunas, 1.344 linhas): `IndDet_CNPJCPF`,
 * `IndDet_TipoPessoa`, `IndDet_RGInscricao`, `IndDet_RazaSocial`, o registro
 * profissional (`IndDet_crea`, `IndDet_NumRegistro`, `OrgReg_Codigo`), o site, a
 * observação e as duas redes sociais.
 *
 * Isso corrige a medição da api#181 §4, que leu só o cabeçalho e concluiu que
 * "profissional não tem documento, e isso quebra a segunda porta de procura". A
 * segunda porta FUNCIONA: o profissional que também é cliente ou fornecedor é
 * reaproveitado pelo documento, como qualquer outro parceiro, e a perda de dedup
 * que a issue declarava inevitável não acontece nas linhas que têm documento. As
 * que não tiverem entram sem ele — `uq_partners_document` é PARCIAL
 * (`WHERE document IS NOT NULL`), então elas não colidem entre si —, e o
 * relatório conta quantas são.
 *
 * O detalhe também resolve a segunda armadilha da §4: `Ind_Dtnacimento` é
 * `nvarchar(5)` e não cabe uma data, mas **`IndDet_Dtnacimento` é `varchar(10)`**
 * e cabe `dd/mm/aaaa`. `birth_date` sai do detalhe; a coluna de 5 caracteres do
 * cabeçalho vai para o inventário, com os valores distintos tabulados, porque
 * "não cabe uma data" não diz o que ela guarda.
 *
 * ## Uma linha por profissional, e a que sobra é medida
 *
 * São 1.344 detalhes para 1.316 cabeçalhos. A consulta de exportação junta as
 * duas com `OUTER APPLY (SELECT TOP 1 … ORDER BY IndDet_codigo)` — o detalhe mais
 * ANTIGO, que é o cadastro original — e traz junto uma coluna `IndDet_quantos`
 * com quantos detalhes aquele profissional tem. Assim o dump é uma linha por
 * `Ind_codigo` **por construção**, a guarda de âncora repetida continua valendo
 * inteira, e o relatório ainda consegue dizer quantos tinham mais de um.
 *
 * Deduplicar aqui dentro exigiria um segundo caminho na leitura só para esta
 * fonte; deduplicar na consulta sem medir esconderia o descarte. A coluna de
 * contagem é o que deixa as duas coisas verdadeiras ao mesmo tempo.
 *
 * ## `Ind_Nome` é o nome, e `IndDet_RazaSocial` não o substitui
 *
 * O legado inteiro referencia o profissional por `Ind_codigo` e IMPRIME
 * `Ind_Nome` — é ele que sai na ficha, no orçamento e no relatório de RT. Então
 * `legal_name` é `Ind_Nome`, e `IndDet_RazaSocial` vira `trade_name`.
 *
 * Quando o profissional é pessoa JURÍDICA a leitura estrita seria a inversa: a
 * razão social é o nome legal e `Ind_Nome` é como a casa o chama. Não invertemos,
 * e o motivo é que a inversão trocaria, em toda tela, o nome que a operação usa
 * há onze anos por um que ela nunca viu. Nada se perde: as duas colunas entram, e
 * `person_type` diz qual é qual para quem precisar decidir depois.
 *
 * `IndDet_RazaSocial` é também a SEGUNDA fonte de `legal_name`, para o caso de o
 * cabeçalho vir sem nome — e essa queda é contada e nomeada no relatório.
 *
 * ## Duas colunas de registro para um campo, e a ordem é a preferência
 *
 * `registration` é o "Registro Profissional — CREA, CAU ou CFT" do contrato, e o
 * legado tem DUAS colunas para ele: `IndDet_crea` (10) e `IndDet_NumRegistro`
 * (20). As duas entram no mapa, nesta ordem, e o laço de tradução grava com
 * `valores.set` — **a última preenchida vence**. `IndDet_NumRegistro` é a mais
 * nova e a mais larga, então ela ganha quando existe, e `IndDet_crea` cobre o
 * cadastro antigo que só a tem.
 *
 * Isso é comportamento DECLARADO, não efeito colateral da ordem de um `Map`: há
 * caso na bateria que o prende. O órgão (`OrgReg_Codigo` → `OrgaoRegistro`, 3
 * linhas) não entra: `registration` é texto de 40 e compor `"CAU 12345"` seria
 * inventar um formato que nenhuma tela pediu.
 *
 * ## `Ind_situacao` manda; `Ind_Ativo` confere
 *
 * O cabeçalho tem DOIS campos de estado: `Ind_situacao char(1)` e `Ind_Ativo
 * nvarchar(3)`. A carga usa `Ind_situacao`, que tem a forma e a convenção das
 * outras duas tabelas do ETL (`cli_situacao`, `for_situacao`, `A` = ativo). A
 * outra entra como CONFERÊNCIA: quando as duas discordam, o caso é contado e
 * nomeado. Escolher em silêncio entre duas fontes que se contradizem é inventar o
 * estado; e as duas concordando é a evidência de que a escolha foi a certa.
 */

import type { PerfilDeLeitura } from './legado-parceiros.ts'
import type { Campo, PerfilDeMapa } from './mapa-parceiros.ts'

export const LEITURA_DE_PROFISSIONAL: PerfilDeLeitura = {
  rotulo: 'profissional',
  ancora: 'Ind_codigo',
  variavel: 'CABINET_DUMP_PROFISSIONAL',
  textoLivre: ['IndDet_obs', 'Ind_vinculo', 'Ind_profissao'],
}

/**
 * Coluna do `Indicacoes` + `Indicacoes_Detalhe` → coluna de `partners`.
 *
 * Fora daqui, tratadas à parte: `Ind_codigo` (âncora), `Ind_Nome` (nome),
 * `Ind_situacao` (o `active` do vínculo), `Ind_Ativo` (conferência),
 * `IndDet_TipoPessoa` (vocabulário) e `IndDet_RGInscricao` (roteada pelo tipo).
 */
const MAPA: ReadonlyMap<string, Campo> = new Map<string, Campo>([
  // ── Identificação (o detalhe é quem a tem) ─────────────────────────────────
  [
    'IndDet_CNPJCPF',
    {
      destino: 'document',
      feitio: 'documento',
      nota: 'A coluna que a api#181 §4 media como inexistente: ela está no DETALHE, não no cabeçalho.',
    },
  ],
  [
    'IndDet_RazaSocial',
    {
      destino: 'trade_name',
      feitio: 'texto',
      nota: 'Também é a SEGUNDA fonte de `legal_name` — ver o cabeçalho sobre por que não a primeira.',
    },
  ],
  [
    'IndDet_Dtnacimento',
    {
      destino: 'birth_date',
      feitio: 'data',
      nota: '`varchar(10)`, cabe `dd/mm/aaaa`. O `Ind_Dtnacimento` do cabeçalho tem 5 caracteres e não cabe — ver o INVENTÁRIO.',
    },
  ],

  // ── Registro profissional: duas colunas, a última preenchida vence ─────────
  [
    'IndDet_crea',
    {
      destino: 'registration',
      feitio: 'texto',
      nota: 'Coluna ANTIGA do registro. Perde para `IndDet_NumRegistro` quando as duas vêm preenchidas — ver o cabeçalho.',
    },
  ],
  [
    'IndDet_NumRegistro',
    {
      destino: 'registration',
      feitio: 'texto',
      nota: 'O "Registro Profissional — CREA, CAU ou CFT" que `PartnerDto.registration` descreve. Vence `IndDet_crea`.',
    },
  ],

  // ── Contato ────────────────────────────────────────────────────────────────
  ['Ind_email', { destino: 'email', feitio: 'texto' }],
  ['Ind_celular', { destino: 'mobile_phone', feitio: 'texto' }],
  ['Ind_comercial', { destino: 'business_phone', feitio: 'texto' }],
  ['Ind_residencial', { destino: 'home_phone', feitio: 'texto' }],
  ['Ind_fax', { destino: 'fax', feitio: 'texto' }],
  [
    'IndDet_site',
    {
      destino: 'website',
      feitio: 'texto',
      nota: '250 caracteres no legado para 160 aqui: o que não couber NÃO entra e sai nomeado.',
    },
  ],
  ['IndDet_Facebook', { destino: 'facebook', feitio: 'texto' }],
  ['IndDet_Instagram', { destino: 'instagram', feitio: 'texto' }],

  // ── Endereço (o do cabeçalho; o do detalhe é cópia) ───────────────────────
  ['Ind_CEP', { destino: 'address_zip_code', feitio: 'cep' }],
  ['Ind_Endereco', { destino: 'address_street', feitio: 'texto' }],
  ['Ind_numero', { destino: 'address_number', feitio: 'texto' }],
  ['Ind_complemento', { destino: 'address_complement', feitio: 'texto' }],
  ['Ind_Bairro', { destino: 'address_district', feitio: 'texto' }],
  ['Ind_Cidade', { destino: 'address_city', feitio: 'texto' }],
  ['Ind_UF', { destino: 'address_state', feitio: 'uf' }],

  // ── Banco de repasse — é por ele que a RT do profissional é paga ───────────
  ['ind_num_banco', { destino: 'payout_bank_number', feitio: 'texto' }],
  ['ind_banco', { destino: 'payout_bank_name', feitio: 'texto' }],
  ['ind_num_agencia', { destino: 'payout_branch_number', feitio: 'texto' }],
  ['ind_num_conta', { destino: 'payout_account_number', feitio: 'texto' }],

  // ── Texto livre ────────────────────────────────────────────────────────────
  [
    'IndDet_obs',
    {
      destino: 'notes',
      feitio: 'texto',
      nota: '`varchar(max)` — a coluna que exige o `REPLACE` da receita, como `Cli_OBS` e `for_obs`.',
    },
  ],
])

/**
 * As colunas que o dump traz e o Cabinet NÃO guarda — com o motivo.
 *
 * O inventário do cadastro de PROFISSIONAL que ainda falta construir. Grande de
 * propósito: `Indicacoes_Detalhe` repete quase todo o cabeçalho, e cada repetição
 * sai nomeada em vez de sumir — quem ler esta lista vê que o legado guarda DUAS
 * fichas do mesmo profissional, que é um achado sobre o Softlux, não sobre o ETL.
 */
const SEM_DESTINO: ReadonlyMap<string, string> = new Map<string, string>([
  // ── cabeçalho ─────────────────────────────────────────────────────────────
  [
    'Ind_Dtnacimento',
    '`nvarchar(5)` — não cabe uma data; quem alimenta `birth_date` é `IndDet_Dtnacimento`, que tem 10. Ver o INVENTÁRIO',
  ],
  ['Ind_CodCidade', 'o Cabinet guarda cidade como texto em `address_city`; o código é do legado'],
  [
    'Ind_vinculo',
    'o VÍNCULO do profissional com a loja (20 caracteres de texto livre); sem campo no Cabinet, e distinto de `registration`, que é o conselho',
  ],
  [
    'Ind_profissao',
    'profissão em texto livre; a lista `Profissão` do legado tem 149 linhas e NENHUMA FK a liga a esta coluna — `category_id` seria o lugar, e exige a lista de apoio carregada antes',
  ],
  ['Ind_estadocivil', 'estado civil: sem campo no Cabinet'],
  [
    'Ind_conjuge',
    'cônjuge caberia em `partner_contacts` (0025); são três telefones do legado para duas colunas do destino, e escolher qual entra é decisão de pessoa',
  ],
  ['Ind_dtnasc_conjuge', 'dados do cônjuge — mesmo motivo'],
  [
    'ind_banco_endereco',
    'ENDEREÇO da agência bancária; o repasse do Cabinet é banco/agência/conta',
  ],
  ['ind_banco_end_numero', 'endereço da agência: sem equivalente no Cabinet'],
  ['ind_banco_complemento', 'endereço da agência: sem equivalente no Cabinet'],
  ['ind_banco_bairro', 'endereço da agência: sem equivalente no Cabinet'],
  ['ind_banco_cidade', 'endereço da agência: sem equivalente no Cabinet'],
  ['ind_banco_uf', 'endereço da agência: sem equivalente no Cabinet'],
  [
    'fun_codigo',
    'o funcionário que cadastrou/atende o profissional; virar uuid de `employees` exige segunda passada, e o campo de destino não existe',
  ],
  ['Emp_codigo', 'empresa do legado; aqui quem diz a empresa é `--empresa`, não a linha'],
  [
    'CatProfExt_Codigo',
    'categoria do profissional → `category_id` em `catalog_lookups`; `CategoriaProfissionaisExterno` veio com 0 linhas na extração',
  ],
  ['usr_cod_criacao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
  ['usr_dt_hr_criacao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
  ['usr_cod_alteracao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
  ['usr_dt_hr_alteracao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],

  // ── detalhe: a chave e a medição ──────────────────────────────────────────
  ['IndDet_codigo', 'chave própria do detalhe; o Cabinet ancora pelo `Ind_codigo` do cabeçalho'],
  [
    'IndDet_Ind_codigo',
    'a chave do JOIN, igual à âncora por construção — sai para a conferência ser possível',
  ],
  [
    'IndDet_quantos',
    'quantos detalhes o profissional tem no legado; NÃO é campo de cadastro, é a MEDIÇÃO que a consulta traz para o relatório contar os que têm mais de um',
  ],

  // ── detalhe: a segunda ficha, repetida ────────────────────────────────────
  ['IndDet_Nome', 'repete `Ind_Nome`; quem imprime e quem o legado referencia é o do cabeçalho'],
  [
    'IndDet_Endereco',
    'segunda ficha de endereço no detalhe; o Cabinet tem um endereço por parceiro',
  ],
  ['IndDet_numero', 'segunda ficha de endereço no detalhe'],
  ['IndDet_complemento', 'segunda ficha de endereço no detalhe'],
  ['IndDet_Bairro', 'segunda ficha de endereço no detalhe'],
  ['IndDet_CodCidade', 'código de cidade do legado, na segunda ficha'],
  ['IndDet_CEP', 'segunda ficha de endereço no detalhe'],
  ['IndDet_situacao', 'segunda situação; a carga usa `Ind_situacao` — ver o cabeçalho'],
  ['IndDet_vinculo', 'repete `Ind_vinculo`, que já não tem campo'],
  ['IndDet_Ativo', 'terceira coluna de estado; a conferência já usa `Ind_Ativo`'],
  ['IndDet_profissao', 'repete `Ind_profissao`, que já não tem campo'],
  ['IndDet_estadocivil', 'repete `Ind_estadocivil`, que já não tem campo'],
  ['IndDet_conjuge', 'dados do cônjuge — ver `Ind_conjuge`'],
  ['IndDet_dtnasc_conjuge', 'dados do cônjuge — ver `Ind_conjuge`'],
  ['IndDet_comercial', 'segundo telefone comercial; o do cabeçalho é o que a operação usa'],
  ['IndDet_residencial', 'segundo telefone residencial'],
  ['IndDet_fax', 'segundo fax'],
  ['IndDet_celular', 'segundo celular'],
  ['IndDet_email', 'segundo e-mail; `partners.email` é um só'],
  ['Ban_Codigo', 'código de banco da segunda ficha; o repasse já sai de `ind_num_banco`'],
  ['IndDet_num_agencia', 'agência da segunda ficha; o repasse já sai do cabeçalho'],
  ['IndDet_num_conta', 'conta da segunda ficha; o repasse já sai do cabeçalho'],
  ['IndDet_banco_endereco', 'endereço da agência na segunda ficha'],
  ['IndDet_banco_end_numero', 'endereço da agência na segunda ficha'],
  ['IndDet_banco_complemento', 'endereço da agência na segunda ficha'],
  ['IndDet_banco_bairro', 'endereço da agência na segunda ficha'],
  ['IndDet_banco_CodCidade', 'endereço da agência na segunda ficha'],
  ['IndDet_NIB', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  [
    'IndDet_PIS',
    'PIS do profissional; sem campo no Cabinet, e é dado sensível que nenhuma tela pede',
  ],
  [
    'OrgReg_Codigo',
    'o ÓRGÃO do registro (`OrgaoRegistro`, 3 linhas — CREA/CAU/CFT); `registration` é texto de 40 e compor "CAU 12345" inventaria um formato que nenhuma tela pediu',
  ],
  [
    'IndDet_TipoComunic1',
    'bloco de COMUNICADORES: o front tem o bloco, `partners` não tem as colunas',
  ],
  ['IndDet_TipoComunic2', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  ['IndDet_EnderecoComunic1', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  ['IndDet_EnderecoComunic2', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  ['IndDet_fun_codigo', 'funcionário na segunda ficha — ver `fun_codigo`'],
  ['IndDet_Emp_codigo', 'empresa na segunda ficha; quem diz a empresa é `--empresa`'],
  ['IndDet_usr_cod_criacao', 'auditoria do legado, na segunda ficha'],
  ['IndDet_usr_dt_hr_criacao', 'auditoria do legado, na segunda ficha'],
  ['IndDet_usr_cod_alteracao', 'auditoria do legado, na segunda ficha'],
  ['IndDet_usr_dt_hr_alteracao', 'auditoria do legado, na segunda ficha'],
])

/** As perguntas que só o dado responde. Ver `PerfilDeMapa.inventariar`. */
const INVENTARIAR: ReadonlyMap<string, string> = new Map<string, string>([
  [
    'IndDet_quantos',
    'quantos detalhes cada profissional tem: tudo acima de `1` é ficha que a consulta descartou (a mais nova), e o número diz se isso é exceção ou regra',
  ],
  [
    'Ind_Dtnacimento',
    '`nvarchar(5)` no lugar de uma data: os valores distintos dizem o que ela guarda — `dd/mm`, ano de dois dígitos, ou lixo',
  ],
  [
    'Ind_Ativo',
    'a segunda coluna de estado: as grafias distintas dizem se o vocabulário da conferência está completo',
  ],
  [
    'Ind_vinculo',
    'o vínculo com a loja em texto livre: quantos valores distintos existem decide se vale um lookup ou se é campo morto',
  ],
])

export const PERFIL_PROFISSIONAL: PerfilDeMapa = {
  rotulo: 'profissional',
  papel: 'is_professional',
  ancora: 'Ind_codigo',
  colunasDeNome: ['Ind_Nome', 'IndDet_RazaSocial'],
  colunaSituacao: 'Ind_situacao',
  colunaTipoPessoa: 'IndDet_TipoPessoa',
  colunaIeRg: 'IndDet_RGInscricao',
  conferenciaDeAtivo: {
    coluna: 'Ind_Ativo',
    valoresAtivos: ['SIM', 'S', '1', 'A'],
    valoresInativos: ['NAO', 'N', '0', 'I'],
  },
  mapa: MAPA,
  semDestino: SEM_DESTINO,
  inventariar: INVENTARIAR,
}
