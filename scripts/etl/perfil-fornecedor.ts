/**
 * O MAPA do `fornecedor` do Softlux — 58 colunas, uma a uma, como DADO.
 *
 * 868 linhas. O destino é o mesmo par da fase 2: um `partners` no ORG e um
 * `partner_tenant` na empresa. O que muda é a flag de papel (`is_supplier`) e
 * quais colunas alimentam o quê.
 *
 * ## A âncora é `For_codigo`, e ela mora no VÍNCULO
 *
 * `partners` é do ORG e tem `document` único; o código é da EMPRESA
 * (`partner_tenant.code`). Vale aqui a mesma consequência da fase 2: este ETL não
 * precisa de coluna `legacy_id` nenhuma, porque a chave natural já tem lugar no
 * schema — e o parceiro que já entrou como CLIENTE é reaproveitado pelo
 * documento, não duplicado.
 *
 * É por isso que o fornecedor entra DEPOIS do cliente sem estragar nada: a
 * Iluminatti tem o mesmo CNPJ nas duas tabelas do Softlux, e no Cabinet ela é um
 * cadastro com duas flags.
 *
 * ## `For_Razao` é a razão social; `For_Nome` é o nome fantasia
 *
 * A tela de fornecedor do Cabinet pede **Razão Social** como obrigatória e
 * **Nome Fantasia** como opcional, e o legado tem as duas colunas. Então
 * `For_Razao` → `legal_name` e `For_Nome` → `trade_name`.
 *
 * `legal_name` é `NOT NULL`, e um fornecedor com razão em branco e nome
 * preenchido é um fornecedor real. Recusá-lo por causa de qual campo o operador
 * preencheu em 2014 perderia cadastro por motivo de formulário — então
 * `colunasDeNome` lista as duas, na ordem da preferência, e a queda para a
 * segunda é CONTADA e NOMEADA no relatório. As duas vazias: rejeitada, com o
 * motivo na linha.
 *
 * ## As três decisões que um leitor razoável esperaria ao contrário
 *
 * **`For_fone2` NÃO entra.** O Cabinet tem quatro telefones com NATUREZA
 * declarada — celular, comercial, residencial, fax — e o legado tem "Fone 1" e
 * "Fone 2", duas linhas sem natureza nenhuma. `For_fone1` vira `business_phone`
 * porque fornecedor é empresa e comercial é o que ele é. Para o segundo não há
 * campo honesto: `mobile_phone` diz "celular" no contrato, e gravar uma linha
 * fixa ali mostraria dado errado com cara de dado certo — a mesma razão pela qual
 * a fase 2 se recusa a pôr RG em "Inscrição Estadual". `partner_contacts` (0025)
 * é o lugar dele, e é outra fase.
 *
 * **`For_ForneceTipoProduto` não acende `sells_resale`/`sells_materials`.** A
 * `0052` criou as duas flags dizendo que "o legado tem exatamente estas duas,
 * marcáveis JUNTAS", e a tela do Cabinet as mostra como "Fornece produto para
 * revenda" e "Materiais". No `fornecedor` do Softlux, porém, o que existe é UMA
 * coluna `int` — sem tabela de apoio na extração e sem FK: `bdprincipal-fks.csv`
 * não tem nenhuma linha saindo de `fornecedor`, e não há tabela `TipoProduto`.
 * Decidir que `1` é revenda e `2` é material seria inventar o vocabulário em 868
 * cadastros de uma vez. Ela vai para o INVENTÁRIO: o relatório tabula os valores
 * distintos com a contagem de cada um, e a decisão se toma com o número na
 * frente. Até lá as duas flags ficam no `DEFAULT false` da `0052`.
 *
 * **Seis campos entram no banco e nenhuma tela os mostra ainda.** `website`,
 * `short_name`, `special_name`, `payout_bank_name`, `delivery_days` e
 * `minimum_billing_cents` existem nas migrações `0037`/`0052` e **não estão no
 * `PartnerDto` do contrato**. Carregá-los assim mesmo é o certo: a coluna existe,
 * o dado existe, e descartá-lo agora obrigaria a reimportar o dump quando o
 * contrato os publicar. O inverso — inventar o caminho de leitura — é que seria
 * proibido, e este ETL não toca em `contracts/`.
 *
 * ## Dinheiro não passa por float, nem aqui nem na consulta
 *
 * `for_faturamento_minimo` é `float` no SQL Server e `minimum_billing_cents` é
 * `bigint` em centavos — float para dinheiro é veto do projeto. A conversão é
 * aritmética de INTEIRO sobre os dígitos da string (`centavos`, da fase 3), e o
 * parser recusa o ponto de propósito: `1.234,56` poderia ser milhar brasileiro ou
 * decimal americano, e as duas leituras diferem por um fator de MIL num campo de
 * dinheiro. Por isso a consulta de exportação converte o `float` para a vírgula
 * na ORIGEM, que é onde ainda se sabe o que o valor era.
 */

