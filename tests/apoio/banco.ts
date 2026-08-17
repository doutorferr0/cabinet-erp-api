/**
 * Postgres real, de verdade, por Testcontainers — e com as IDENTIDADES certas.
 *
 * Metade do RLS não é código: é quem conecta. Um teste de isolamento rodando como
 * superusuário, ou como dono das tabelas sem `FORCE`, passa contra um banco sem
 * trava nenhuma. Então este arquivo monta os três papéis separados:
 *
 *   superusuário do container → só o bootstrap (cria o dono, não-superusuário)
 *   `cabinet_owner`           → aplica as migrações, semeia o cenário
 *   `cabinet_runtime`         → membro de `cabinet_app`; é ele quem os testes usam
 *
 * E monta também a SABOTAGEM, que é o que torna a bateria falsificável. Ver
 * `scripts/prova-negativa.mjs`.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { Client, Pool } from 'pg'
import { protegerSenha } from '../../src/core/auth/senha.ts'
import { migrar } from '../../src/core/db/migrar.ts'
import { garantirUsuarioRuntime } from '../../src/core/db/runtime.ts'
import { comEmpresa } from '../../src/core/tenancy/contexto.ts'
import { TABELAS_POR_EMPRESA } from '../../src/core/tenancy/tabelas.ts'

const IMAGEM = 'postgres:17-alpine'
const SENHA_DONO = 'cabinet_owner'
const USUARIO_RUNTIME = 'cabinet_runtime'
const SENHA_RUNTIME = 'cabinet_runtime'

/**
 * Cada modo desliga UMA das pernas do tripé descrito em
 * `migrations/0002_rls_multiempresa.sql`. Nenhum deles mexe nos testes — é o
 * banco que muda, e os testes têm de perceber.
 */
export type Sabotagem =
  | 'nenhuma'
  /** Perna 3: política fora. `DISABLE ROW LEVEL SECURITY` em toda tabela por empresa. */
  | 'rls-off'
  /**
   * Pernas 1 e 2 juntas, que é como a armadilha aparece na vida real: a aplicação
   * conecta como DONO do schema e as tabelas estão só com `ENABLE`, sem `FORCE`.
   * Toda política continua ali, listável no catálogo, e não recorta nada.
   */
  | 'sem-force'

export function sabotagemDoAmbiente(): Sabotagem {
  const valor = process.env.CABINET_SABOTAGEM ?? 'nenhuma'
  if (valor !== 'nenhuma' && valor !== 'rls-off' && valor !== 'sem-force') {
    throw new Error(`CABINET_SABOTAGEM desconhecida: ${valor}`)
  }
  return valor
}

export type Cenario = {
  /** Empresa A. */
  abacaxi: string
  /** Empresa B. */
  uva: string
  funcionario: string
  codigoAbacaxi: string
  codigoUva: string
  produtoAbacaxi: string
  produtoUva: string
  varianteAbacaxi: string
  varianteUva: string
  /** Cadastro de parceiro vinculado SÓ à abacaxi. */
  parceiroAbacaxi: string
  /** Cadastro de parceiro vinculado SÓ à uva. */
  parceiroUva: string
}

export type Banco = {
  container: StartedPostgreSqlContainer
  /** Pool com a identidade que a aplicação usaria. É o que os testes exercitam. */
  runtime: Pool
  /** A mesma URL do pool acima — o teste do pool reciclado precisa abrir o seu. */
  urlRuntime: string
  /** Pool do dono do schema. Só para semear e para sabotar. */
  dono: Pool
  cenario: Cenario
  sabotagem: Sabotagem
  encerrar: () => Promise<void>
}

