/**
 * SEMEADURA DE DESENVOLVIMENTO — o banco de dev nasce vazio, e isso já custou caro.
 *
 * `pnpm migrate` cria as tabelas e mais nada. A suíte não sente porque cada teste
 * semeia o próprio cenário por Testcontainers, mas o par local (API em `:3000` +
 * front em `:5173`) precisa de uma pessoa com senha de verdade para o login real
 * acontecer — e em 18/08 isso foi feito na mão, comando a comando, para provar o
 * cookie atravessando o proxy. Trabalho manual que todo par local futuro repetiria.
 *
 * **Idempotente por procura, não por `ON CONFLICT`:** cada passo confere antes de
 * inserir. Rodar duas vezes não duplica, e rodar sobre um banco semeado à mão
 * aproveita o que já está lá em vez de brigar com ele.
 *
 * **Aqui fica a base do GRUPO** — organização, empresas, colaborador, lookups,
 * catálogo e os cadastros de parceiro. O grafo de cada empresa (orçamento,
 * pedido, CRM, planner, tarefas, atividades e kardex) mora em
 * `semear-dev-empresa.ts`, e o motivo da separação é a fronteira: o que está
 * aqui não tem `tenant_id` e é escrito com o pool direto; o que está lá é todo
 * por empresa e só existe dentro de `comEmpresa`. Misturar os dois num arquivo
 * só faria a próxima tabela nascer no lado errado da linha.
 *
 * Conecta como DONO do schema (`DATABASE_URL_MIGRACAO`), não como runtime: as
 * tabelas por empresa têm `FORCE ROW LEVEL SECURITY`, então nem o dono escapa da
 * política — daí `comEmpresa` também aqui.
 *
 * NUNCA rodar contra produção: é dado de mentira com senha conhecida, e o script
 * recusa quando `NODE_ENV=production`.
 */

import { Pool } from 'pg'
import type { Kind } from '../../modules/catalogo/lookups.ts'
import { protegerSenha } from '../auth/senha.ts'
import { comEmpresa } from '../tenancy/contexto.ts'
import { urlDoBanco } from './ambiente.ts'
import {
  type ParceirosDoGrupo,
  type Perfil,
  type ResumoDaEmpresa,
  semearGrafoDaEmpresa,
  type VarianteDaEmpresa,
} from './semear-dev-empresa.ts'

/** A mesma senha que o `ao-vivo.test.ts` do front usa por padrão. */
const SENHA = process.env.CABINET_SENHA_DEV ?? 'senha-de-desenvolvimento'
const EMAIL = process.env.CABINET_EMAIL_DEV ?? 'demo@vertz.dev'
/**
 * A pessoa do financeiro. E-mail próprio porque o papel é outro — ver
 * `pessoaDoFinanceiro`: `operator-full` não alcança o módulo, por decisão.
 */
const EMAIL_FINANCEIRO = process.env.CABINET_EMAIL_FINANCEIRO_DEV ?? 'financeiro@vertz.dev'

type Empresa = { id: string; code: string; nome: string }

/** Uma variante do catálogo do GRUPO, antes de saber o preço de cada empresa. */
type ProdutoSemeado = {
  code: string
  descricao: string
  variantes: Array<{ id: string; acabamento: string; tamanho: string }>
  /** Preço por empresa, na ordem de `empresas`. `null` = a empresa não precificou. */
  precos: Array<number | null>
}

export type Semeadura = {
  organizacaoId: string
  empresas: Empresa[]
  colaborador: { id: string; email: string; senha: string }
  /** Papel custom com as três ações do módulo — o `operator-full` não as tem. */
  financeiro: { id: string; email: string; senha: string }
  produtos: number
  parceiros: number
  /** Itens de `catalog_lookups`, e em quantos kinds — o resumo imprime os dois. */
  apoios: { itens: number; kinds: number }
  grafo: Array<{ empresa: string; resumo: ResumoDaEmpresa }>
}

