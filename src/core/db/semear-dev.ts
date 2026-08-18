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
 * Conecta como DONO do schema (`DATABASE_URL_MIGRACAO`), não como runtime: as
 * tabelas por empresa têm `FORCE ROW LEVEL SECURITY`, então nem o dono escapa da
 * política — daí `comEmpresa` também aqui.
 *
 * NUNCA rodar contra produção: é dado de mentira com senha conhecida, e o script
 * recusa quando `NODE_ENV=production`.
 */

import { Pool } from 'pg'
import { protegerSenha } from '../auth/senha.ts'
import { comEmpresa } from '../tenancy/contexto.ts'
import { urlDoBanco } from './ambiente.ts'

/** A mesma senha que o `ao-vivo.test.ts` do front usa por padrão. */
const SENHA = process.env.CABINET_SENHA_DEV ?? 'senha-de-desenvolvimento'
const EMAIL = process.env.CABINET_EMAIL_DEV ?? 'demo@vertz.dev'

type Empresa = { id: string; code: string; nome: string }

export type Semeadura = {
  organizacaoId: string
  empresas: Empresa[]
  colaborador: { id: string; email: string; senha: string }
  produtos: number
}

export async function semearDesenvolvimento(pool: Pool): Promise<Semeadura> {
  const organizacaoId = await organizacao(pool)
  const empresas = [
    await empresa(pool, organizacaoId, 'VERTZ', 'Vertz Iluminação'),
    await empresa(pool, organizacaoId, 'VIAHF', 'Via HF'),
  ]

  const colaborador = await pessoa(pool)
  for (const emp of empresas) await vincular(pool, emp.id, colaborador.id)

  await lookups(pool)

  // Preço DIFERENTE por empresa de propósito: é o que torna o isolamento visível
  // na tela, e não só no teste. Mesma variante, dois valores, duas empresas.
  const produtos = [
    await produto(pool, 'LUM-001', 'Pendente Órbita', empresas, [18990, 19990]),
    await produto(pool, 'LUM-002', 'Spot Embutido Cardan', empresas, [8990, 9490]),
    await produto(pool, 'LUM-003', 'Arandela Linear 60cm', empresas, [34900, 36900]),
  ]

  return {
    organizacaoId,
    empresas,
    colaborador: { ...colaborador, senha: SENHA },
    produtos: produtos.length,
  }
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

async function vincular(pool: Pool, empresaId: string, colaboradorId: string): Promise<void> {
  await comEmpresa(pool, empresaId, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM employee_company WHERE tenant_id = $1 AND employee_id = $2',
      [empresaId, colaboradorId],
    )
    if (rowCount) return
    await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, 'operator-full')`,
      [empresaId, colaboradorId],
    )
  })
}

/** Os apoios que os combos da tela pedem. Da ORGANIZAÇÃO — valem para o grupo. */
async function lookups(pool: Pool): Promise<void> {
  const apoios: Array<[kind: string, code: string, nome: string]> = [
    ['SETOR', 'COM', 'Comercial'],
    ['SETOR', 'ADM', 'Administrativo'],
    ['CARGO', 'CONS', 'Consultor(a) de Vendas'],
    ['CARGO', 'GER', 'Gerente'],
    ['AMBIENTE', 'SALA', 'Sala de Estar'],
    ['AMBIENTE', 'COZ', 'Cozinha'],
    ['TIPO_PECA', 'PEND', 'Pendente'],
    ['TIPO_PECA', 'SPOT', 'Spot'],
  ]
  for (const [kind, code, nome] of apoios) {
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

async function produto(
  pool: Pool,
  code: string,
  descricao: string,
  empresas: Empresa[],
  precos: number[],
): Promise<string> {
  const achado = await pool.query<{ id: string }>('SELECT id FROM products WHERE code = $1', [code])
  let produtoId = achado.rows[0]?.id
  if (!produtoId) {
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id',
      [code, descricao],
    )
    produtoId = obrigatorio(rows[0]?.id, `product ${code}`)
  }

  for (const [acabamento, tamanho] of [
    ['Preto Fosco', 'M'],
    ['Dourado Escovado', 'G'],
  ] as const) {
    const varianteId = await variante(pool, produtoId, acabamento, tamanho)
    for (const [i, emp] of empresas.entries()) {
      await precificar(pool, emp.id, varianteId, obrigatorio(precos[i], `preço de ${emp.code}`))
    }
  }
  return produtoId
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
): Promise<void> {
  await comEmpresa(pool, empresaId, async (cliente) => {
    const { rowCount } = await cliente.query(
      'SELECT 1 FROM product_tenant WHERE tenant_id = $1 AND variant_id = $2',
      [empresaId, varianteId],
    )
    if (rowCount) return
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, $3, 12, 3)`,
      [empresaId, varianteId, precoCents],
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
        `  produtos:    ${s.produtos} × 2 variantes, com preço próprio em cada empresa`,
        '',
        '  pnpm dev  →  login real em http://localhost:3000/auth/login',
      ].join('\n'),
    )
  } finally {
    await pool.end()
  }
}
