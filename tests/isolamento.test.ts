/**
 * A bateria de isolamento. Roda ANTES de existir rota, e é o que autoriza tudo o
 * que vier depois.
 *
 * Todo teste aqui conecta com a identidade de RUNTIME — membro de `cabinet_app`,
 * não dono das tabelas, sem `BYPASSRLS`. Contra um dublê, ou conectado como dono,
 * eles passariam sem provar nada.
 *
 * Todo teste prova o caso POSITIVO antes do negativo. É o que faz um cenário
 * vazio reprovar em vez de passar por acidente — o modo de falha silenciosa mais
 * comum em teste de isolamento.
 *
 * E a bateria inteira é falsificável: `pnpm test:prova-negativa` desliga o RLS de
 * propósito e exige que ela fique VERMELHA. Bateria verde que não sabe ficar
 * vermelha não mede nada.
 */

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa, declararEmpresa } from '../src/core/tenancy/contexto.ts'
import { TABELAS_POR_EMPRESA } from '../src/core/tenancy/tabelas.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco()
})

afterAll(async () => {
  await banco?.encerrar()
})

// --- 1. uma empresa não enxerga a outra ---------------------------------------

describe('1. recorte entre empresas', () => {
  it('listagem sem WHERE no código só vê a empresa declarada', async () => {
    const { abacaxi, uva, codigoAbacaxi, codigoUva } = banco.cenario

    // Repare que a consulta NÃO tem `WHERE tenant_id`. Quem recorta é o banco.
    const daAbacaxi = await codigos(abacaxi)
    const daUva = await codigos(uva)

    // Positivo: cada uma vê o que é dela.
    expect(daAbacaxi).toContain(codigoAbacaxi)
    expect(daUva).toContain(codigoUva)
    // Negativo: e só isso.
    expect(daAbacaxi).not.toContain(codigoUva)
    expect(daUva).not.toContain(codigoAbacaxi)
  })

  it('UPDATE não alcança linha de outra empresa', async () => {
    const { abacaxi, codigoAbacaxi, codigoUva } = banco.cenario

    // Não dá erro: simplesmente não encontra linha. Testar separado do SELECT
    // importa porque uma política `FOR SELECT` sozinha deixaria a escrita passar.
    const { proprio, alheio } = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const p = await cliente.query('UPDATE products SET description = $1 WHERE code = $2', [
        'renomeado pelo dono legítimo',
        codigoAbacaxi,
      ])
      const a = await cliente.query('UPDATE products SET description = $1 WHERE code = $2', [
        'não deveria acontecer',
        codigoUva,
      ])
      return { proprio: p.rowCount, alheio: a.rowCount }
    })

    expect(proprio).toBe(1)
    expect(alheio).toBe(0)
  })

  it('DELETE não alcança linha de outra empresa', async () => {
    const { abacaxi, uva, codigoUva } = banco.cenario

    const removidas = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query('DELETE FROM product_tenant WHERE tenant_id = $1', [uva])
      return r.rowCount
    })
    expect(removidas).toBe(0)

    // Positivo, e ao mesmo tempo a prova de que a linha da UVA continua lá.
    const sobrou = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const r = await cliente.query('SELECT count(*)::int AS n FROM product_tenant')
      return r.rows[0]?.n as number
    })
    expect(sobrou).toBe(1)
    expect(await codigos(uva)).toContain(codigoUva)
  })
})

// --- 2. sem empresa declarada: zero linhas, sem erro --------------------------

describe('2. omissão devolve vazio, nunca dado alheio', () => {
  it('sem SET LOCAL a consulta volta vazia e não estoura', async () => {
    const { abacaxi } = banco.cenario

    // Positivo: com empresa, vem coisa. Sem esta metade o teste passaria contra
    // um banco vazio, contra uma tabela inexistente, contra qualquer coisa.
    expect((await codigos(abacaxi)).length).toBeGreaterThan(0)

    const cliente = await banco.runtime.connect()
    try {
      const { rows } = await cliente.query('SELECT code FROM products')
      expect(rows).toEqual([])
    } finally {
      cliente.release()
    }
  })

  it('GUC vazio não estoura o cast para uuid', async () => {
    // O que o `NULLIF` do predicado compra, isolado. Sem ele, `''::uuid` levanta
    // `invalid input syntax for type uuid` e a listagem devolve 500 em vez de
    // vazio — numa conexão de pool que ainda não recebeu a empresa, ou seja, de
    // forma intermitente e difícil de reproduzir.
    const cliente = await banco.runtime.connect()
    try {
      await cliente.query('BEGIN')
      await declararEmpresa(cliente, '')
      const { rows } = await cliente.query('SELECT code FROM products')
      await cliente.query('COMMIT')
      expect(rows).toEqual([])
    } finally {
      cliente.release()
    }
  })

  it('conexão reciclada do pool não carrega a empresa anterior', async () => {
    // O caso que justifica `SET LOCAL` em vez de `SET`. Um único slot: o segundo
    // uso é garantidamente a MESMA conexão física, não sorteio. Se o segundo
    // pedido enxergasse a empresa do primeiro, o vazamento aconteceria sem
    // ninguém escrever uma linha de código errada.
    const pool = new Pool({ connectionString: banco.urlRuntime, max: 1 })
    try {
      const comEmpresaDeclarada = await comEmpresa(pool, banco.cenario.abacaxi, async (c) => {
        const r = await c.query('SELECT count(*)::int AS n FROM products')
        return r.rows[0]?.n as number
      })
      expect(comEmpresaDeclarada).toBeGreaterThan(0)

      const cliente = await pool.connect()
      try {
        const { rows } = await cliente.query('SELECT count(*)::int AS n FROM products')
        expect(rows[0]?.n).toBe(0)
      } finally {
        cliente.release()
      }
    } finally {
      await pool.end()
    }
  })
})