export async function semearDesenvolvimento(pool: Pool): Promise<Semeadura> {
  const organizacaoId = await organizacao(pool)
  const empresas = [
    await empresa(pool, organizacaoId, 'VERTZ', 'Vertz Iluminação'),
    await empresa(pool, organizacaoId, 'VIAHF', 'Via HF'),
  ]

  const colaborador = await pessoa(pool)
  for (const emp of empresas) await vincular(pool, emp.id, colaborador.id)

  // **A segunda pessoa, e ela existe por uma medição, não por simetria.** O
  // colaborador acima é `operator-full`, e esse papel NÃO alcança o financeiro
  // por decisão declarada em `permissoes.ts`: "Operação completa vende sem mexer
  // no caixa da casa". Com uma pessoa só, as quinze telas do módulo respondem
  // **403** no par local, e quem liga a tela conclui que o handler está quebrado
  // — foi exatamente o que aconteceu na primeira medição desta fase.
  //
  // O papel dela é CUSTOM, montado por checkbox como o admin o montaria: é o
  // caminho que a fase 2 dos papéis desenhou, e usá-lo aqui prova que ele
  // funciona de ponta a ponta.
  const financeiro = await pessoaDoFinanceiro(pool, empresas)

  await lookups(pool)

  // Preço DIFERENTE por empresa de propósito: é o que torna o isolamento visível
  // na tela, e não só no teste. Mesma variante, dois valores, duas empresas.
  const produtos = [
    await produto(pool, 'LUM-001', 'Pendente Órbita', empresas, [18990, 19990], undefined, 'LUM'),
    await produto(
      pool,
      'LUM-002',
      'Spot Embutido Cardan',
      empresas,
      [8990, 9490],
      undefined,
      'LUM',
    ),
    await produto(
      pool,
      'LUM-003',
      'Arandela Linear 60cm',
      empresas,
      [34900, 36900],
      undefined,
      'LUM',
    ),
    // Precificado só na VIAHF, e lá com estoque ABAIXO do mínimo. Na VERTZ ele
    // não tem linha em `product_tenant` nenhuma — é a variante que o kardex vai
    // materializar, e o único jeito de esse caminho existir no banco de dev.
    await produto(
      pool,
      'LUM-004',
      'Trilho Eletrificado 2m',
      empresas,
      [null, 12900],
      { estoque: 1, minimo: 5 },
      // O ÚNICO com tipo diferente, e é isso que o torna útil: com os quatro no
      // mesmo grupo, `productGroup=Luminária` devolveria a lista inteira e o
      // filtro passaria verde sem filtrar nada.
      'PERF',
    ),
  ]

  const parceiros = await parceirosDoGrupo(pool, empresas)

  // O grafo de cada empresa, numa transação por empresa. A VERTZ recebe o
  // cenário completo com as bordas; a VIAHF recebe um menor e com outros nomes —
  // duas empresas com o mesmo conteúdo não provariam isolamento nenhum na tela.
  const grafo: Array<{ empresa: string; resumo: ResumoDaEmpresa }> = []
  for (const [i, emp] of empresas.entries()) {
    const perfil: Perfil = emp.code === 'VERTZ' ? 'completo' : 'enxuto'
    const resumo = await comEmpresa(pool, emp.id, (cliente) =>
      semearGrafoDaEmpresa(cliente, {
        empresaId: emp.id,
        code: emp.code,
        colaboradorId: colaborador.id,
        parceiros,
        variantes: variantesDaEmpresa(produtos, i),
        perfil,
      }),
    )
    grafo.push({ empresa: emp.code, resumo })
  }

  return {
    organizacaoId,
    empresas,
    colaborador: { ...colaborador, senha: SENHA },
    financeiro: { ...financeiro, senha: SENHA },
    produtos: produtos.length,
    parceiros: 4,
    apoios: {
      itens: APOIOS_SEMEADOS.length,
      kinds: new Set(APOIOS_SEMEADOS.map(([kind]) => kind)).size,
    },
    grafo,
  }
}

/** O catálogo do grupo visto POR UMA empresa — cada variante com o preço dela. */
function variantesDaEmpresa(produtos: ProdutoSemeado[], indice: number): VarianteDaEmpresa[] {
  return produtos.flatMap((p) =>
    p.variantes.map((v) => ({
      id: v.id,
      produtoCode: p.code,
      descricao: p.descricao,
      acabamento: v.acabamento,
      tamanho: v.tamanho,
      precoCents: p.precos[indice] ?? null,
    })),
  )
}

