/**
 * SEMEADURA DE PRODUÇÃO — o banco da VPS nasce virgem, e não pode nascer com dado
 * de mentira dentro do cadastro real.
 *
 * `pnpm migrate` cria as tabelas, a organização genérica da `0003` e mais nada.
 * Falta o começo do mundo: a empresa REAL (1 CNPJ = 1 empresa), a pessoa que
 * consegue entrar, e o vínculo entre as duas. Sem esses três, a instalação sobe,
 * responde `/health/db` e não deixa ninguém logar — que é onde a `#91` parou.
 *
 * **Nada real mora aqui.** Nome, CNPJ, e-mail e senha entram por variável de
 * ambiente, sem padrão. Um padrão no código seria a linha que, no dia em que a
 * segunda instalação subir, semeia o cliente errado em silêncio — e a senha seria
 * segredo versionado, que é o pior tipo.
 *
 * **Idempotente por procura, como o `semear-dev.ts`:** cada passo confere antes de
 * inserir. Rodar duas vezes não duplica e não reescreve o que a operação já mudou
 * pela tela. Em particular, ele **não troca senha de quem já existe** — se
 * trocasse, a variável de ambiente viraria caminho silencioso de troca de
 * credencial, que é backdoor com outro nome. Reset de senha é rota do produto, não
 * script de deploy.
 *
 * **A amostra fake é OPCIONAL e mora numa empresa PRÓPRIA** (`CABINET_AMOSTRA_FAKE=1`).
 * A demarcação é o container, não um campo: tudo o que é por empresa cai junto com
 * o `tenant_id` dela, e os poucos mestres do grupo que a amostra precisa nascem com
 * marca no próprio dado (ver `MARCA_FAKE`). Demarcar linha a linha DENTRO da
 * empresa real exigiria um campo "isto é de mentira" em toda tabela — e, no dia da
 * limpeza, confiar nesse campo para apagar dentro do cadastro que está em uso.
 *
 * Conecta como DONO do schema (`DATABASE_URL_MIGRACAO`): as tabelas por empresa têm
 * `FORCE ROW LEVEL SECURITY`, então nem o dono escapa da política — daí `comEmpresa`
 * também aqui.
 */

import { Pool } from 'pg'
import { criarCredencial } from '../auth/credencial.ts'
import { protegerSenha } from '../auth/senha.ts'
import { comEmpresa } from '../tenancy/contexto.ts'
import { urlDoBanco } from './ambiente.ts'
import {
  type ParceirosDoGrupo,
  type ResumoDaEmpresa,
  semearGrafoDaEmpresa,
  type VarianteDaEmpresa,
} from './semear-dev-empresa.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Configuração — TUDO o que é real entra por aqui
// ─────────────────────────────────────────────────────────────────────────────

/** Os recursos que o `ck_tenants_features` aceita. Conjunto fechado, como lá. */
const FEATURES = ['suppliers', 'professionals', 'employees'] as const

/** Senha curta é senha que não sobreviveu ao primeiro dicionário. */
const MINIMO_DA_SENHA = 12

export type ConfiguracaoDeProducao = {
  organizacao: { code: string; name: string }
  empresa: { code: string; name: string; cnpj: string; features: string[] }
  admin: { email: string; nome: string; senha: string; papel: string; trocarSenha: boolean }
  amostraFake: boolean
}

/**
 * Lê e CONFERE o ambiente antes de abrir conexão.
 *
 * Conferir antes é a diferença entre "recusou sem tocar no banco" e "criou a
 * organização, criou a empresa e estourou no e-mail" — o segundo deixa o banco de
 * produção num estado que ninguém pediu e que a próxima rodada tem de destrinchar.
 */