// --- 3. escrita em nome de outra empresa ---------------------------------------

describe('3. escrita não atravessa a fronteira', () => {
  it('INSERT com tenant_id de outra empresa é recusado pelo WITH CHECK', async () => {
    const { abacaxi, uva } = banco.cenario

    // Positivo: o mesmo INSERT, na própria empresa, funciona.
    await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      await cliente.query('INSERT INTO products (tenant_id, code, description) VALUES ($1,$2,$3)', [
        abacaxi,
        `LEGITIMO-${sufixo()}`,
        'produto da própria empresa',
      ])
    })

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'INSERT INTO products (tenant_id, code, description) VALUES ($1,$2,$3)',
          [uva, `CONTRABANDO-${sufixo()}`, 'gravado em nome da outra empresa'],
        )
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('UPDATE não consegue MOVER a linha para outra empresa', async () => {
    // O `WITH CHECK` da política de UPDATE, isolado: sem ele, `USING` deixaria
    // ler e alterar a própria linha — inclusive trocando o dono dela.
    const { abacaxi, uva, codigoAbacaxi } = banco.cenario

    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query('UPDATE products SET tenant_id = $1 WHERE code = $2', [
          uva,
          codigoAbacaxi,
        ])
      }),
    )
    expect(erro.message.toLowerCase()).toContain('row-level security')
  })

  it('vínculo de parceiro não atravessa empresa, e o CADASTRO é compartilhado', async () => {
    // Parceiro é a primeira tabela de DOIS níveis, e os dois têm de valer ao
    // mesmo tempo: `partner_tenant` recorta (tem `tenant_id`), `partners` não
    // (é da organização). Se alguém "consertar" o cadastro pondo `tenant_id`
    // nele, `POST /api/partners/{id}/link` perde o sentido — a segunda empresa
    // passaria a precisar de um segundo cadastro com o mesmo CNPJ.
    const { abacaxi, uva, parceiroAbacaxi, parceiroUva } = banco.cenario

    const vistosPelaAbacaxi = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{ partner_id: string }>(
        'SELECT partner_id FROM partner_tenant',
      )
      return rows.map((r) => r.partner_id)
    })

    expect(vistosPelaAbacaxi).toContain(parceiroAbacaxi)
    expect(vistosPelaAbacaxi).not.toContain(parceiroUva)

    // O cadastro do grupo, por outro lado, é visível dos dois lados de propósito.
    const cadastros = await comEmpresa(banco.runtime, uva, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        'SELECT id FROM partners WHERE id = ANY($1)',
        [[parceiroAbacaxi, parceiroUva]],
      )
      return rows.map((r) => r.id)
    })
    expect(cadastros.sort()).toEqual([parceiroAbacaxi, parceiroUva].sort())
  })

  it('FK composta recusa ligar dado de uma empresa a dado de outra', async () => {
    // Esta metade não depende de RLS nenhum: é a chave estrangeira
    // `(tenant_id, variant_id)` não encontrando linha. Garantia estrutural, sem
    // estado de runtime — vale até com o RLS desligado.
    const { abacaxi, produtoAbacaxi, varianteUva } = banco.cenario

    const novaVariante = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const r = await cliente.query<{ id: string }>(
        `INSERT INTO product_variants (tenant_id, product_id, finish, size)
         VALUES ($1, $2, 'Branco', $3) RETURNING id`,
        [abacaxi, produtoAbacaxi, sufixo()],
      )
      return r.rows[0]?.id as string
    })

    // Positivo: preço na variante certa entra.
    await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      await cliente.query(
        'INSERT INTO product_tenant (tenant_id, variant_id, price_cents) VALUES ($1,$2,9990)',
        [abacaxi, novaVariante],
      )
    })

    // Negativo: preço da ABACAXI apontando para variante da UVA.
    const erro = await capturar(() =>
      comEmpresa(banco.runtime, abacaxi, async (cliente) => {
        await cliente.query(
          'INSERT INTO product_tenant (tenant_id, variant_id, price_cents) VALUES ($1,$2,100)',
          [abacaxi, varianteUva],
        )
      }),
    )
    expect(erro.code).toBe('23503')
    expect(erro.message).toContain('fk_product_tenant_variant')
  })
})

// --- 4. a aplicação não desliga nem burla a política --------------------------