/** A organização já nasce na migração `0003`. Aqui só se descobre qual é. */
async function organizacao(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM organizations ORDER BY created_at LIMIT 1',
  )
  const id = rows[0]?.id
  if (!id) throw new Error('nenhuma organização no banco — rode `pnpm migrate` antes')
  return id
}

async function empresa(
  pool: Pool,
  organizacaoId: string,
  code: string,
  nome: string,
): Promise<Empresa> {
  const achada = await pool.query<{ id: string }>('SELECT id FROM tenants WHERE code = $1', [code])
  const existente = achada.rows[0]?.id
  if (existente) return { id: existente, code, nome }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO tenants (code, name, organization_id, features)
     VALUES ($1, $2, $3, '{suppliers,professionals,employees}') RETURNING id`,
    [code, nome, organizacaoId],
  )
  return { id: obrigatorio(rows[0]?.id, `tenant ${code}`), code, nome }
}

/**
 * O hash argon2 custa ~50ms de propósito. Só se paga quando a pessoa não existe —
 * rodar de novo num banco já semeado não recalcula nada.
 */
async function pessoa(pool: Pool): Promise<{ id: string; email: string }> {
  const achada = await pool.query<{ id: string }>(
    'SELECT id FROM employees WHERE lower(email) = lower($1)',
    [EMAIL],
  )
  const existente = achada.rows[0]?.id
  if (existente) return { id: existente, email: EMAIL }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash, must_change_password)
     VALUES ($1, $2, $3, false) RETURNING id`,
    [EMAIL, 'Demonstração', await protegerSenha(SENHA)],
  )
  return { id: obrigatorio(rows[0]?.id, 'employee'), email: EMAIL }
}

/**
 * A pessoa do FINANCEIRO — papel custom com as três ações do módulo.
 *
 * As três, e não duas: `financeiro:quitacao-a-menor` entra porque a tela de
 * baixa a pede assim que o operador digita um valor menor que o saldo, e um par
 * local que recusasse isso com 403 pareceria defeito. Quem quiser MEDIR a
 * recusa monta outro papel — é um `DELETE` numa linha de
 * `org_role_permissions`.
 */
async function pessoaDoFinanceiro(
  pool: Pool,
  empresas: Empresa[],
): Promise<{ id: string; email: string }> {
  const achada = await pool.query<{ id: string }>(
    'SELECT id FROM employees WHERE lower(email) = lower($1)',
    [EMAIL_FINANCEIRO],
  )
  const existente = achada.rows[0]?.id
  if (existente) return { id: existente, email: EMAIL_FINANCEIRO }

  const papel = await pool.query<{ id: string }>(
    `INSERT INTO org_roles (slug, name, description, kind)
     VALUES ('financeiro-dev', 'Financeiro', 'Lança, quita e concilia. Montado por checkbox.', 'custom')
     ON CONFLICT (slug) DO UPDATE SET active = true
     RETURNING id`,
  )
  const papelId = obrigatorio(papel.rows[0]?.id, 'org_role financeiro')
  for (const permissao of [
    'financeiro:editar',
    'financeiro:quitar',
    'financeiro:quitacao-a-menor',
    // Ler parceiro é o que a tela de lançamento faz no combo de contraparte —
    // e ela também PRECISA cadastrar quando o cliente é novo.
    'parceiros:editar',
  ]) {
    await pool.query(
      `INSERT INTO org_role_permissions (role_id, permission) VALUES ($1, $2)
       ON CONFLICT (role_id, permission) DO NOTHING`,
      [papelId, permissao],
    )
  }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash, must_change_password)
     VALUES ($1, $2, $3, false) RETURNING id`,
    [EMAIL_FINANCEIRO, 'Financeiro', await protegerSenha(SENHA)],
  )
  const id = obrigatorio(rows[0]?.id, 'employee financeiro')

  for (const emp of empresas) {
    await comEmpresa(pool, emp.id, async (cliente) => {
      await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [emp.id, id, papelId],
      )
    })
  }
  return { id, email: EMAIL_FINANCEIRO }
}

async function vincular(pool: Pool, empresaId: string, colaboradorId: string): Promise<void> {
  await comEmpresa(pool, empresaId, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM employee_company WHERE tenant_id = $1 AND employee_id = $2',
      [empresaId, colaboradorId],
    )
    if (rowCount) return
    const vinculo = await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role_id)
       SELECT $1, $2, id FROM org_roles WHERE slug = 'operator-full' AND active`,
      [empresaId, colaboradorId],
    )
    if (vinculo.rowCount !== 1) {
      throw new Error('papel operator-full não encontrado para a semeadura')
    }
  })
}