export function lerConfiguracao(env: NodeJS.ProcessEnv = process.env): ConfiguracaoDeProducao {
  const senha = obrigatoria(env, 'CABINET_ADMIN_SENHA')
  if (senha.length < MINIMO_DA_SENHA) {
    throw new Error(
      `CABINET_ADMIN_SENHA tem ${senha.length} caractere(s); o mínimo é ${MINIMO_DA_SENHA}. ` +
        'Gere na VM: `openssl rand -base64 24`.',
    )
  }

  // A empresa real não pode ocupar o code da amostra: as duas viveriam na MESMA
  // linha de `tenants`, e o passo seguinte despejaria o grafo de mentira dentro do
  // cadastro real — o único jeito de a demarcação por container falhar.
  const codeDaEmpresa = obrigatoria(env, 'CABINET_EMPRESA_CODE').toUpperCase()
  if (codeDaEmpresa === EMPRESA_FAKE.code) {
    throw new Error(
      `CABINET_EMPRESA_CODE não pode ser "${EMPRESA_FAKE.code}" — esse code é da empresa de amostra.`,
    )
  }

  return {
    organizacao: {
      code: obrigatoria(env, 'CABINET_ORG_CODE').toUpperCase(),
      name: obrigatoria(env, 'CABINET_ORG_NOME'),
    },
    empresa: {
      code: codeDaEmpresa,
      name: obrigatoria(env, 'CABINET_EMPRESA_NOME'),
      cnpj: cnpjLimpo(obrigatoria(env, 'CABINET_EMPRESA_CNPJ')),
      features: features(env.CABINET_EMPRESA_FEATURES),
    },
    admin: {
      email: obrigatoria(env, 'CABINET_ADMIN_EMAIL'),
      nome: obrigatoria(env, 'CABINET_ADMIN_NOME'),
      senha,
      papel: env.CABINET_ADMIN_PAPEL?.trim() || 'admin',
      // Padrão `false` de propósito: esta senha é gerada na VM por quem vai usá-la,
      // não é senha temporária distribuída por terceiro. E `mustChangePassword`
      // responde **403 em toda rota de domínio** — ligado por padrão, a primeira
      // coisa que o dono veria depois de entrar seria a aplicação inteira fechada.
      trocarSenha: ligado(env.CABINET_ADMIN_TROCAR_SENHA),
    },
    amostraFake: ligado(env.CABINET_AMOSTRA_FAKE),
  }
}

function obrigatoria(env: NodeJS.ProcessEnv, nome: string): string {
  const valor = env[nome]
  if (valor === undefined || valor.trim() === '') {
    throw new Error(`${nome} não está definida — a semeadura de produção não tem padrão para ela.`)
  }
  return valor.trim()
}

function ligado(valor: string | undefined): boolean {
  return valor === '1' || valor?.toLowerCase() === 'true'
}

/**
 * Sem máscara, 14 posições ALFANUMÉRICAS — a regra da Receita desde 31/07/2026, a
 * mesma que `src/modules/parceiros/rotas.ts` cobra do operador. O dígito
 * verificador não é conferido aqui de propósito: o produto não o confere em lugar
 * nenhum, e uma segunda regra que só existisse no deploy recusaria em produção um
 * documento que a tela aceita.
 */
function cnpjLimpo(bruto: string): string {
  const limpo = bruto.replace(/[^0-9A-Za-z]/g, '').toUpperCase()
  if (!/^[0-9A-Z]{14}$/.test(limpo)) {
    throw new Error(
      `CABINET_EMPRESA_CNPJ inválido: "${bruto}" tem ${limpo.length} posição(ões) úteis; ` +
        'o CNPJ tem 14, sem máscara, alfanumérico.',
    )
  }
  return limpo
}

function features(bruto: string | undefined): string[] {
  if (bruto === undefined || bruto.trim() === '') return [...FEATURES]
  const pedidas = bruto
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
  const fora = pedidas.filter((f) => !FEATURES.includes(f as (typeof FEATURES)[number]))
  if (fora.length > 0) {
    throw new Error(
      `CABINET_EMPRESA_FEATURES tem valor fora do conjunto fechado: ${fora.join(', ')}. ` +
        `Aceitos: ${FEATURES.join(', ')}.`,
    )
  }
  return pedidas
}

// ─────────────────────────────────────────────────────────────────────────────
// Semeadura
// ─────────────────────────────────────────────────────────────────────────────

export type ResumoDeProducao = {
  organizacao: { id: string; code: string; criada: boolean; renomeada: boolean }
  empresa: { id: string; code: string; criada: boolean }
  admin: { id: string; email: string; criado: boolean; papel: string; vinculoCriado: boolean }
  amostra: { empresa: string; grafo: ResumoDaEmpresa } | null
}