export async function subirBanco(sabotagem: Sabotagem = sabotagemDoAmbiente()): Promise<Banco> {
  const container = await new PostgreSqlContainer(IMAGEM).start()
  const host = container.getHost()
  const porta = container.getMappedPort(5432)
  const base = container.getDatabase()

  await comoSuperusuario(container.getConnectionUri())

  const urlDono = `postgres://cabinet_owner:${SENHA_DONO}@${host}:${porta}/${base}`
  await migrar(urlDono)
  await garantirUsuarioRuntime(urlDono, USUARIO_RUNTIME, SENHA_RUNTIME)

  const dono = new Pool({ connectionString: urlDono })
  await aplicarSabotagem(dono, sabotagem)

  // Em `sem-force` a aplicação passa a conectar como DONO — é exatamente a
  // armadilha que o modo reproduz, e nada além da URL muda.
  const urlRuntime =
    sabotagem === 'sem-force'
      ? urlDono
      : `postgres://${USUARIO_RUNTIME}:${SENHA_RUNTIME}@${host}:${porta}/${base}`
  const runtime = new Pool({ connectionString: urlRuntime })

  const cenario = await semear(dono)

  return {
    container,
    runtime,
    urlRuntime,
    dono,
    cenario,
    sabotagem,
    encerrar: async () => {
      await runtime.end()
      await dono.end()
      await container.stop()
    },
  }
}

async function comoSuperusuario(uri: string): Promise<void> {
  const bootstrap = await readFile(
    path.resolve(import.meta.dirname, '../../scripts/preparar-banco.sql'),
    'utf8',
  )
  const cliente = new Client({ connectionString: uri })
  await cliente.connect()
  try {
    await cliente.query(bootstrap)
  } finally {
    await cliente.end()
  }
}

async function aplicarSabotagem(dono: Pool, sabotagem: Sabotagem): Promise<void> {
  if (sabotagem === 'nenhuma') return
  for (const tabela of TABELAS_POR_EMPRESA) {
    if (sabotagem === 'rls-off') {
      await dono.query(`ALTER TABLE ${tabela} DISABLE ROW LEVEL SECURITY`)
    } else {
      await dono.query(`ALTER TABLE ${tabela} NO FORCE ROW LEVEL SECURITY`)
    }
  }
}

/**
 * Duas empresas, um funcionário nas duas, um produto com variante em cada.
 *
 * Semeado pelo DONO e, ainda assim, empresa por empresa via `comEmpresa`: com
 * `FORCE` valendo, nem o dono escapa da política — o próprio seed é a primeira
 * prova de que `WITH CHECK` está no lugar.
 */
async function semear(dono: Pool): Promise<Cenario> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows: orgs } = await dono.query<{ id: string }>('SELECT id FROM organizations')
  const organizacao = obrigatorio(orgs[0]?.id, 'organization')

  // `features` são os recursos CONTRATADOS pela empresa (não permissão de
  // usuário). Diferentes de propósito nas duas: é o que prova que o vínculo
  // devolve o conjunto da empresa certa, e que empresa sem nada devolve `[]`.
  const empresas = await dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj, features) VALUES
       ($1, $2, 'Abacaxi Iluminação', '11111111000191', ARRAY['suppliers','professionals']),
       ($1, $3, 'Uva Iluminação',     '22222222000191', ARRAY[]::text[])
     RETURNING id`,
    [organizacao, `ABA-${sufixo}`, `UVA-${sufixo}`],
  )
  const abacaxi = obrigatorio(empresas.rows[0]?.id, 'tenant abacaxi')
  const uva = obrigatorio(empresas.rows[1]?.id, 'tenant uva')

  const pessoa = await dono.query<{ id: string }>(
    `INSERT INTO employees (email, name, password_hash)
     VALUES ($1, 'Operador de Teste', 'nao-e-hash-de-verdade') RETURNING id`,
    [`operador-${sufixo}@cabinet.test`],
  )
  const funcionario = obrigatorio(pessoa.rows[0]?.id, 'employee')

  const codigoAbacaxi = `ABA-${sufixo}`
  const codigoUva = `UVA-${sufixo}`
  const [produtoAbacaxi, varianteAbacaxi] = await semearEmpresa(
    dono,
    abacaxi,
    funcionario,
    codigoAbacaxi,
  )
  const [produtoUva, varianteUva] = await semearEmpresa(dono, uva, funcionario, codigoUva)

  // Parceiro tem DOIS níveis: o cadastro é do grupo (sem RLS) e o vínculo é da
  // empresa (com RLS). Semear um de cada lado é o que permite provar as duas
  // metades: o cadastro é compartilhado de propósito, o vínculo não atravessa.
  const parceiroAbacaxi = await semearParceiro(dono, abacaxi, `Parceiro ABA ${sufixo}`)
  const parceiroUva = await semearParceiro(dono, uva, `Parceiro UVA ${sufixo}`)

  return {
    parceiroAbacaxi,
    parceiroUva,
    abacaxi,
    uva,
    funcionario,
    codigoAbacaxi,
    codigoUva,
    produtoAbacaxi,
    produtoUva,
    varianteAbacaxi,
    varianteUva,
  }
}

async function semearParceiro(dono: Pool, empresa: string, nome: string): Promise<string> {
  const { rows } = await dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier) VALUES ($1, true) RETURNING id`,
    [nome],
  )
  const id = obrigatorio(rows[0]?.id, 'partner')
  await comEmpresa(dono, empresa, async (cliente) => {
    await cliente.query(
      'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
      [empresa, id, nome.slice(0, 20)],
    )
  })
  return id
}