/**
 * Os apoios que os combos da tela pedem. Da ORGANIZAÇÃO — valem para o grupo.
 *
 * **`Record<Kind, …>`, e é aí que está a guarda.** A semente cobria quatro dos
 * dez kinds; `MARCA`, `FABRICA`, `TIPO_PRODUTO`, `CATEGORIA_CLIENTE`,
 * `ORGAO_REGISTRO` e `CATEGORIA_PROFISSIONAL` abriam VAZIOS no par local. Combo
 * vazio não tem cara de "falta semente", tem cara de tela quebrada — e o único
 * caminho que sobrava era o `+...`, cadastrando à mão o que devia vir pronto.
 *
 * O tipo vem de `KINDS`, no módulo, por `import type` — apagado na execução,
 * então não há aresta de runtime de `core` para `modules`, só a cobrança do
 * compilador. **Kind novo na lista de lá não compila aqui até ganhar semente**,
 * que é o oposto de uma cópia da lista envelhecendo em silêncio.
 *
 * Os nomes são de mentira e do domínio (iluminação): quem abre o par local
 * precisa reconhecer o combo, não decorar um `Item 1`.
 */
const APOIOS: Record<Kind, Array<[code: string, nome: string]>> = {
  SETOR: [
    ['COM', 'Comercial'],
    ['ADM', 'Administrativo'],
  ],
  CARGO: [
    ['CONS', 'Consultor(a) de Vendas'],
    ['GER', 'Gerente'],
  ],
  AMBIENTE: [
    ['SALA', 'Sala de Estar'],
    ['COZ', 'Cozinha'],
  ],
  TIPO_PECA: [
    ['PEND', 'Pendente'],
    ['SPOT', 'Spot'],
  ],
  // Os três do produto. Sem eles, o formulário de produto abre com marca,
  // fábrica e tipo em branco — e desde que a escrita de produto saiu do mock
  // (web#282) isso é a primeira coisa que quem mede o par local encontra.
  MARCA: [
    ['EVOLED', 'EvoLED'],
    ['STELLA', 'Stella Iluminação'],
  ],
  FABRICA: [
    ['EVOLED', 'EvoLED Indústria'],
    ['LUMBR', 'Lumen Brasil'],
  ],
  TIPO_PRODUTO: [
    ['LUM', 'Luminária'],
    ['FITA', 'Fita de LED'],
    ['PERF', 'Perfil de Alumínio'],
    ['DRV', 'Driver / Fonte'],
  ],
  // Os três da fase 1 dos Cadastros (ADR-011).
  CATEGORIA_CLIENTE: [
    ['ARQ', 'Arquiteto(a)'],
    ['CONSTR', 'Construtora'],
    ['FINAL', 'Consumidor Final'],
  ],
  // CREA, CAU e CFT são os órgãos que o legado usa neste campo.
  ORGAO_REGISTRO: [
    ['CREA', 'CREA'],
    ['CAU', 'CAU'],
    ['CFT', 'CFT'],
  ],
  CATEGORIA_PROFISSIONAL: [
    ['ARQ', 'Arquiteto(a)'],
    ['DESIGN', 'Designer de Interiores'],
    ['ENG', 'Engenheiro(a)'],
  ],
  // As três do G11 (`0052`). A guarda descrita acima funcionou como projetada:
  // acrescentar o kind em `KINDS` deixou ESTE arquivo sem compilar até a semente
  // existir — a lista de lá e a de cá não podem divergir em silêncio.
  TIPO_LINHA: [
    ['PREM', 'Premium'],
    ['STD', 'Standard'],
    ['ECO', 'Econômica'],
  ],
  CLASSIFICACAO: [
    ['A', 'Curva A — giro alto'],
    ['B', 'Curva B — giro médio'],
    ['C', 'Curva C — giro baixo'],
  ],
  DESIGNER: [
    ['MILAN', 'Linha Milano'],
    ['NORD', 'Linha Nórdica'],
  ],
  // O motivo do cancelamento (G13). **Os rótulos são PROPOSTA, e é preciso dizer
  // isto:** a tabela `Motivo` do legado não foi capturada, então o que existe é
  // a COLUNA (`Mod_codigo`), não a lista. Semente de DEV é dado de instalação —
  // a operação troca por PR ou pela própria tela. O que não pode é a lista
  // nascer vazia: combo vazio na hora de cancelar faz o operador cancelar sem
  // motivo, e aí a coluna existe e não guarda nada.
  MOTIVO_CANCELAMENTO: [
    ['DESIST', 'Desistência do cliente'],
    ['PRECO', 'Preço'],
    ['PRAZO', 'Prazo de entrega'],
    ['ERRO', 'Erro de digitação'],
    ['SUBST', 'Substituído por outro documento'],
  ],
  // O motivo da devolução (G5). A tabela do legado é `Motivo_devolucao` e tem
  // **16 linhas** (`docs/legado/schema/bdprincipal-linhas.csv` do web) — mas o
  // que foi extraído do legado é CATÁLOGO, não dado: colunas, FKs, gatilhos,
  // índices e CONTAGEM. Sabe-se que são 16 e não quais são, então **estes quatro
  // seguem PLAUSÍVEIS — agora por motivo medido, não por fonte ausente.**
  //
  // Semente de dev é dado de par local e serve para o combo não abrir vazio;
  // quando a lista real chegar, ela substitui esta, e é por isso que o `code`
  // aqui não é chave de negócio de lugar nenhum.
  //
  // **O catálogo é mais largo que o nome:** `Motivo_devolucao` recebe FK de
  // `Nota_entrada` (duas), `NotaFiscal`, `TransferenciaEstoque` e
  // `controle_entrega_data`. Se o Cabinet reusar a lista fora da devolução, o
  // kind fica apertado — decisão na issue #116.
  MOTIVO_DEVOLUCAO: [
    ['AVARIA', 'Avaria no transporte'],
    ['DEFEITO', 'Defeito de fabricação'],
    ['ERRO_PEDIDO', 'Item divergente do pedido'],
    ['DESISTENCIA', 'Desistência do cliente'],
  ],
  // A operação da regra fiscal (`tax_rules`, migração 0073). **Vocabulário
  // PROVISÓRIO, e só de DEV** — a coluna `Operação` da grade do legado é combo e
  // a transcrição não enumera os valores, então estes quatro são os que o
  // sentido do CFOP torna inevitáveis, não uma lista validada. Quem decide a
  // lista de verdade é o contador (pergunta #5 do hub, em aberto), junto com as
  // alíquotas — e é por isso que nenhuma alíquota é semeada em lugar nenhum.
  // Aqui eles existem para o combo da tela não abrir vazio no par local, que é
  // o defeito que esta semente inteira nasceu para evitar.
  OPERACAO_FISCAL: [
    ['VENDA', 'Venda'],
    ['DEV', 'Devolução'],
    ['TRANSF', 'Transferência'],
    ['BONIF', 'Bonificação'],
  ],
  // Tesouraria (`0065`). Quatro contas rasas de propósito: o plano de contas de
  // verdade tem hierarquia e natureza, e ele já existe em `chart_of_accounts` —
  // semear uma árvore aqui daria a impressão de que o kind a suporta.
  PLANO_CONTA: [
    ['1', 'Receita de vendas'],
    ['2', 'Despesa operacional'],
    ['3', 'Despesa com pessoal'],
    ['4', 'Movimentação entre contas'],
  ],
  // O GRUPO DE PRODUTO (api#161). É o kind que mais tem gente pendurada nele —
  // `groupAdjustments` da condição de pagamento, `groupDiscounts` do documento e
  // o mínimo por grupo do fornecedor —, e até agora o par local não tinha um só
  // para oferecer: o kind nem existia no vocabulário.
  //
  // **Quatro nomes de mentira, como os de cima, e NÃO os 12 do legado.** A
  // `bdprincipal` tem 12 linhas em `GrupoProduto`, mas só a CONTAGEM está neste
  // repositório — os nomes não estão em fonte nenhuma daqui. Semear doze rótulos
  // adivinhados daria ao par local a aparência do dado real e a substância de um
  // chute; estes quatro são declaradamente do domínio de iluminação, como
  // `TIPO_PRODUTO` logo acima, e o ETL traz os verdadeiros quando trouxer.
  GRUPO_PRODUTO: [
    ['PEND', 'Pendentes'],
    ['ARAN', 'Arandelas'],
    ['EMB', 'Embutidos'],
    ['TRIL', 'Trilhos e Spots'],
  ],
}

