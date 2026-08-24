/**
 * ESTÁGIO 2 — MAPEAR. Coluna do `Clientes` do Softlux → coluna de `partners`.
 *
 * **O mapa é DADO, não `if`.** Mesma razão da fase 1: uma cadeia de condicionais
 * responderia "para onde vai `Cli_Nome`" e não responderia a esta — "quantas das
 * 97 colunas do cadastro de cliente o Cabinet ainda não guarda?". Como tabela, o
 * que falta é contável, e é contado em `traduzirClientes`.
 *
 * ## A âncora é `Cli_Codigo`, e ela mora no VÍNCULO
 *
 * `partners` é do ORG: um parceiro existe uma vez, com um `document` único. O
 * código do legado é da EMPRESA — `partner_tenant.code`. É por ali que a segunda
 * execução reconhece quem já entrou, e é por isso que este ETL não precisa de
 * coluna `legacy_id` nenhuma: a chave natural já tem lugar no schema.
 *
 * Quando o documento JÁ existe no banco sob outro código, o parceiro é
 * REAPROVEITADO e só o vínculo é criado. `uq_partners_document` diz que documento
 * é identidade; inserir um segundo parceiro com o mesmo CNPJ não seria uma opção
 * a considerar, seria um erro de chave no meio da carga.
 *
 * ## O que este mapa se recusa a inferir
 *
 * `person_type` sai de `Cli_tp_pessoa` e **de mais nada**. Dá para adivinhar pelo
 * documento (11 dígitos CPF, 14 CNPJ) e o contrato proíbe em voz alta: desde
 * 31/07/2026 o CNPJ é ALFANUMÉRICO, e regra que lê formato de documento envelhece
 * junto com a Receita. Quando os dois discordam, a divergência é CONTADA no
 * relatório — que é o lugar de uma suspeita — e o que vale é o campo.
 *
 * ## Uma coluna do legado, dois campos do Cabinet
 *
 * `Cli_IE_RG` serve pessoa física e jurídica na mesma coluna: é o campo que o
 * formulário Delphi troca de rótulo conforme o radio. O Cabinet tem os dois
 * separados (`state_registration` e `identity_document`), então o roteamento é
 * pelo `person_type`. Cadastro sem tipo cai em `state_registration` — a leitura
 * literal do contrato, que nomeia `Cli_IE_rg` como fonte da Inscrição Estadual —
 * e o caso é contado. Gravar RG de pessoa física num campo rotulado "Inscrição
 * Estadual" seria mostrar dado errado na tela com cara de dado certo.
 *
 * ## Nada é truncado. Em branco é melhor que pela metade
 *
 * Algumas colunas do legado são mais largas que o destino: Instagram e Facebook
 * 200 → 120, agência 25 → 20. Um `substring` gravaria meia conta bancária com
 * aparência de conta inteira. Aqui o valor que não cabe **não entra**, e sai
 * NOMEADO no relatório com o código do cliente — a mesma regra que o front aplica
 * quando o contrato não cobre uma coluna.
 *
 * O teto vale para TODA coluna mapeada, e não só para essas três, porque a largura
 * da origem não é a garantia que parece: o `max_length` do catálogo do SQL Server
 * conta BYTES, e `nvarchar` gasta dois por caractere. `Cli_celular` aparece como
 * 44 no dump de colunas e guarda 22 caracteres — ler 44 como largura faria o
 * teto parecer necessário onde ele nunca dispara, e (pior) faria uma amostra ser
 * fabricada com telefone que a origem não consegue produzir. Quem tem a largura
 * em caracteres é `docs/legado/dbml/`.
 */

import { ehAtivo } from './fonte.ts'
import type { ClienteDoLegado, DumpDeClientes } from './legado-clientes.ts'

/** O que uma coluna do dump vira antes de virar valor de `partners`. */
type Feitio =
  /** Texto como está, só aparado. Ver o cabeçalho sobre por que não normalizamos telefone. */
  | 'texto'
  /** Só alfanumérico, maiúsculo. 11 (CPF) ou 14 (CNPJ) — o resto é recusado. */
  | 'documento'
  /** Só dígitos. Fora de 8, recusado: CEP tem zero à esquerda e tamanho fixo. */
  | 'cep'
  /** Duas letras maiúsculas. */
  | 'uf'
  /** `dd/mm/aaaa` ou `aaaa-mm-dd[ hh:mm]` → ISO. O resto é recusado. */
  | 'data'