import type { PerfilDeLeitura } from './legado-parceiros.ts'
import type { Campo, PerfilDeMapa } from './mapa-parceiros.ts'

export const LEITURA_DE_FORNECEDOR: PerfilDeLeitura = {
  rotulo: 'fornecedor',
  ancora: 'For_codigo',
  variavel: 'CABINET_DUMP_FORNECEDOR',
  textoLivre: ['for_obs'],
}

/**
 * Coluna do `fornecedor` → coluna de `partners`.
 *
 * Fora daqui, tratadas à parte porque não são cópia de uma coluna para outra:
 * `For_codigo` (a âncora, vai para o vínculo), `For_Razao`/`For_Nome` (o nome, e
 * qual deles), `For_Tipopessoa` (vocabulário) e `for_situacao` (vira o `active`
 * do vínculo).
 */
const MAPA: ReadonlyMap<string, Campo> = new Map<string, Campo>([
  // ── Identificação ──────────────────────────────────────────────────────────
  [
    'For_Nome',
    {
      destino: 'trade_name',
      feitio: 'texto',
      nota: 'Nome fantasia. Também é a SEGUNDA fonte de `legal_name` — ver o cabeçalho.',
    },
  ],
  ['For_cnpj_cpf', { destino: 'document', feitio: 'documento' }],
  [
    'For_IE',
    {
      destino: 'state_registration',
      feitio: 'texto',
      nota: 'Inscrição estadual e mais nada — é o que `PartnerDto.stateRegistration` diz citando `For_IE`. Não há RG de fornecedor para dividir a coluna.',
    },
  ],
  [
    'For_Sigla',
    {
      destino: 'short_name',
      feitio: 'texto',
      nota: 'A SIGLA (`nvarchar(3)`): o que cabe na coluna da grade e no rótulo de impressão, onde a razão social não cabe (`0052`).',
    },
  ],
  [
    'for_nome_especial',
    {
      destino: 'special_name',
      feitio: 'texto',
      nota: 'O nome ESPECIAL, e ele não é fantasia: fantasia é como a empresa se apresenta ao mundo, este é como a CASA a chama (`0052`).',
    },
  ],

  // ── Contato ────────────────────────────────────────────────────────────────
  ['For_email', { destino: 'email', feitio: 'texto' }],
  [
    'For_fone1',
    {
      destino: 'business_phone',
      feitio: 'texto',
      nota: 'Fornecedor é empresa, e comercial é a natureza que ele tem. `For_fone2` não entra — ver o cabeçalho.',
    },
  ],
  ['For_fax', { destino: 'fax', feitio: 'texto' }],
  ['For_web', { destino: 'website', feitio: 'texto' }],
  ['For_Facebook', { destino: 'facebook', feitio: 'texto' }],
  ['For_Instagram', { destino: 'instagram', feitio: 'texto' }],

  // ── Endereço ───────────────────────────────────────────────────────────────
  ['For_CEP', { destino: 'address_zip_code', feitio: 'cep' }],
  ['For_Endereco', { destino: 'address_street', feitio: 'texto' }],
  ['For_numero', { destino: 'address_number', feitio: 'texto' }],
  ['For_complemento', { destino: 'address_complement', feitio: 'texto' }],
  ['For_Bairro', { destino: 'address_district', feitio: 'texto' }],
  ['For_Cidade', { destino: 'address_city', feitio: 'texto' }],
  ['For_UF', { destino: 'address_state', feitio: 'uf' }],

  // ── Compra ─────────────────────────────────────────────────────────────────
  [
    'For_prazo_entrega',
    {
      destino: 'delivery_days',
      feitio: 'inteiro',
      nota: 'Dias CORRIDOS, como o fornecedor promete. `0` é valor legítimo e distinto de nulo (`0037`).',
    },
  ],
  [
    'for_faturamento_minimo',
    {
      destino: 'minimum_billing_cents',
      feitio: 'dinheiro',
      nota: '`float` no legado, centavos aqui. A vírgula é posta na consulta de exportação — ver o cabeçalho.',
    },
  ],

  // ── Banco de repasse ───────────────────────────────────────────────────────
  ['for_codigo_banco', { destino: 'payout_bank_number', feitio: 'texto' }],
  ['for_banco', { destino: 'payout_bank_name', feitio: 'texto' }],
  ['for_cod_agencia', { destino: 'payout_branch_number', feitio: 'texto' }],
  ['for_conta', { destino: 'payout_account_number', feitio: 'texto' }],

  // ── Texto livre ────────────────────────────────────────────────────────────
  [
    'for_obs',
    {
      destino: 'notes',
      feitio: 'texto',
      nota: 'É o que `PartnerDto.notes` nomeia, junto com `Cli_OBS`. `text` no legado — a coluna que exige o `REPLACE` da receita.',
    },
  ],
])