export async function semearProducao(
  pool: Pool,
  controle: Pool,
  config: ConfiguracaoDeProducao,
): Promise<ResumoDeProducao> {
  const organizacao = await organizacaoUnica(pool, config.organizacao)
  const empresa = await empresaReal(pool, organizacao.id, config.empresa)
  const admin = await colaboradorAdmin(pool, controle, organizacao.id, config.admin)
  const vinculoCriado = await vincular(pool, empresa.id, admin.id, config.admin.papel)

  const amostra = config.amostraFake
    ? await amostraDemarcada(pool, organizacao.id, admin.id, config.admin.papel)
    : null

  return {
    organizacao,
    empresa,
    admin: { ...admin, papel: config.admin.papel, vinculoCriado },
    amostra,
  }
}

/**
 * A organização é UMA, e é a que a migração `0003` já inseriu com id fixo.
 *
 * Por isso aqui é `UPDATE`, não `INSERT`: `resolverOrganizacao` recusa o banco com
 * duas linhas (nível 1 — schema por organização — está adiado, e duas organizações
 * no mesmo schema é dado de clientes diferentes lado a lado). Inserir a organização
 * real ao lado da "Organização padrão" deixaria a instalação de pé e TODA rota
 * quebrada na primeira sessão. O `code` genérico da migração é placeholder, e este
 * passo é o que o troca pelo nome de quem contratou.
 */
async function organizacaoUnica(
  pool: Pool,
  pedida: { code: string; name: string },
): Promise<ResumoDeProducao['organizacao']> {
  const { rows } = await pool.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM organizations ORDER BY created_at',
  )
  if (rows.length > 1) {
    throw new Error(
      `Este schema tem ${rows.length} organizações e o nível 1 está adiado — ` +
        'a borda recusa o banco assim. Nada foi semeado.',
    )
  }

  const atual = rows[0]
  if (atual === undefined) {
    const inserida = await pool.query<{ id: string }>(
      'INSERT INTO organizations (code, name) VALUES ($1, $2) RETURNING id',
      [pedida.code, pedida.name],
    )
    return {
      id: obrigatorio(inserida.rows[0]?.id, 'organization'),
      code: pedida.code,
      criada: true,
      renomeada: false,
    }
  }

  if (atual.code === pedida.code && atual.name === pedida.name) {
    return { id: atual.id, code: atual.code, criada: false, renomeada: false }
  }
  await pool.query('UPDATE organizations SET code = $2, name = $3 WHERE id = $1', [
    atual.id,
    pedida.code,
    pedida.name,
  ])
  return { id: atual.id, code: pedida.code, criada: false, renomeada: true }
}

/**
 * **1 CNPJ = 1 empresa**, e a regra vive aqui porque o schema não a tem: `cnpj` é
 * coluna comum, sem `UNIQUE` — pôr índice único agora é migração, e migração não
 * entra nesta zona. O que dá para garantir sem tocar no schema é que ESTE script
 * nunca crie a segunda empresa com o mesmo documento.
 *
 * O CNPJ de uma empresa já cadastrada também não é reescrito: identidade fiscal
 * trocada por variável de ambiente é o tipo de mudança que precisa de gente
 * decidindo, não de um `up -d` que rodou de novo com o `.env` de outra instalação.
 */
async function empresaReal(
  pool: Pool,
  organizacaoId: string,
  pedida: ConfiguracaoDeProducao['empresa'],
): Promise<ResumoDeProducao['empresa']> {
  const homonima = await pool.query<{ code: string }>(
    'SELECT code FROM tenants WHERE cnpj = $1 AND code <> $2',
    [pedida.cnpj, pedida.code],
  )
  const conflito = homonima.rows[0]?.code
  if (conflito !== undefined) {
    throw new Error(
      `O CNPJ ${pedida.cnpj} já é da empresa "${conflito}" — 1 CNPJ = 1 empresa. ` +
        `Para semear "${pedida.code}", use outro documento.`,
    )
  }

  const achada = await pool.query<{ id: string; cnpj: string | null }>(
    'SELECT id, cnpj FROM tenants WHERE code = $1',
    [pedida.code],
  )
  const existente = achada.rows[0]
  if (existente !== undefined) {
    if (existente.cnpj === null) {
      // Empresa criada antes desta issue (ou à mão) ganha o documento que faltava.
      await pool.query('UPDATE tenants SET cnpj = $2 WHERE id = $1', [existente.id, pedida.cnpj])
    } else if (existente.cnpj !== pedida.cnpj) {
      throw new Error(
        `A empresa "${pedida.code}" já existe com o CNPJ ${existente.cnpj}, e o ambiente ` +
          `pede ${pedida.cnpj}. Troca de identidade fiscal não passa por semeadura.`,
      )
    }
    return { id: existente.id, code: pedida.code, criada: false }
  }

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO tenants (code, name, cnpj, organization_id, features)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [pedida.code, pedida.name, pedida.cnpj, organizacaoId, pedida.features],
  )
  return { id: obrigatorio(rows[0]?.id, `tenant ${pedida.code}`), code: pedida.code, criada: true }
}