type Campo = {
  destino: string
  feitio: Feitio
  nota?: string
}

/**
 * As colunas de `partners` que este ETL alimenta, com o limite que o banco impõe.
 *
 * O limite está aqui e não no `Campo` porque ele é do DESTINO: quem o muda é uma
 * migração, e duas colunas do legado que caem no mesmo campo têm de respeitar o
 * mesmo teto. `null` é coluna sem limite (`text`) ou sem tamanho (`date`).
 */
export const COLUNAS_DE_PARCEIRO = new Map<string, number | null>([
  ['legal_name', 160],
  ['trade_name', 160],
  ['document', 20],
  ['email', 160],
  ['person_type', 10],
  ['state_registration', 30],
  ['identity_document', 20],
  ['identity_issuer', 60],
  ['identity_issuer_state', 2],
  ['rural_producer_registration', 30],
  ['gender', 30],
  ['birth_date', null],
  ['notes', null],
  ['facebook', 120],
  ['instagram', 120],
  ['mobile_phone', 30],
  ['business_phone', 30],
  ['home_phone', 30],
  ['fax', 30],
  ['address_zip_code', 9],
  ['address_street', 160],
  ['address_number', 20],
  ['address_complement', 80],
  ['address_district', 80],
  ['address_city', 80],
  ['address_state', 2],
  ['billing_address_zip_code', 9],
  ['billing_address_street', 160],
  ['billing_address_number', 20],
  ['billing_address_complement', 80],
  ['billing_address_district', 80],
  ['billing_address_city', 80],
  ['billing_address_state', 2],
  ['business_address_zip_code', 9],
  ['business_address_street', 160],
  ['business_address_number', 20],
  ['business_address_complement', 80],
  ['business_address_district', 80],
  ['business_address_state', 2],
  ['business_name', 160],
  ['business_role', 80],
  ['business_document', 14],
  ['founded_on', null],
  ['payout_bank_number', 10],
  ['payout_branch_number', 20],
  ['payout_account_number', 30],

  // Daqui para baixo, colunas que ESTE ETL não alimenta. Elas estão aqui porque
  // `camposSemFonte` as lista, e uma lista de "o que falta" montada só com o que
  // já entrou mede a si mesma: dizia `1` quando o número honesto é 13.
  ['registration', 40],
  ['payout_bank_name', 120],
  ['parent_id', null],
  ['category_id', null],
  ['specifier_id', null],
  ['delivery_days', null],
  ['minimum_billing_cents', null],
  ['website', 160],
  ['short_name', 30],
  ['special_name', 160],
  ['sells_resale', null],
  ['sells_materials', null],
  ['business_address_city', 80],
])

/**
 * O mapa, por coluna do dump.
 *
 * Fora dele, tratadas à parte porque não são cópia de uma coluna para outra:
 * `Cli_Codigo` (a âncora, vai para o vínculo), `Cli_tp_pessoa` (vocabulário),
 * `Cli_IE_RG` (roteada pelo tipo de pessoa) e `cli_situacao` (vira `active`).
 */