/**
 * As colunas que o dump traz e o Cabinet NÃO guarda — com o motivo, uma por uma.
 *
 * Esta tabela é metade do valor do ETL, como as 211 telas da fase 1 e as 51
 * colunas de cliente da fase 2: é o inventário do cadastro de FORNECEDOR que
 * ainda falta construir, medido contra o que a operação de fato preenche. Coluna
 * que aparecer no dump e não estiver nem aqui nem no mapa é reportada como
 * DESCONHECIDA — ou o Softlux ganhou coluna, ou a exportação mudou, e nos dois
 * casos alguém precisa olhar.
 */
const SEM_DESTINO: ReadonlyMap<string, string> = new Map<string, string>([
  [
    'For_fone2',
    'segunda linha telefônica SEM natureza declarada; os quatro telefones do Cabinet têm rótulo, e `partner_contacts` (0025) é o lugar — ver o cabeçalho',
  ],
  [
    'For_Email_Ordem',
    'e-mail para onde a ORDEM DE COMPRA é enviada; `partners.email` é um só, e sobrescrevê-lo trocaria o contato pelo endereço de recebimento de pedido',
  ],
  ['For_codcidade', 'o Cabinet guarda cidade como texto em `address_city`; o código é do legado'],
  [
    'For_tp_material',
    'texto livre de 30 caracteres descrevendo o que o fornecedor vende; sem campo no Cabinet e distinto das duas flags da `0052`',
  ],
  [
    'For_ForneceTipoProduto',
    '`int` sem tabela de apoio e sem FK na extração; seria a fonte de `sells_resale`/`sells_materials` e o vocabulário não existe — ver o cabeçalho e o INVENTÁRIO',
  ],
  [
    'for_classificacao',
    'classificação de uma letra (A/B/C); `partners` não tem coluna de classificação de fornecedor',
  ],
  [
    'For_prazo_medio_pag',
    'prazo médio de PAGAMENTO; a `0037` trouxe `delivery_days` (entrega) e `minimum_billing_cents`, e não este — a tela do front já o pede, o banco ainda não o guarda',
  ],
  ['Fpg_codigo', 'forma de pagamento padrão do fornecedor; sem equivalente no cadastro'],
  [
    'for_operacao',
    'operação da conta bancária (corrente/poupança); o repasse do Cabinet é banco/agência/conta',
  ],
  [
    'ban_codigo',
    'segundo código de banco, ao lado de `for_codigo_banco`; um dos dois é o vivo e o dado não diz qual — ver o INVENTÁRIO',
  ],
  ['For_NIB', 'bloco de banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['For_Iban', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  ['For_BicSwift', 'banco INTERNACIONAL: o repasse do Cabinet é banco/agência/conta'],
  [
    'Tra_codigo',
    'transportadora padrão; a `0052` a deixou de fora em voz alta — no legado ela é um `Con_tpcadastro` de `Contatos`, não entidade, e escolher a modelagem congelaria uma decisão que ninguém tomou',
  ],
  ['col_cidade', 'cidade de COLETA da mercadoria; sem equivalente no Cabinet'],
  ['col_uf', 'UF de COLETA da mercadoria; sem equivalente no Cabinet'],
  ['For_suframa', 'inscrição SUFRAMA — regra FISCAL, e o fiscal é outra fase'],
  [
    'For_JuntarCodigoAcabOrdem',
    'regra de IMPRESSÃO da ordem de compra (juntar o código do acabamento); não é campo de cadastro',
  ],
  [
    'For_TipoComunic1',
    'bloco de COMUNICADORES (tipo + endereço, dois pares): o front tem o bloco, `partners` não tem as colunas',
  ],
  ['For_TipoComunic2', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  ['For_EnderecoComunic1', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  ['For_EnderecoComunic2', 'bloco de COMUNICADORES: `partners` não tem as colunas'],
  [
    'Emp_CodClienteFornec',
    'ligação fornecedor↔cliente do legado; no Cabinet os papéis são flags do MESMO parceiro, e é o documento que os une',
  ],
  [
    'For_EmpresaCompradora',
    'empresa compradora: a `0037` a modelou como tabela própria COM VIGÊNCIA (`supplier_buying_company`), não como coluna — carregá-la exige decidir a data de início, que o legado não tem',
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

/**
 * As colunas cujos VALORES DISTINTOS o relatório tabula.
 *
 * Não é curiosidade: são as perguntas que só o dado responde, e que o script não
 * pode responder sozinho sem inventar. Elas saem contadas para que a decisão seja
 * tomada com o número na frente — o mesmo papel que a conferência de ouro da fase
 * 3 cumpre para o cálculo de preço.
 */
const INVENTARIAR: ReadonlyMap<string, string> = new Map<string, string>([
  [
    'For_ForneceTipoProduto',
    'seria `sells_resale`/`sells_materials` (`0052`) e não tem vocabulário; os valores distintos dizem se são duas flags, três estados ou uma máscara de bits',
  ],
  [
    'for_classificacao',
    'a letra da classificação: quantas existem decide se vale uma coluna ou um lookup',
  ],
  [
    'ban_codigo',
    'contra `for_codigo_banco`: se uma delas vier sempre vazia, a outra é a viva e o mapa pode ser simplificado',
  ],
])

export const PERFIL_FORNECEDOR: PerfilDeMapa = {
  rotulo: 'fornecedor',
  papel: 'is_supplier',
  ancora: 'For_codigo',
  colunasDeNome: ['For_Razao', 'For_Nome'],
  colunaSituacao: 'for_situacao',
  colunaTipoPessoa: 'For_Tipopessoa',
  mapa: MAPA,
  semDestino: SEM_DESTINO,
  inventariar: INVENTARIAR,
}