/**
 * A pessoa que consegue entrar. O hash argon2 custa ~50ms e só se paga na criação.
 *
 * Quem já existe sai daqui intocado — nem senha, nem nome, nem
 * `must_change_password`. Ver o cabeçalho do arquivo: o script não é ferramenta de
 * reset.
 */
async function colaboradorAdmin(
  pool: Pool,
  controle: Pool,
  organizacaoId: string,
  pedido: ConfiguracaoDeProducao['admin'],
): Promise<{ id: string; email: string; criado: boolean }> {
  const achado = await pool.query<{ id: string }>(
    'SELECT id FROM employees WHERE lower(email) = lower($1)',
    [pedido.email],
  )
  const existente = achado.rows[0]?.id
  if (existente !== undefined) return { id: existente, email: pedido.email, criado: false }

  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO employees (email, name) VALUES ($1, $2) RETURNING id',
    [pedido.email, pedido.nome],
  )
  const id = obrigatorio(rows[0]?.id, 'employee')

  // A credencial, no CONTROLE. Sem ela a instalação sobe, responde `/health/db`
  // e não deixa ninguém entrar — que é onde a `#91` parou, agora com um banco a
  // mais para esquecer.
  const { criada } = await criarCredencial(controle, {
    employeeId: id,
    organizationId: organizacaoId,
    email: pedido.email,
    passwordHash: await protegerSenha(pedido.senha),
    mustChangePassword: pedido.trocarSenha,
    active: true,
  })
  if (!criada) {
    throw new Error(
      `O e-mail ${pedido.email} já tem credencial no banco de controle. O e-mail é ` +
        'único na instalação inteira: ou a pessoa já foi semeada por outra ' +
        'organização, ou este controle não é o desta instalação.',
    )
  }
  return { id, email: pedido.email, criado: true }
}

/**
 * O vínculo — e é ele que carrega o PAPEL, por empresa.
 *
 * O papel ativo é resolvido em `org_roles` no próprio INSERT: a FK recusaria de
 * qualquer jeito, mas com uma mensagem do Postgres sobre `role_id`, no meio de um
 * deploy, sem dizer quais são os papéis válidos.
 */