/** Achatado para a inserção — a forma de tabela que o `INSERT` pede. */
export const APOIOS_SEMEADOS: Array<[kind: Kind, code: string, nome: string]> = Object.entries(
  APOIOS,
).flatMap(([kind, itens]) =>
  itens.map(([code, nome]) => [kind as Kind, code, nome] as const),
) as Array<[kind: Kind, code: string, nome: string]>

async function lookups(pool: Pool): Promise<void> {
  for (const [kind, code, nome] of APOIOS_SEMEADOS) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM catalog_lookups WHERE kind = $1 AND code = $2',
      [kind, code],
    )
    if (rowCount) continue
    await pool.query('INSERT INTO catalog_lookups (kind, code, name) VALUES ($1, $2, $3)', [
      kind,
      code,
      nome,
    ])
  }
}

/**
 * Os quatro cadastros de parceiro que o grupo inteiro enxerga — o mestre é da
 * ORGANIZAÇÃO, e quem recorta por empresa é `partner_tenant`.
 *
 * A VIAHF recebe só dois deles de propósito: o mesmo CNPJ existir no grupo e
 * NÃO aparecer numa das empresas é exatamente a diferença que a tela precisa
 * mostrar, e que um cadastro replicado nas duas esconderia.
 */
async function parceirosDoGrupo(pool: Pool, empresas: Empresa[]): Promise<ParceirosDoGrupo> {
  const cliente = await parceiro(
    pool,
    '12345678000199',
    'Construtora Horizonte Ltda',
    { is_customer: true },
    { person_type: 'company' },
  )
  const clienteSecundario = await parceiro(
    pool,
    '52998224725',
    'Marina Aguiar',
    { is_customer: true },
    { person_type: 'individual', birth_date: '1988-08-14' },
  )
  const fornecedor = await parceiro(
    pool,
    '11222333000181',
    'Iluminatti Distribuidora',
    { is_supplier: true },
    { person_type: 'company' },
  )
  const profissional = await parceiro(
    pool,
    '98765432000155',
    'Studio Vetor Arquitetura',
    { is_professional: true },
    { person_type: 'company' },
  )

  const porEmpresa: Record<string, Array<[string, string]>> = {
    VERTZ: [
      [cliente, 'CLI-001'],
      [clienteSecundario, 'CLI-002'],
      [fornecedor, 'FOR-001'],
      [profissional, 'PRO-001'],
    ],
    VIAHF: [
      [cliente, 'CLI-100'],
      [fornecedor, 'FOR-100'],
    ],
  }
  for (const emp of empresas) {
    for (const [parceiroId, codigo] of porEmpresa[emp.code] ?? []) {
      await comEmpresa(pool, emp.id, async (conexao) => {
        const { rowCount } = await conexao.query(
          'SELECT 1 FROM partner_tenant WHERE partner_id = $1',
          [parceiroId],
        )
        if (rowCount) return
        await conexao.query(
          `INSERT INTO partner_tenant (tenant_id, partner_id, code, payment_terms)
           VALUES ($1, $2, $3, '30 dias')`,
          [emp.id, parceiroId, codigo],
        )
      })
    }
  }

  return { cliente, clienteSecundario, fornecedor, profissional }
}