export const MAPA_CLIENTE = new Map<string, Campo>([
  // ── Identificação ──────────────────────────────────────────────────────────
  ['Cli_Nome', { destino: 'legal_name', feitio: 'texto' }],
  ['cli_NomeFantasia', { destino: 'trade_name', feitio: 'texto' }],
  ['Cli_cnpj_cpf', { destino: 'document', feitio: 'documento' }],
  ['Cli_rg_org', { destino: 'identity_issuer', feitio: 'texto' }],
  ['Cli_rg_org_uf', { destino: 'identity_issuer_state', feitio: 'uf' }],
  [
    'Cli_IEProdRural',
    {
      destino: 'rural_producer_registration',
      feitio: 'texto',
      nota: 'Campo próprio, não uma segunda IE: produtor rural pessoa física tem inscrição de produtor sem ter IE.',
    },
  ],
  ['cli_sexo', { destino: 'gender', feitio: 'texto' }],
  ['Cli_dataNasc', { destino: 'birth_date', feitio: 'data' }],

  // ── Contato ────────────────────────────────────────────────────────────────
  ['Cli_email', { destino: 'email', feitio: 'texto' }],
  ['Cli_celular', { destino: 'mobile_phone', feitio: 'texto' }],
  ['Cli_Fcomercial', { destino: 'business_phone', feitio: 'texto' }],
  ['Cli_Fresidencial', { destino: 'home_phone', feitio: 'texto' }],
  ['Cli_fax', { destino: 'fax', feitio: 'texto' }],
  ['Cli_Facebook', { destino: 'facebook', feitio: 'texto' }],
  ['Cli_Instagram', { destino: 'instagram', feitio: 'texto' }],

  // ── Endereço ───────────────────────────────────────────────────────────────
  ['Cli_CEP', { destino: 'address_zip_code', feitio: 'cep' }],
  ['Cli_Endereco', { destino: 'address_street', feitio: 'texto' }],
  ['Cli_numero', { destino: 'address_number', feitio: 'texto' }],
  ['Cli_complemento', { destino: 'address_complement', feitio: 'texto' }],
  ['Cli_Bairro', { destino: 'address_district', feitio: 'texto' }],
  ['Cli_Cidade', { destino: 'address_city', feitio: 'texto' }],
  ['Cli_UF', { destino: 'address_state', feitio: 'uf' }],

  // ── Endereço de cobrança ───────────────────────────────────────────────────
  ['Cli_CEP_cob', { destino: 'billing_address_zip_code', feitio: 'cep' }],
  ['Cli_Endereco_cob', { destino: 'billing_address_street', feitio: 'texto' }],
  ['Cli_numero_cob', { destino: 'billing_address_number', feitio: 'texto' }],
  ['Cli_complemento_cob', { destino: 'billing_address_complement', feitio: 'texto' }],
  ['Cli_Bairro_cob', { destino: 'billing_address_district', feitio: 'texto' }],
  ['Cli_Cidade_cob', { destino: 'billing_address_city', feitio: 'texto' }],
  ['Cli_UF_cob', { destino: 'billing_address_state', feitio: 'uf' }],

  // ── Onde a pessoa trabalha (o sufixo `_cor` do legado) ─────────────────────
  // Não é um terceiro endereço do cliente: é o da EMPRESA dele. O contrato já
  // nomeia `Cli_empresa_cor`, `Cli_cargo_cor` e `Cli_DataFundacao_cor` como bloco
  // próprio, e `founded_on` é a fundação dessa empresa — nunca `birth_date`.
  ['Cli_CEP_cor', { destino: 'business_address_zip_code', feitio: 'cep' }],
  ['Cli_Endereco_cor', { destino: 'business_address_street', feitio: 'texto' }],
  ['Cli_numero_cor', { destino: 'business_address_number', feitio: 'texto' }],
  ['Cli_complemento_cor', { destino: 'business_address_complement', feitio: 'texto' }],
  ['Cli_Bairro_cor', { destino: 'business_address_district', feitio: 'texto' }],
  // `business_address_city` não entra: o `Clientes` do Softlux tem
  // `Cli_codcidade_cor` e `Cli_UF_cor` e NÃO tem `Cli_Cidade_cor` — o endereço da
  // empresa guarda o código da cidade e não o nome dela. Resolver o código
  // exigiria a tabela de cidades do legado, que a extração não trouxe.
  ['Cli_UF_cor', { destino: 'business_address_state', feitio: 'uf' }],
  ['Cli_empresa_cor', { destino: 'business_name', feitio: 'texto' }],
  ['Cli_cargo_cor', { destino: 'business_role', feitio: 'texto' }],
  ['cli_CNPJComercial', { destino: 'business_document', feitio: 'documento' }],
  ['Cli_DataFundacao_cor', { destino: 'founded_on', feitio: 'data' }],

  // ── Banco de repasse ───────────────────────────────────────────────────────
  ['Cli_banco', { destino: 'payout_bank_number', feitio: 'texto' }],
  ['Cli_agencia', { destino: 'payout_branch_number', feitio: 'texto' }],
  ['Cli_conta', { destino: 'payout_account_number', feitio: 'texto' }],

  // ── Texto livre ────────────────────────────────────────────────────────────
  ['Cli_OBS', { destino: 'notes', feitio: 'texto' }],
])

/**
 * As colunas que o dump traz e o Cabinet NÃO guarda — com o motivo, uma por uma.
 *
 * Esta tabela é metade do valor do ETL, do mesmo jeito que as 211 telas sem
 * destino são metade do valor da fase 1. Ela é o inventário do cadastro de
 * cliente que ainda falta construir, medido contra o que a operação de fato
 * preenche. Coluna que aparecer no dump e não estiver nem aqui nem no `MAPA_CLIENTE`
 * é reportada como DESCONHECIDA: ou o Softlux ganhou coluna, ou a exportação
 * mudou, e nos dois casos alguém precisa olhar.
 */