async function vincular(
  pool: Pool,
  empresaId: string,
  colaboradorId: string,
  papel: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ slug: string }>(
    'SELECT slug FROM org_roles WHERE active ORDER BY slug',
  )
  if (!rows.some((r) => r.slug === papel)) {
    throw new Error(
      `Papel "${papel}" não existe ou está inativo. Papéis ativos do banco: ` +
        `${rows.map((r) => r.slug).join(', ')}.`,
    )
  }

  return await comEmpresa(pool, empresaId, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM employee_company WHERE tenant_id = $1 AND employee_id = $2',
      [empresaId, colaboradorId],
    )
    if (rowCount) return false
    const vinculo = await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role_id)
       SELECT $1, $2, id FROM org_roles WHERE slug = $3 AND active`,
      [empresaId, colaboradorId, papel],
    )
    if (vinculo.rowCount !== 1) {
      throw new Error(`papel ${papel} não encontrado para a semeadura de produção`)
    }
    return true
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Amostra fake — demarcada, e removível sem tocar no dado real
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A MARCA. Um lugar só, porque o futuro `limpar-fake` vai procurar por ela.
 *
 * O que ela demarca, e onde:
 *
 *   `tenants.code`             — é exatamente `ZZ-DEMO`
 *   tudo o que tem `tenant_id` — pertence a essa empresa, e cai junto com ela
 *   `products.code`            — prefixo `DEMO-`
 *   `partners.document`        — prefixo `DEMO` (as 14 posições seguem válidas)
 *   `partners.legal_name`      — prefixo `[DEMO] `
 *
 * `product_variants` não leva marca própria: elas só existem penduradas num
 * `products` marcado, e apagar o pai leva as filhas.
 *
 * **`catalog_lookups` fica de fora de propósito.** Marca, fábrica, setor e cargo
 * são cadastro-mestre REAL da organização; semear "EvoLED" de mentira ali é sujar a
 * tabela que o cliente vai usar de verdade, e a limpeza depois teria de escolher
 * linha a linha dentro dela. O preço está pago em outro lugar: os combos do
 * formulário de produto abrem vazios até o cliente cadastrar os dele, e isso está
 * dito no `deploy/README.md`.
 */
export const MARCA_FAKE = 'DEMO'

/**
 * A empresa que carrega a amostra. O `code` É a demarcação — e o `ZZ-` na frente
 * dele não é enfeite.
 *
 * A empresa ATIVA do primeiro login é `vinculos[0]`, e `vinculosDe` ordena por
 * `code` (`src/core/auth/repositorio.ts`). Com o code `DEMO`, a amostra ganharia de
 * qualquer empresa real cujo nome venha depois no alfabeto — medido: entrando com o
 * admin, a empresa ativa era a de demonstração, e a primeira tela que o dono veria
 * na instalação nova seria dado de mentira. `ZZ-` a manda para o fim da fila sem
 * tirar a marca do code.
 *
 * Exportada porque `limpar-fake.ts` procura o alvo por este `code` e por mais nada.
 * Repetir o literal lá seria duas verdades sobre qual empresa é a de mentira — e a
 * segunda delas só apareceria errada na hora de apagar o banco do cliente.
 */
export const EMPRESA_FAKE = {
  code: `ZZ-${MARCA_FAKE}`,
  name: `[${MARCA_FAKE}] Empresa de demonstração`,
} as const

async function amostraDemarcada(
  pool: Pool,
  organizacaoId: string,
  colaboradorId: string,
  papel: string,
): Promise<{ empresa: string; grafo: ResumoDaEmpresa }> {
  const empresa = await empresaDeAmostra(pool, organizacaoId)
  await vincular(pool, empresa, colaboradorId, papel)

  const parceiros = await parceirosDeAmostra(pool, empresa)
  const variantes = await catalogoDeAmostra(pool, empresa)

  // O grafo do `seed:dev` inteiro, dentro da empresa marcada: orçamento, pedido,
  // CRM, planner, tarefas, atividades e kardex. Os textos dele não são
  // parametrizáveis — e não precisam ser, porque a empresa É a demarcação.
  const grafo = await comEmpresa(pool, empresa, (cliente) =>
    semearGrafoDaEmpresa(cliente, {
      empresaId: empresa,
      code: EMPRESA_FAKE.code,
      colaboradorId,
      parceiros,
      variantes,
      perfil: 'completo',
    }),
  )
  return { empresa: EMPRESA_FAKE.code, grafo }
}

async function empresaDeAmostra(pool: Pool, organizacaoId: string): Promise<string> {
  const achada = await pool.query<{ id: string }>('SELECT id FROM tenants WHERE code = $1', [
    EMPRESA_FAKE.code,
  ])
  const existente = achada.rows[0]?.id
  if (existente !== undefined) return existente

  // `cnpj` NULL de propósito: documento de mentira numa coluna de identidade fiscal
  // é o que faria a regra "1 CNPJ = 1 empresa" tropeçar no dado fake.
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO tenants (code, name, organization_id, features)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [EMPRESA_FAKE.code, EMPRESA_FAKE.name, organizacaoId, [...FEATURES]],
  )
  return obrigatorio(rows[0]?.id, `tenant ${EMPRESA_FAKE.code}`)
}

/**
 * Os quatro cadastros que o grafo pede. Mestres do GRUPO — por isso a marca vai no
 * próprio dado, e não só na empresa: `partners` não tem `tenant_id`.
 *
 * O documento fica com 14 posições alfanuméricas (`DEMO` + 10 dígitos): CNPJ válido
 * de forma para o produto, e impossível de confundir com um real.
 */
async function parceirosDeAmostra(pool: Pool, empresa: string): Promise<ParceirosDoGrupo> {
  const cliente = await parceiroFake(
    pool,
    empresa,
    '0000000001',
    'Construtora Horizonte',
    'CLI-001',
    {
      is_customer: true,
    },
  )
  const clienteSecundario = await parceiroFake(
    pool,
    empresa,
    '0000000002',
    'Marina Aguiar',
    'CLI-002',
    { is_customer: true },
  )
  const fornecedor = await parceiroFake(
    pool,
    empresa,
    '0000000003',
    'Iluminatti Distribuidora',
    'FOR-001',
    { is_supplier: true },
  )
  const profissional = await parceiroFake(
    pool,
    empresa,
    '0000000004',
    'Studio Vetor Arquitetura',
    'PRO-001',
    { is_professional: true },
  )
  return { cliente, clienteSecundario, fornecedor, profissional }
}

async function parceiroFake(
  pool: Pool,
  empresa: string,
  sufixo: string,
  razao: string,
  codigo: string,
  papeis: { is_customer?: boolean; is_supplier?: boolean; is_professional?: boolean },
): Promise<string> {
  const documento = `${MARCA_FAKE}${sufixo}`
  const nome = `[${MARCA_FAKE}] ${razao}`

  const achado = await pool.query<{ id: string }>('SELECT id FROM partners WHERE document = $1', [
    documento,
  ])
  let id = achado.rows[0]?.id
  if (id === undefined) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO partners (document, legal_name, trade_name, email,
                             is_customer, is_supplier, is_professional)
       VALUES ($1, $2, $2, $3, $4, $5, $6) RETURNING id`,
      [
        documento,
        nome,
        // `.invalid` é o TLD que a RFC 2606 reserva para "este endereço não existe":
        // e-mail de amostra para o qual ninguém manda mensagem por acidente.
        `${documento.toLowerCase()}@demo.invalid`,
        papeis.is_customer === true,
        papeis.is_supplier === true,
        papeis.is_professional === true,
      ],
    )
    id = obrigatorio(rows[0]?.id, `partner ${documento}`)
  }

  const parceiroId = id
  await comEmpresa(pool, empresa, async (conexao) => {
    const { rowCount } = await conexao.query('SELECT 1 FROM partner_tenant WHERE partner_id = $1', [
      parceiroId,
    ])
    if (rowCount) return
    await conexao.query(
      `INSERT INTO partner_tenant (tenant_id, partner_id, code, payment_terms)
       VALUES ($1, $2, $3, '30 dias')`,
      [empresa, parceiroId, codigo],
    )
  })
  return parceiroId
}