/**
 * `pessoa` vem DECLARADO na chamada e não é derivado do documento, pela mesma
 * razão que o contrato dá em `PartnerDto.personType`: desde 31/07/2026 o CNPJ é
 * alfanumérico, e adivinhar o tipo pelo tamanho da string envelhece junto com a
 * Receita. Aqui isso não é preciosismo — sem `person_type`/`birth_date` no
 * cadastro, `GET /api/reports/birthdays` responde 200 com zero linhas e parece
 * defeito de handler, quando o que falta é a coluna nunca ter sido semeada.
 *
 * Marina Aguiar é a ÚNICA pessoa física do cadastro de dev, então a lista de
 * aniversariantes só tem dado em AGOSTO. A data é fixa de propósito: derivá-la
 * de `CURRENT_DATE` deixaria a tela sempre cheia, mas a idade e o dia mudariam
 * conforme o dia em que a semeadura rodou, e conferência que muda sozinha não
 * confere nada.
 */
async function parceiro(
  pool: Pool,
  documento: string,
  razao: string,
  papeis: { is_customer?: boolean; is_supplier?: boolean; is_professional?: boolean },
  pessoa: { person_type: 'individual' | 'company'; birth_date?: string } = {
    person_type: 'company',
  },
): Promise<string> {
  const achado = await pool.query<{ id: string }>('SELECT id FROM partners WHERE document = $1', [
    documento,
  ])
  const existente = achado.rows[0]?.id
  if (existente) {
    // A semeadura é reexecutável, e um cadastro criado por uma versão ANTERIOR
    // deste arquivo já está no banco sem os dois campos. Sem este `UPDATE`, quem
    // roda `pnpm seed:dev` sobre um banco antigo continua sem aniversariante e o
    // conserto só aparece em banco novo — o modo mais caro de não corrigir nada.
    await pool.query('UPDATE partners SET person_type = $2, birth_date = $3 WHERE id = $1', [
      existente,
      pessoa.person_type,
      pessoa.birth_date ?? null,
    ])
    return existente
  }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO partners (document, legal_name, trade_name, email,
                           is_customer, is_supplier, is_professional,
                           person_type, birth_date)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      documento,
      razao,
      `${razao.split(' ')[0]?.toLowerCase()}@exemplo.dev`,
      papeis.is_customer === true,
      papeis.is_supplier === true,
      papeis.is_professional === true,
      pessoa.person_type,
      pessoa.birth_date ?? null,
    ],
  )
  return obrigatorio(rows[0]?.id, `partner ${documento}`)
}