async function semearEmpresa(
  dono: Pool,
  empresa: string,
  funcionario: string,
  codigo: string,
): Promise<[produto: string, variante: string]> {
  return comEmpresa(dono, empresa, async (cliente) => {
    await cliente.query(
      'INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, $3)',
      [empresa, funcionario, 'operator-full'],
    )
    const produto = await cliente.query<{ id: string }>(
      `INSERT INTO products (tenant_id, code, description) VALUES ($1, $2, $3) RETURNING id`,
      [empresa, codigo, `Pendente ${codigo}`],
    )
    const produtoId = obrigatorio(produto.rows[0]?.id, 'product')
    const variante = await cliente.query<{ id: string }>(
      `INSERT INTO product_variants (tenant_id, product_id, finish, size)
       VALUES ($1, $2, 'Preto Fosco', 'M') RETURNING id`,
      [empresa, produtoId],
    )
    const varianteId = obrigatorio(variante.rows[0]?.id, 'product_variant')
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, 49900, 10, 2)`,
      [empresa, varianteId],
    )
    return [produtoId, varianteId]
  })
}

function obrigatorio<T>(valor: T | undefined, nome: string): T {
  if (valor === undefined) throw new Error(`seed não devolveu ${nome}`)
  return valor
}

// --- pessoas com senha de verdade, só para os testes de HTTP ------------------

export type Pessoas = {
  senha: string
  /** Vinculada às DUAS empresas. É o operador do caminho feliz. */
  operador: { id: string; email: string }
  /** Cadastrada e sem vínculo nenhum — estado legítimo, não erro. */
  semVinculo: { id: string; email: string }
  /** `must_change_password`, para provar o 403 que não pode ser 401. */
  trocaSenha: { id: string; email: string }
}

/**
 * Hash argon2 custa ~50ms por senha, de propósito. Por isso isto não vive no
 * `semear` geral: a bateria de isolamento não precisa de senha nenhuma e não tem
 * por que pagar por ela.
 */
export async function semearPessoas(banco: Banco): Promise<Pessoas> {
  const senha = 'senha-de-teste-123'
  const hash = await protegerSenha(senha)
  const sufixo = randomUUID().slice(0, 8)

  const criar = async (rotulo: string, trocaSenha: boolean) => {
    const { rows } = await banco.dono.query<{ id: string; email: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       VALUES ($1, $2, $3, $4) RETURNING id, email`,
      [`${rotulo}-${sufixo}@cabinet.test`, `Pessoa ${rotulo}`, hash, trocaSenha],
    )
    return obrigatorio(rows[0], `employee ${rotulo}`)
  }

  const operador = await criar('operador', false)
  const semVinculo = await criar('sem-vinculo', false)
  const trocaSenha = await criar('troca-senha', true)

  for (const empresa of [banco.cenario.abacaxi, banco.cenario.uva]) {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,'operator-full')`,
        [empresa, operador.id],
      )
    })
  }
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1,$2,'viewer')`,
      [banco.cenario.abacaxi, trocaSenha.id],
    )
  })

  return { senha, operador, semVinculo, trocaSenha }
}