/**
 * O catálogo da amostra: quatro produtos marcados, duas variantes cada.
 *
 * **A chave do cenário não é o `code` do banco.** O grafo procura as variantes por
 * `produtoCode` com os literais que ele mesmo escreve (`LUM-001`…`LUM-004`), então
 * é isso que vai no contexto — enquanto a linha gravada em `products.code` leva a
 * marca (`DEMO-LUM-001`). Prefixar também a chave faria o grafo estourar com
 * "variante não existe no catálogo", que foi exatamente o primeiro sintoma medido.
 *
 * `LUM-004` sai daqui SEM preço, como na `VERTZ` do `seed:dev`: é a variante que
 * nunca foi precificada e que só o kardex materializa. Dar preço a ela apagaria da
 * amostra o único caminho em que a empresa movimenta o que não vende.
 */
async function catalogoDeAmostra(pool: Pool, empresa: string): Promise<VarianteDaEmpresa[]> {
  const catalogo: VarianteDaEmpresa[] = []
  for (const [chave, descricao, precoCents] of [
    ['LUM-001', 'Pendente Órbita', 18990],
    ['LUM-002', 'Spot Embutido Cardan', 8990],
    ['LUM-003', 'Arandela Linear 60cm', 34900],
    ['LUM-004', 'Trilho Eletrificado 2m', null],
  ] as const) {
    const code = `${MARCA_FAKE}-${chave}`
    const produtoId = await produtoFake(pool, code, `[${MARCA_FAKE}] ${descricao}`)
    for (const [acabamento, tamanho] of [
      ['Preto Fosco', 'M'],
      ['Dourado Escovado', 'G'],
    ] as const) {
      const varianteId = await varianteFake(pool, produtoId, acabamento, tamanho)
      // Preço `null` NÃO vira linha em `product_tenant`: a variante fica invisível
      // para a empresa até alguém precificar ou movimentar.
      if (precoCents !== null) await precificar(pool, empresa, varianteId, precoCents)
      catalogo.push({
        id: varianteId,
        produtoCode: chave,
        descricao,
        acabamento,
        tamanho,
        precoCents,
      })
    }
  }
  return catalogo
}