async function produto(
  pool: Pool,
  code: string,
  descricao: string,
  empresas: Empresa[],
  precos: Array<number | null>,
  estoque: { estoque: number; minimo: number } = { estoque: 12, minimo: 3 },
  tipoDeProduto?: string,
): Promise<ProdutoSemeado> {
  // O TIPO liga o produto ao `catalog_lookups` de kind `TIPO_PRODUTO`, e é ele
  // que os relatórios de ESTOQUE devolvem como `productGroup`. Sem ele, o campo
  // sai `null` nos dois relatórios de estoque enquanto os de VENDA mostram o
  // grupo congelado na linha do documento — a mesma coluna respondendo coisas
  // diferentes nas duas telas, que é o sintoma de defeito mais caro de perseguir
  // justamente por não ser um.
  const tipoId =
    tipoDeProduto === undefined
      ? null
      : ((
          await pool.query<{ id: string }>(
            "SELECT id FROM catalog_lookups WHERE kind = 'TIPO_PRODUTO' AND code = $1",
            [tipoDeProduto],
          )
        ).rows[0]?.id ?? null)

  const achado = await pool.query<{ id: string }>('SELECT id FROM products WHERE code = $1', [code])
  let produtoId = achado.rows[0]?.id
  if (produtoId) {
    // Reexecução sobre banco antigo: o cadastro já existe sem tipo. Ver o mesmo
    // argumento em `parceiro()`.
    await pool.query('UPDATE products SET product_type_id = $2 WHERE id = $1', [produtoId, tipoId])
  } else {
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO products (code, description, product_type_id) VALUES ($1, $2, $3) RETURNING id',
      [code, descricao, tipoId],
    )
    produtoId = obrigatorio(rows[0]?.id, `product ${code}`)
  }

  const variantes: ProdutoSemeado['variantes'] = []
  for (const [acabamento, tamanho] of [
    ['Preto Fosco', 'M'],
    ['Dourado Escovado', 'G'],
  ] as const) {
    const varianteId = await variante(pool, produtoId, acabamento, tamanho)
    variantes.push({ id: varianteId, acabamento, tamanho })
    for (const [i, emp] of empresas.entries()) {
      // Preço `null` NÃO vira linha em `product_tenant`: a variante fica
      // invisível para a empresa até alguém precificar ou movimentar.
      const preco = precos[i]
      if (preco === null || preco === undefined) continue
      await precificar(pool, emp.id, varianteId, preco, estoque)
    }
  }
  return { code, descricao, variantes, precos }
}