export const SEM_DESTINO = new Map<string, string>([
  ['Cli_codcidade', 'o Cabinet guarda cidade como texto em `address_city`; o código é do legado'],
  [
    'Cli_codcidade_cob',
    'código de cidade do legado, no endereço de cobrança; o Cabinet guarda texto',
  ],
  [
    'Cli_codcidade_cor',
    'código de cidade do legado, no endereço da empresa; o Cabinet guarda texto',
  ],
  ['Cli_Construcao', 'marca de obra; a obra do cliente é entidade própria no Cabinet (0027)'],
  ['Cli_TipoConsumidor', 'consumidor final × contribuinte é regra FISCAL, e o fiscal é outra fase'],
  ['Cli_Contribuinte', 'marca de contribuinte de ICMS — regra FISCAL, e o fiscal é outra fase'],
  ['cli_isento', 'isenção de IE é decisão FISCAL, não um campo do cadastro'],
  ['Cli_Suframa', 'inscrição SUFRAMA — fiscal'],
  ['COD_ATIVID', 'código de atividade (CNAE) — regra fiscal, e o fiscal é outra fase'],
  ['Cli_LimitCredVend', 'limite de crédito: o financeiro do Cabinet não tem crédito de cliente'],
  [
    'Cli_LimitCredTotal',
    'limite de crédito total: o financeiro do Cabinet não tem crédito de cliente',
  ],
  ['cli_LimiteDesconto', 'limite de desconto por cliente: sem equivalente no Cabinet'],
  ['Ind_codigo', 'indicador → `specifier_id`, que é uuid de OUTRO parceiro; exige segunda passada'],
  [
    'CatCli_Codigo',
    'categoria → `category_id` em `catalog_lookups`; `CategoriaCliente` veio com 0 linhas',
  ],
  ['Cli_estadocivil', 'sem campo no Cabinet'],
  [
    'Cli_conjuge',
    'cônjuge caberia em `partner_contacts` — ver o LEIA-ME sobre por que não nesta fase',
  ],
  ['Cli_dtnasc_conjuge', 'dados do cônjuge — ver o LEIA-ME sobre por que não nesta fase'],
  ['Cli_conj_Fcomercial', 'dados do cônjuge — ver o LEIA-ME sobre por que não nesta fase'],
  ['Cli_conj_Fresidencial', 'dados do cônjuge — ver o LEIA-ME sobre por que não nesta fase'],
  ['Cli_conj_celular', 'dados do cônjuge — ver o LEIA-ME sobre por que não nesta fase'],
  ['cli_pai', 'filiação: sem campo no Cabinet'],
  ['cli_mae', 'filiação: sem campo no Cabinet'],
  ['cli_naturalidade', 'naturalidade: sem campo no Cabinet'],
  ['cli_nacionalidade', 'nacionalidade: sem campo no Cabinet'],
  ['cli_PropCFP', 'bloco do PROPRIETÁRIO/avalista (12 colunas): sem equivalente no Cabinet'],
  ['cli_PropRG', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropRgOrg', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropRgOrgUF', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropNome', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropEndereco', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropNumero', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropComplemento', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropCodCidade', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropCEP', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['cli_PropBairro', 'bloco do PROPRIETÁRIO/avalista: sem equivalente no Cabinet'],
  ['Cli_EnderecoBanco', 'bloco de banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['Cli_SWIFT_BIC', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['Cli_ABA', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['Cli_IBAN', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['cli_TempoCtbancaria', 'tempo de conta bancária: sem equivalente no Cabinet'],
  ['Cli_CaminhoFoto', 'caminho de arquivo na rede da loja; o Cabinet não tem foto de parceiro'],
  ['Cli_EnderecoCompl', 'colunas de endereço duplicadas do legado, sem uso conhecido'],
  ['Cli_NumCompl', 'coluna de endereço duplicada do legado, sem uso conhecido'],
  ['Cli_ComplEndereco', 'coluna de endereço duplicada do legado, sem uso conhecido'],
  [
    'Emp_CodClienteFornec',
    'ligação cliente↔fornecedor do legado; no Cabinet os papéis são flags do mesmo parceiro',
  ],
  ['Emp_codigo', 'empresa do legado; aqui quem diz a empresa é `--empresa`, não a linha'],
  [
    'usr_cod_criacao',
    'auditoria do legado; o Cabinet tem `audit_log` próprio e não importa rastro alheio',
  ],
  ['usr_dt_hr_criacao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
  ['usr_cod_alteracao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
  ['usr_dt_hr_alteracao', 'auditoria do legado; o Cabinet tem `audit_log` próprio'],
])

/** `Cli_tp_pessoa` é nvarchar(20) e o dump vai dizer como ele escreve. */
export const VOCABULARIO_PESSOA = new Map<string, 'individual' | 'company'>([
  ['F', 'individual'],
  ['FISICA', 'individual'],
  ['PESSOA FISICA', 'individual'],
  ['PF', 'individual'],
  ['J', 'company'],
  ['JURIDICA', 'company'],
  ['PESSOA JURIDICA', 'company'],
  ['PJ', 'company'],
])

/** Tira acento e caixa para o vocabulário não precisar de uma linha por grafia. */
function achatar(valor: string): string {
  return valor
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
}

export type ProblemaNoDump = { coluna: string; queixa: string }

/**
 * Confere o mapa contra o cabeçalho que o dump tem AGORA.
 *
 * A doença é a mesma da fase 1 — mapa e fonte se separaram — e o remédio também:
 * reprovar antes de traduzir. Coluna que o mapa espera e o dump não tem produziria
 * 9.322 parceiros com o campo em branco e nenhum aviso, que é a falha mais cara
 * daqui: o SQL roda, o relatório conta certo, e o dado só falta.
 *
 * Coluna a MAIS não reprova — ela vira "desconhecida" no relatório. Recusar a
 * carga inteira porque o Softlux ganhou uma coluna seria transformar informação
 * em bloqueio.
 */
export function conferirDump(colunas: readonly string[]): ProblemaNoDump[] {
  const presentes = new Set(colunas)
  const problemas: ProblemaNoDump[] = []

  for (const coluna of ['Cli_Codigo', 'Cli_Nome', 'cli_situacao', 'Cli_tp_pessoa', 'Cli_IE_RG']) {
    if (!presentes.has(coluna)) {
      problemas.push({ coluna, queixa: 'o ETL trata esta coluna à parte e o dump não a tem' })
    }
  }
  for (const [coluna, campo] of MAPA_CLIENTE) {
    if (!presentes.has(coluna)) {
      problemas.push({ coluna, queixa: `mapeada para \`${campo.destino}\`, e o dump não a tem` })
    }
  }
  return problemas
}

/**
 * As colunas de `partners` que NENHUMA coluna do dump de cliente alimenta.
 *
 * O gêmeo de `SEM_DESTINO`, do outro lado da fronteira: um mede o que o legado
 * tem e o Cabinet não guarda, o outro mede o que o Cabinet guarda e este dump não
 * traz. Alguns são de outra fase (`sells_resale` é do fornecedor), outros exigem
 * segunda passada (`specifier_id`, `category_id`), e `business_address_city` não
 * tem fonte alguma — o `Clientes` guarda `Cli_codcidade_cor` e não o nome.
 */
export function camposSemFonte(): string[] {
  const alimentados = new Set([...MAPA_CLIENTE.values()].map((c) => c.destino))
  // Os três que o mapa não nomeia porque não são cópia de coluna: `person_type`
  // sai do vocabulário e os outros dois dividem `Cli_IE_RG` conforme ele.
  alimentados.add('person_type')
  alimentados.add('state_registration')
  alimentados.add('identity_document')
  return [...COLUNAS_DE_PARCEIRO.keys()].filter((c) => !alimentados.has(c)).sort()
}

/** O que sai do estágio 2 e o estágio 3 transforma em `INSERT`. */
export type ParceiroTraduzido = {
  /** `Cli_Codigo`, que vira `partner_tenant.code`. */
  codigo: string
  legalName: string
  /** `null` quando o legado não tem documento, ou quando outro código já o levou. */
  documento: string | null
  ativo: boolean
  /** Coluna de `partners` → valor. Só o que tem valor entra. */
  valores: ReadonlyMap<string, string>
}

export type ValorRecusado = {
  codigo: string
  coluna: string
  valor: string
  motivo: string
}

export type Relatorio = {
  linhas: number
  importaveis: number
  rejeitadas: { codigo: string; linha: number; motivo: string }[]
  colunasSemDestino: { coluna: string; motivo: string }[]
  colunasDesconhecidas: string[]
  camposSemFonte: string[]
  pessoa: { individual: number; company: number; semTipo: number }
  vocabularioDesconhecido: Map<string, Map<string, number>>
  /** `Cli_tp_pessoa` diz um tipo e o documento tem o tamanho do outro. Só conta. */
  divergenciaDePessoa: { codigo: string; tipo: string; documento: string }[]
  documentos: { cpf: number; cnpj: number; sem: number }
  /** Mesmo documento em mais de um `Cli_Codigo`. O primeiro fica com ele. */
  documentosRepetidos: { documento: string; codigos: string[] }[]
  /** IE/RG que caiu em `state_registration` por falta de tipo de pessoa. */
  ieSemTipoDePessoa: number
  recusados: ValorRecusado[]
}

function soAlfanumerico(valor: string): string {
  return valor.replace(/[^0-9A-Za-z]/g, '').toUpperCase()
}

function soDigitos(valor: string): string {
  return valor.replace(/\D/g, '')
}

/**
 * `dd/mm/aaaa` e `aaaa-mm-dd[ resto]` viram ISO; o resto é recusado.
 *
 * As duas grafias existem no mesmo dump porque `Cli_dataNasc` é nvarchar (a data
 * chega como o operador digitou) e `Cli_DataFundacao_cor` é datetime (o SSMS
 * exporta `2014-03-27 00:00:00.000`). Não há terceira forma tolerada: `03/04/14`
 * é ambíguo em ano e uma escolha aqui viraria data errada no banco.
 */
export function paraIso(valor: string): string | null {
  const brasileira = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(valor)
  if (brasileira) {
    const [, dia, mes, ano] = brasileira
    return conferirCalendario(`${ano}-${mes}-${dia}`)
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(valor)
  if (iso) return conferirCalendario(`${iso[1]}-${iso[2]}-${iso[3]}`)
  return null
}

/**
 * `31/02/2020` casa a expressão e não existe no calendário.
 *
 * Sem esta conferência, o Postgres estouraria a carga inteira por uma data que o
 * legado guardou como texto. Recusar o CAMPO e seguir é o comportamento certo:
 * uma data de nascimento errada não vale um cadastro perdido.
 */
function conferirCalendario(iso: string): string | null {
  const data = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(data.getTime())) return null
  if (data.toISOString().slice(0, 10) !== iso) return null
  // `01/01/0000` sobrevive a tudo acima: casa a expressão, e em JS o ano 0 é uma
  // data válida (ISO 8601 o define como 1 a.C.). O Postgres NÃO o tem — o
  // calendário dele começa em 4713 a.C. e pula o ano zero —, então
  // `DATE '0000-01-01'` responde `date/time field value out of range` e derruba a
  // transação inteira. Uma linha assim em 9.322 custaria a carta toda, e
  // `Cli_dataNasc` é texto digitado à mão: `0000` é o que sai de um campo que o
  // operador tabulou sem preencher.
  const ano = Number(iso.slice(0, 4))
  return ano >= 1800 && ano <= 2200 ? iso : null
}

/** Aplica o feitio. `null` = não há valor; `{recusa}` = há, e não serve. */
function amoldar(bruto: string, feitio: Feitio): string | null | { recusa: string } {
  const valor = bruto.trim()
  if (valor === '') return null
  switch (feitio) {
    case 'texto':
      return valor
    case 'documento': {
      const limpo = soAlfanumerico(valor)
      if (limpo === '') return null
      if (limpo.length !== 11 && limpo.length !== 14) {
        return { recusa: `não tem 11 (CPF) nem 14 (CNPJ) caracteres: ${limpo.length}` }
      }
      return limpo
    }
    case 'cep': {
      const limpo = soDigitos(valor)
      if (limpo === '') return null
      if (limpo.length !== 8) return { recusa: `CEP com ${limpo.length} dígitos, não 8` }
      return limpo
    }
    case 'uf': {
      const limpo = valor.replace(/[^A-Za-zÀ-ÿ]/g, '').toUpperCase()
      if (limpo === '') return null
      if (limpo.length !== 2) return { recusa: `UF com ${limpo.length} letras, não 2` }
      return limpo
    }
    case 'data': {
      const iso = paraIso(valor)
      if (iso) return iso
      return {
        recusa: /^\d{2}\/\d{2}\/\d{4}$|^\d{4}-\d{2}-\d{2}/.test(valor)
          ? 'data com forma certa e fora do calendário (dia inexistente, ou ano fora de 1800–2200)'
          : 'data que não é `dd/mm/aaaa` nem `aaaa-mm-dd`',
      }
    }
  }
}

/**
 * Traduz o dump inteiro, e conta tudo que não coube.
 *
 * A ordem de saída é a do arquivo, e o arquivo sai ordenado por `Cli_Codigo` pela
 * receita — duas execuções produzem o mesmo texto, e é isso que permite comparar
 * o SQL de hoje com o de ontem por `diff`.
 */
export function traduzirClientes(dump: DumpDeClientes): {
  parceiros: ParceiroTraduzido[]
  relatorio: Relatorio
} {
  const conhecidas = new Set([
    ...MAPA_CLIENTE.keys(),
    ...SEM_DESTINO.keys(),
    'Cli_Codigo',
    'Cli_tp_pessoa',
    'Cli_IE_RG',
    'cli_situacao',
  ])

  const relatorio: Relatorio = {
    linhas: dump.clientes.length,
    importaveis: 0,
    rejeitadas: [],
    colunasSemDestino: dump.colunas
      .filter((c) => SEM_DESTINO.has(c))
      .map((c) => ({ coluna: c, motivo: SEM_DESTINO.get(c) ?? '' })),
    colunasDesconhecidas: dump.colunas.filter((c) => !conhecidas.has(c)),
    camposSemFonte: camposSemFonte(),
    pessoa: { individual: 0, company: 0, semTipo: 0 },
    vocabularioDesconhecido: new Map(),
    divergenciaDePessoa: [],
    documentos: { cpf: 0, cnpj: 0, sem: 0 },
    documentosRepetidos: [],
    ieSemTipoDePessoa: 0,
    recusados: [],
  }

  const anotarVocabulario = (coluna: string, valor: string) => {
    const porValor = relatorio.vocabularioDesconhecido.get(coluna) ?? new Map<string, number>()
    porValor.set(valor, (porValor.get(valor) ?? 0) + 1)
    relatorio.vocabularioDesconhecido.set(coluna, porValor)
  }

  const parceiros: ParceiroTraduzido[] = []
  const codigosVistos = new Set<string>()
  const donoDoDocumento = new Map<string, string>()
  const repetidos = new Map<string, string[]>()

  for (const cliente of dump.clientes) {
    const traduzido = traduzirUm(cliente, relatorio, anotarVocabulario)
    if ('motivo' in traduzido) {
      relatorio.rejeitadas.push({
        codigo: cliente.codigo,
        linha: cliente.linha,
        motivo: traduzido.motivo,
      })
      continue
    }
    if (codigosVistos.has(traduzido.codigo)) {
      // `Cli_Codigo` é a âncora do vínculo, e vínculo é (empresa, parceiro). Dois
      // cadastros com o mesmo código não têm como virar dois vínculos distintos —
      // e escolher um seria descartar o outro em silêncio.
      relatorio.rejeitadas.push({
        codigo: cliente.codigo,
        linha: cliente.linha,
        motivo: 'Cli_Codigo repetido no dump',
      })
      continue
    }
    codigosVistos.add(traduzido.codigo)

    // Documento é identidade no Cabinet (`uq_partners_document`). Dois cadastros
    // do legado com o mesmo CPF são um problema DELE, e a carga não tem como
    // resolvê-lo: fundir os dois inventaria uma fusão, e `partner_tenant` só
    // guarda um código por parceiro, então o segundo código sumiria. O primeiro
    // fica com o documento; os outros entram como cadastro próprio, sem
    // documento, e o relatório nomeia o par para alguém decidir pela tela.
    if (traduzido.documento) {
      const dono = donoDoDocumento.get(traduzido.documento)
      if (dono) {
        const lista = repetidos.get(traduzido.documento) ?? [dono]
        lista.push(traduzido.codigo)
        repetidos.set(traduzido.documento, lista)
        traduzido.valores.delete('document')
        traduzido.documento = null
      } else {
        donoDoDocumento.set(traduzido.documento, traduzido.codigo)
      }
    }

    parceiros.push(traduzido)
    relatorio.importaveis++
  }

  // A contagem sai daqui, e não de dentro da tradução de cada linha: o dedup de
  // documento repetido acontece DEPOIS, e contar antes dele fazia o relatório
  // discordar do próprio SQL da mesma execução — o cadastro que perde o documento
  // continuava somando como CNPJ enquanto o `INSERT` o gravava nulo.
  for (const p of parceiros) {
    if (p.documento === null) relatorio.documentos.sem++
    else if (p.documento.length === 11) relatorio.documentos.cpf++
    else relatorio.documentos.cnpj++
  }

  relatorio.documentosRepetidos = [...repetidos.entries()]
    .map(([documento, codigos]) => ({ documento, codigos }))
    .sort((a, b) => a.documento.localeCompare(b.documento))

  return { parceiros, relatorio }
}

type EmProgresso = Omit<ParceiroTraduzido, 'valores' | 'documento'> & {
  valores: Map<string, string>
  documento: string | null
}

function traduzirUm(
  cliente: ClienteDoLegado,
  relatorio: Relatorio,
  anotarVocabulario: (coluna: string, valor: string) => void,
): EmProgresso | { motivo: string } {
  const campos = cliente.campos
  const codigo = (campos.Cli_Codigo ?? '').trim()
  if (codigo === '') return { motivo: 'sem `Cli_Codigo` — não há como ancorar o vínculo' }
  if (codigo.length > 30) return { motivo: '`Cli_Codigo` maior que `partner_tenant.code` (30)' }

  const nome = (campos.Cli_Nome ?? '').trim()
  // `legal_name` é NOT NULL, e um parceiro sem nome não é um parceiro incompleto:
  // é uma linha que nenhuma tela conseguiria mostrar.
  if (nome === '') return { motivo: 'sem `Cli_Nome`' }
  if (nome.length > 160) return { motivo: `\`Cli_Nome\` com ${nome.length} caracteres (teto 160)` }

  const valores = new Map<string, string>()
  const recusar = (coluna: string, valor: string, motivo: string) => {
    relatorio.recusados.push({ codigo, coluna, valor, motivo })
  }

  const tipo = achatar(campos.Cli_tp_pessoa ?? '')
  let pessoa: 'individual' | 'company' | null = null
  if (tipo !== '') {
    pessoa = VOCABULARIO_PESSOA.get(tipo) ?? null
    if (pessoa === null) anotarVocabulario('Cli_tp_pessoa', campos.Cli_tp_pessoa ?? '')
  }
  if (pessoa) {
    valores.set('person_type', pessoa)
    relatorio.pessoa[pessoa]++
  } else {
    relatorio.pessoa.semTipo++
  }

  let documento: string | null = null
  for (const [coluna, campo] of MAPA_CLIENTE) {
    const bruto = campos[coluna]
    if (bruto === undefined) continue
    const amoldado = amoldar(bruto, campo.feitio)
    if (amoldado === null) continue
    if (typeof amoldado === 'object') {
      recusar(coluna, bruto.trim(), amoldado.recusa)
      continue
    }
    const limite = COLUNAS_DE_PARCEIRO.get(campo.destino)
    if (limite != null && amoldado.length > limite) {
      recusar(
        coluna,
        amoldado,
        `${amoldado.length} caracteres para \`${campo.destino}\` (teto ${limite}) — não truncado`,
      )
      continue
    }
    valores.set(campo.destino, amoldado)
    if (campo.destino === 'document') documento = amoldado
  }

  // Suspeita, não regra: ver o cabeçalho sobre por que o documento não decide.
  if (documento) {
    const esperado = documento.length === 11 ? 'individual' : 'company'
    if (pessoa && pessoa !== esperado) {
      relatorio.divergenciaDePessoa.push({ codigo, tipo: pessoa, documento })
    }
  }

  // A coluna que serve dois campos. `identity_document` é 20 e `state_registration`
  // é 30 — o mesmo texto cabe num e não no outro, e por isso o teto é conferido
  // DEPOIS de saber para onde vai.
  const ieRg = (campos.Cli_IE_RG ?? '').trim()
  if (ieRg !== '') {
    const destino = pessoa === 'individual' ? 'identity_document' : 'state_registration'
    if (pessoa === null) relatorio.ieSemTipoDePessoa++
    const limite = COLUNAS_DE_PARCEIRO.get(destino) ?? 0
    if (ieRg.length > limite) {
      recusar('Cli_IE_RG', ieRg, `${ieRg.length} caracteres para \`${destino}\` (teto ${limite})`)
    } else {
      valores.set(destino, ieRg)
    }
  }

  return {
    codigo,
    legalName: nome,
    documento,
    ativo: ehAtivo(campos.cli_situacao),
    valores,
  }
}