async function produtoFake(pool: Pool, code: string, descricao: string): Promise<string> {
  const achado = await pool.query<{ id: string }>('SELECT id FROM products WHERE code = $1', [code])
  const existente = achado.rows[0]?.id
  if (existente !== undefined) return existente
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id',
    [code, descricao],
  )
  return obrigatorio(rows[0]?.id, `product ${code}`)
}

async function varianteFake(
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
  if (existente !== undefined) return existente
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO product_variants (product_id, finish, size) VALUES ($1, $2, $3) RETURNING id',
    [produtoId, acabamento, tamanho],
  )
  return obrigatorio(rows[0]?.id, 'product_variant')
}

/** `product_tenant` é a linha POR EMPRESA — preço, estoque e mínimo da amostra. */
async function precificar(
  pool: Pool,
  empresa: string,
  varianteId: string,
  precoCents: number,
): Promise<void> {
  await comEmpresa(pool, empresa, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM product_tenant WHERE tenant_id = $1 AND variant_id = $2',
      [empresa, varianteId],
    )
    if (rowCount) return
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, $3, 12, 3)`,
      [empresa, varianteId, precoCents],
    )
  })
}

function obrigatorio<T>(valor: T | undefined, nome: string): T {
  if (valor === undefined) throw new Error(`semeadura não devolveu ${nome}`)
  return valor
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI: `pnpm seed:prod`
// ─────────────────────────────────────────────────────────────────────────────

function rotulo(criada: boolean, renomeada: boolean): string {
  if (criada) return '(criada)'
  return renomeada ? '(renomeada — era o placeholder da migração)' : '(já estava assim)'
}

if (process.argv[1] === import.meta.filename) {
  // A configuração é lida ANTES da conexão: ambiente incompleto não chega a abrir
  // socket com o banco de produção.
  const config = lerConfiguracao()
  const pool = new Pool({ connectionString: urlDoBanco('migracao') })
  const controle = new Pool({ connectionString: urlDoBanco('controle-migracao') })
  try {
    const r = await semearProducao(pool, controle, config)
    console.log(
      [
        '✓ banco de produção semeado',
        `  organização: ${r.organizacao.code} ${rotulo(r.organizacao.criada, r.organizacao.renomeada)}`,
        `  empresa:     ${r.empresa.code} ${r.empresa.criada ? '(criada)' : '(já existia)'}`,
        // A senha NUNCA é impressa — nem quando o script acabou de criá-la. Log de
        // deploy vai para arquivo, para o journald e para a rolagem do terminal.
        `  admin:       ${r.admin.email} · papel ${r.admin.papel} ` +
          `${r.admin.criado ? '(criado)' : '(já existia — senha intocada)'}` +
          `${r.admin.vinculoCriado ? ' · vínculo criado' : ''}`,
        ...(r.amostra
          ? [
              `  amostra:     empresa ${r.amostra.empresa} · ${r.amostra.grafo.orcamentos} orçamento(s) · ` +
                `${r.amostra.grafo.pedidos} pedido(s) · ${r.amostra.grafo.oportunidades} oportunidade(s) · ` +
                `${r.amostra.grafo.tarefas} tarefa(s) · ${r.amostra.grafo.movimentos} movimento(s)`,
              `               tudo demarcado por "${MARCA_FAKE}" — ver deploy/README.md`,
            ]
          : ['  amostra:     não semeada (CABINET_AMOSTRA_FAKE=1 para ligar)']),
      ].join('\n'),
    )
  } finally {
    await pool.end()
    await controle.end()
  }
}