async function variante(
  pool: Pool,
  produtoId: string,
  acabamento: string,
  tamanho: string,
): Promise<string> {
  const achada = await pool.query<{ id: string }>(
    'SELECT id FROM product_variants WHERE product_id = $1 AND finish = $2 AND size = $3',
    [produtoId, acabamento, tamanho],
  )
  const existente = achada.rows[0]?.id
  if (existente) return existente

  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO product_variants (product_id, finish, size) VALUES ($1, $2, $3) RETURNING id',
    [produtoId, acabamento, tamanho],
  )
  return obrigatorio(rows[0]?.id, 'product_variant')
}

/**
 * `product_tenant` é a linha POR EMPRESA — preço, estoque e mínimo. Append-only por
 * `GRANT` para o runtime; o dono pode reescrever, e é por isso que a semeadura
 * confere a existência antes, em vez de um `UPDATE` que a aplicação nunca poderia
 * fazer.
 */
async function precificar(
  pool: Pool,
  empresaId: string,
  varianteId: string,
  precoCents: number,
  estoque: { estoque: number; minimo: number },
): Promise<void> {
  await comEmpresa(pool, empresaId, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM product_tenant WHERE tenant_id = $1 AND variant_id = $2',
      [empresaId, varianteId],
    )
    if (rowCount) return
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, $3, $4, $5)`,
      [empresaId, varianteId, precoCents, estoque.estoque, estoque.minimo],
    )
  })
}

function obrigatorio<T>(valor: T | undefined, nome: string): T {
  if (valor === undefined) throw new Error(`semeadura não devolveu ${nome}`)
  return valor
}

// CLI: `pnpm seed:dev` — o passo que faltava no `pnpm setup:dev`.
if (process.argv[1] === import.meta.filename) {
  if (process.env.NODE_ENV === 'production') {
    console.error('semeadura de desenvolvimento não roda com NODE_ENV=production')
    process.exit(2)
  }
  const pool = new Pool({ connectionString: urlDoBanco('migracao') })
  try {
    const s = await semearDesenvolvimento(pool)
    console.log(
      [
        '✓ banco de desenvolvimento semeado',
        `  empresas:    ${s.empresas.map((e) => `${e.code} (${e.nome})`).join(' · ')}`,
        `  colaborador: ${s.colaborador.email} / ${s.colaborador.senha}`,
        `  financeiro:  ${s.financeiro.email} / ${s.financeiro.senha} (papel Financeiro)`,
        `  produtos:    ${s.produtos} × 2 variantes · parceiros: ${s.parceiros}`,
        // Impresso porque combo vazio no par local parece defeito de tela, e a
        // primeira pergunta de quem o vê tem de ter resposta AQUI.
        `  apoios:      ${s.apoios.itens} item(ns) em ${s.apoios.kinds} kind(s)`,
        ...s.grafo.map(
          ({ empresa, resumo }) =>
            `  ${empresa.padEnd(11)}${resumo.orcamentos} orçamento(s) · ${resumo.pedidos} pedido(s) · ` +
            `${resumo.oportunidades} oportunidade(s) · ${resumo.tarefas} tarefa(s) · ` +
            `${resumo.aFazer} a fazer · ${resumo.itensDePlano} barra(s) · ` +
            `${resumo.atividades} atividade(s) · ${resumo.movimentos} movimento(s)`,
        ),
        '',
        '  pnpm dev  →  login real em http://localhost:3000/auth/login',
      ].join('\n'),
    )
  } finally {
    await pool.end()
  }
}