describe('4. o papel de runtime não afrouxa a própria trava', () => {
  it('não é superusuário e não tem BYPASSRLS', async () => {
    // Pré-condição de tudo o mais. Se falhar aqui, os outros três grupos não
    // provam nada: superusuário ignora RLS sempre.
    const { rows } = await banco.runtime.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    )
    expect(rows[0]?.rolsuper).toBe(false)
    expect(rows[0]?.rolbypassrls).toBe(false)
  })

  it('não é dono de nenhuma tabela do schema', async () => {
    // A outra metade da armadilha nº1: o dono ignora a política por padrão, e
    // `FORCE` é o que corrige isso. Não ser dono é o cinto; `FORCE`, o suspensório.
    const { rows } = await banco.runtime.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
    )
    expect(rows[0]?.n).toBe(0)
  })

  it.each([
    'ALTER TABLE products DISABLE ROW LEVEL SECURITY',
    'ALTER TABLE products NO FORCE ROW LEVEL SECURITY',
    'DROP POLICY products_sel ON products',
    'CREATE POLICY tudo_liberado ON products FOR SELECT USING (true)',
  ])('não consegue executar: %s', async (comando) => {
    const cliente = await banco.runtime.connect()
    try {
      await cliente.query('BEGIN')
      const erro = await capturar(() => cliente.query(comando))
      expect(erro.message.toLowerCase()).toMatch(/must be owner|permission denied|denied/)
    } finally {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
    }
  })

  it.each(["UPDATE audit_log SET action = 'x'", 'DELETE FROM audit_log'])(
    'audit_log é append-only: %s',
    async (comando) => {
      // Não é promessa do código: é o `GRANT SELECT, INSERT` da migração. Nem um
      // bug de serviço, nem uma credencial de runtime vazada apaga o rastro.
      const cliente = await banco.runtime.connect()
      try {
        await cliente.query('BEGIN')
        const erro = await capturar(() => cliente.query(comando))
        expect(erro.message.toLowerCase()).toContain('permission denied')
      } finally {
        await cliente.query('ROLLBACK').catch(() => {})
        cliente.release()
      }
    },
  )
})

// --- 5. o catálogo, não o comportamento ---------------------------------------

describe('5. cobertura conferida no catálogo do Postgres', () => {
  it('toda tabela com tenant_id tem RLS habilitado, forçado e 4 políticas', async () => {
    // Confere no catálogo e DESCOBRE a lista em vez de repeti-la: um teste de
    // comportamento em `products` não diz nada sobre `employee_company`, e uma
    // lista escrita à mão aqui protegeria só as tabelas de que alguém lembrou.
    // É o que pega a tabela nova que nasce por empresa e sai sem RLS.
    const comTenant = await banco.runtime.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenant_id'`,
    )
    const descobertas = new Set(comTenant.rows.map((r) => r.table_name))

    expect([...descobertas].sort()).toEqual([...TABELAS_POR_EMPRESA].sort())

    const estado = await banco.runtime.query<{
      relname: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
      politicas: number
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              count(p.polname)::int AS politicas
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_policy p ON p.polrelid = c.oid
        WHERE n.nspname = 'public' AND c.relname = ANY($1)
        GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity`,
      [[...descobertas]],
    )

    expect(new Set(estado.rows.map((r) => r.relname))).toEqual(descobertas)
    for (const linha of estado.rows) {
      expect(linha.relrowsecurity, `${linha.relname}: RLS não habilitado`).toBe(true)
      expect(linha.relforcerowsecurity, `${linha.relname}: falta FORCE`).toBe(true)
      expect(linha.politicas, `${linha.relname}: esperadas 4 políticas`).toBe(4)
    }
  })

  it('toda tabela por empresa tem tenant_id na PRIMEIRA coluna da chave', async () => {
    // Índice com tenant na frente é parte do pacote obrigatório. Nestas tabelas
    // quem entrega isso é a própria PK composta.
    const { rows } = await banco.runtime.query<{ tabela: string; primeira: string }>(
      `SELECT c.relname AS tabela, a.attname AS primeira
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
        WHERE i.indisprimary AND n.nspname = 'public' AND c.relname = ANY($1)`,
      [[...TABELAS_POR_EMPRESA]],
    )

    expect(rows).toHaveLength(TABELAS_POR_EMPRESA.length)
    for (const linha of rows) {
      expect(linha.primeira, `${linha.tabela}: PK não começa por tenant_id`).toBe('tenant_id')
    }
  })
})

// --- apoio ---------------------------------------------------------------------

async function codigos(empresa: string): Promise<string[]> {
  return comEmpresa(banco.runtime, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ code: string }>('SELECT code FROM products')
    return rows.map((r) => r.code)
  })
}

async function capturar(fn: () => Promise<unknown>): Promise<Error & { code?: string }> {
  let capturado: unknown
  try {
    await fn()
  } catch (erro) {
    capturado = erro
  }
  if (capturado === undefined) {
    throw new Error('esperava erro do banco, a operação passou')
  }
  return capturado as Error & { code?: string }
}

function sufixo(): string {
  return Math.random().toString(36).slice(2, 8).toUpperCase()
}
