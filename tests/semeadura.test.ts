/**
 * A SEMEADURA DE DESENVOLVIMENTO, provada contra o Postgres.
 *
 * `pnpm seed:dev` não passa por nenhum handler: escreve direto nas tabelas, com
 * o pool do dono. Isso a torna a peça mais fácil de apodrecer do repositório —
 * uma coluna nova com `NOT NULL`, um `CHECK` mais estrito ou uma FK composta a
 * mais quebram a semeadura sem quebrar teste nenhum, e o defeito só aparece na
 * próxima vez que alguém rodar `pnpm setup:dev`. Que é justamente quando ele
 * custa mais caro: no meio da montagem do par local, com o front esperando.
 *
 * Este arquivo fecha isso. Não confere volume — confere as BORDAS que a
 * semeadura existe para produzir, porque volume qualquer `INSERT` gera e borda
 * não. E confere duas vezes: **semear é idempotente**, e semeadura que duplica
 * na segunda rodada é pior que semeadura que falha, porque a tela passa a
 * mostrar dois de tudo e ninguém desconfia do script.
 */

import type { QueryResultRow } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { semearDesenvolvimento } from '../src/core/db/semear-dev.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
let vertz: string
let viahf: string
let colaborador: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  // Duas vezes de propósito: a segunda é o teste de idempotência, e rodar as
  // duas aqui deixa TODAS as asserções abaixo valendo sobre o banco semeado
  // duas vezes — que é o estado em que o defeito de duplicação apareceria.
  const primeira = await semearDesenvolvimento(banco.dono, banco.donoDoControle)
  await semearDesenvolvimento(banco.dono, banco.donoDoControle)

  vertz = obrigatorio(primeira.empresas.find((e) => e.code === 'VERTZ')?.id)
  viahf = obrigatorio(primeira.empresas.find((e) => e.code === 'VIAHF')?.id)
  colaborador = primeira.colaborador.id
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Uma consulta na empresa, com a política recortando — como a aplicação faria. */
async function na<T extends QueryResultRow>(
  empresa: string,
  sql: string,
  valores: unknown[] = [],
): Promise<T[]> {
  return comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<T>(sql, valores)
    return rows
  })
}

async function contar(empresa: string, tabela: string): Promise<number> {
  const [linha] = await na<{ n: string }>(empresa, `SELECT count(*)::text AS n FROM ${tabela}`)
  return Number(linha?.n ?? -1)
}

describe('semear duas vezes não duplica nada', () => {
  it('cada tabela do grafo tem o tamanho do cenário, não o dobro', async () => {
    // Os números são o cenário declarado em `semear-dev-empresa.ts`. Se alguém
    // ampliar o cenário, isto falha e a correção é atualizar a linha — o que é
    // o ponto: o tamanho do dado de dev vira decisão explícita, não deriva.
    expect(await contar(vertz, 'quotes')).toBe(4)
    expect(await contar(vertz, 'quote_items')).toBe(8)
    expect(await contar(vertz, 'orders')).toBe(2)
    expect(await contar(vertz, 'crm_opportunities')).toBe(4)
    expect(await contar(vertz, 'activities')).toBe(5)
    expect(await contar(vertz, 'tasks')).toBe(5)
    expect(await contar(vertz, 'todos')).toBe(3)
    expect(await contar(vertz, 'plan_items')).toBe(4)
    expect(await contar(vertz, 'stock_movements')).toBe(3)
    expect(await contar(viahf, 'quotes')).toBe(1)
  })

  it('o cadastro do grupo também não duplica', async () => {
    const [linha] = await na<{ n: string }>(
      vertz,
      "SELECT count(*)::text AS n FROM partners WHERE document = '12345678000199'",
    )
    expect(Number(linha?.n)).toBe(1)
  })
})

describe('as bordas que a semeadura existe para produzir', () => {
  it('o orçamento com dois ambientes desconta POR ITEM e o total fecha com as linhas', async () => {
    const [orcamento] = await na<{
      id: string
      total_cents: string
      discount_mode: string
      ambientes: number
      itens: number
      com_desconto: number
    }>(
      vertz,
      `SELECT q.id, q.total_cents::text, q.discount_mode,
              (SELECT count(*)::int FROM quote_environments e WHERE e.quote_id = q.id) AS ambientes,
              (SELECT count(*)::int FROM quote_items i WHERE i.quote_id = q.id) AS itens,
              (SELECT count(*)::int FROM quote_items i
                WHERE i.quote_id = q.id AND i.discount_percent > 0) AS com_desconto
         FROM quotes q WHERE q.folder_number = 'DEV-ORC-1'`,
    )
    expect(orcamento?.discount_mode).toBe('product')
    expect(orcamento?.ambientes).toBe(2)
    expect(orcamento?.itens).toBe(3)
    expect(orcamento?.com_desconto).toBe(1)

    // No modo `product` o total do documento É a soma das linhas. Vale como
    // prova de que a semeadura usou `calcularTotais` e não somou na mão: uma
    // conta caseira erraria justamente no arredondamento da linha com desconto.
    const [soma] = await na<{ total: string }>(
      vertz,
      'SELECT COALESCE(SUM(total_cents), 0)::text AS total FROM quote_items WHERE quote_id = $1',
      [orcamento?.id],
    )
    expect(soma?.total).toBe(orcamento?.total_cents)
  })

  it('o orçamento no modo geral aplica o desconto UMA vez, sobre a soma', async () => {
    const [orcamento] = await na<{ id: string; total_cents: string; discount_percent: number }>(
      vertz,
      `SELECT id, total_cents::text, discount_percent FROM quotes
        WHERE folder_number = 'DEV-ORC-2'`,
    )
    expect(orcamento?.discount_percent).toBe(100_000) // 10%, o teto do legado
    const [soma] = await na<{ bruto: string }>(
      vertz,
      'SELECT COALESCE(SUM(total_cents), 0)::text AS bruto FROM quote_items WHERE quote_id = $1',
      [orcamento?.id],
    )
    // A linha vale o BRUTO no modo geral; o documento vale 90% dele.
    const bruto = BigInt(soma?.bruto ?? '0')
    expect(BigInt(orcamento?.total_cents ?? '0')).toBe((bruto * 900_000n + 500_000n) / 1_000_000n)
  })

  it('o pedido convertido é CÓPIA do orçamento, e o orçamento continua vivo', async () => {
    const [orcamento] = await na<{ id: string; total_cents: string; status: string }>(
      vertz,
      "SELECT id, total_cents::text, status FROM quotes WHERE folder_number = 'DEV-ORC-3'",
    )
    // Converter não apaga nem muda a letra do registro — é o defeito do legado
    // que o contrato manda não repetir.
    expect(orcamento?.status).toBe('active')

    const [pedido] = await na<{ id: string; total_cents: string; issued_at: Date }>(
      vertz,
      'SELECT id, total_cents::text, issued_at FROM orders WHERE quote_id = $1',
      [orcamento?.id],
    )
    expect(pedido).toBeDefined()
    // Total CONGELADO: copiado, nunca recalculado a partir do catálogo de hoje.
    expect(pedido?.total_cents).toBe(orcamento?.total_cents)

    const [espelho] = await na<{ ambientes: number; itens: number; linhas_iguais: number }>(
      vertz,
      `SELECT (SELECT count(*)::int FROM order_environments oe
                WHERE oe.order_id = $2
                  AND EXISTS (SELECT 1 FROM quote_environments qe
                               WHERE qe.quote_id = $1 AND qe.code = oe.code)) AS ambientes,
              (SELECT count(*)::int FROM order_items WHERE order_id = $2) AS itens,
              (SELECT count(*)::int FROM order_items oi
                 JOIN quote_items qi ON qi.quote_id = $1 AND qi.line_number = oi.line_number
                WHERE oi.order_id = $2
                  AND oi.unit_price_cents = qi.unit_price_cents
                  AND oi.total_cents = qi.total_cents
                  AND oi.environment_code IS NOT DISTINCT FROM qi.environment_code) AS linhas_iguais`,
      [orcamento?.id, pedido?.id],
    )
    expect(espelho?.itens).toBe(2)
    expect(espelho?.ambientes).toBe(1)
    expect(espelho?.linhas_iguais).toBe(2)
  })

  it('há também um pedido lançado DIRETO, sem orçamento atrás', async () => {
    const [linha] = await na<{ n: string }>(
      vertz,
      'SELECT count(*)::text AS n FROM orders WHERE quote_id IS NULL',
    )
    expect(Number(linha?.n)).toBe(1)
  })

  it('o resumo do dashboard tem os dois meses, e não zero contra zero', async () => {
    const [linha] = await na<{ mes: string; anterior: string }>(
      vertz,
      `SELECT
         (SELECT count(*)::text FROM orders
           WHERE issued_at >= date_trunc('month', CURRENT_DATE)::date) AS mes,
         (SELECT count(*)::text FROM orders
           WHERE issued_at >= (date_trunc('month', CURRENT_DATE) - interval '1 month')::date
             AND issued_at <  date_trunc('month', CURRENT_DATE)::date) AS anterior`,
    )
    expect(Number(linha?.mes)).toBeGreaterThan(0)
    expect(Number(linha?.anterior)).toBeGreaterThan(0)
  })

  it('há atividade nos QUATRO alvos do contrato', async () => {
    const alvos = await na<{ entity_type: string }>(
      vertz,
      'SELECT DISTINCT entity_type FROM activities ORDER BY entity_type',
    )
    expect(alvos.map((a) => a.entity_type)).toEqual([
      'opportunity',
      'partner',
      'purchaseOrder',
      'quote',
    ])
  })

  it('todo alvo de atividade EXISTE — é o que a API exige para criar uma', async () => {
    // Desde a #23 o handler confere o alvo pela política da empresa, e
    // `purchaseOrder` aponta para `orders`. Atividade semeada com alvo fantasma
    // apareceria na lista e seria irreproduzível pela tela.
    const [linha] = await na<{ orfas: number }>(
      vertz,
      `SELECT count(*)::int AS orfas FROM activities a
        WHERE NOT EXISTS (
          SELECT 1 FROM partner_tenant pt
           WHERE a.entity_type = 'partner' AND pt.partner_id = a.entity_id
          UNION ALL
          SELECT 1 FROM quotes q WHERE a.entity_type = 'quote' AND q.id = a.entity_id
          UNION ALL
          SELECT 1 FROM crm_opportunities o
           WHERE a.entity_type = 'opportunity' AND o.id = a.entity_id
          UNION ALL
          SELECT 1 FROM orders od WHERE a.entity_type = 'purchaseOrder' AND od.id = a.entity_id)`,
    )
    expect(linha?.orfas).toBe(0)
  })

  it('a agenda tem as duas fontes: orçamento vencendo e reunião com data', async () => {
    const [linha] = await na<{ orcamentos: number; reunioes: number }>(
      vertz,
      `SELECT (SELECT count(*)::int FROM quotes
                WHERE status = 'active'
                  AND expires_at BETWEEN CURRENT_DATE AND CURRENT_DATE + 7) AS orcamentos,
              (SELECT count(*)::int FROM activities
                WHERE kind = 'meeting' AND due_date IS NOT NULL) AS reunioes`,
    )
    expect(linha?.orcamentos).toBeGreaterThan(0)
    expect(linha?.reunioes).toBeGreaterThan(0)
  })

  it('o kardex materializa a variante que a empresa nunca precificou', async () => {
    const [linha] = await na<{
      price_cents: string | null
      stock_qty: string
      balance_after: string
    }>(
      vertz,
      `SELECT pt.price_cents::text, pt.stock_qty::text, m.balance_after::text
         FROM stock_movements m
         JOIN product_tenant pt ON pt.variant_id = m.variant_id
        WHERE pt.price_cents IS NULL`,
    )
    // A linha por empresa nasceu do MOVIMENTO, não da precificação: preço nulo,
    // saldo vindo do movimento. É a decisão do user de 2026-08-18.
    expect(linha?.price_cents).toBeNull()
    // Saldo e kardex não divergem — o `balance_after` é o saldo que ficou.
    expect(linha?.balance_after).toBe(linha?.stock_qty)
  })

  it('alguma variante fica abaixo do mínimo, senão o KPI de estoque crítico nasce zerado', async () => {
    const [linha] = await na<{ n: string }>(
      vertz,
      'SELECT count(*)::text AS n FROM product_tenant WHERE stock_qty < min_stock',
    )
    expect(Number(linha?.n)).toBeGreaterThan(0)
  })
})

describe('as duas empresas não se enxergam', () => {
  it('a VIAHF não vê nenhum documento da VERTZ', async () => {
    const [linha] = await na<{ n: string }>(
      viahf,
      "SELECT count(*)::text AS n FROM quotes WHERE folder_number LIKE 'DEV-ORC-%'",
    )
    expect(Number(linha?.n)).toBe(0)
  })

  it('o MESMO cadastro do grupo tem código próprio em cada empresa', async () => {
    const parceiro = async (empresa: string): Promise<string | undefined> => {
      const [linha] = await na<{ code: string }>(
        empresa,
        `SELECT pt.code FROM partner_tenant pt JOIN partners p ON p.id = pt.partner_id
          WHERE p.document = '12345678000199'`,
      )
      return linha?.code
    }
    expect(await parceiro(vertz)).toBe('CLI-001')
    expect(await parceiro(viahf)).toBe('CLI-100')
  })

  it('o profissional só existe na empresa que o vinculou', async () => {
    const visivel = async (empresa: string): Promise<number> => {
      const [linha] = await na<{ n: string }>(
        empresa,
        `SELECT count(*)::text AS n FROM partner_tenant pt JOIN partners p ON p.id = pt.partner_id
          WHERE p.document = '98765432000155'`,
      )
      return Number(linha?.n)
    }
    expect(await visivel(vertz)).toBe(1)
    expect(await visivel(viahf)).toBe(0)
  })

  /**
   * OS DOIS CAMPOS QUE SÓ UM RELATÓRIO LÊ — e por isso ninguém notava a falta.
   *
   * Medido em 24/08 no par local: dos dez relatórios do contrato, nove
   * respondiam dado e `GET /api/reports/birthdays` respondia **200 com zero
   * linhas**. O handler estava certo; nenhum parceiro da semente tinha
   * `birth_date`, e a coluna nunca fora preenchida desde que a `0029` a criou.
   *
   * Zero linhas com 200 é o pior formato possível para essa falta: não há erro
   * para investigar, e a leitura natural — "o relatório não funciona" — manda
   * procurar defeito em SQL que está correto. O mesmo valia para
   * `products.product_type_id`, que é o `productGroup` dos dois relatórios de
   * estoque: `null` em toda linha enquanto os de venda mostravam o grupo
   * congelado no documento, dando à mesma coluna duas respostas por tela.
   *
   * Não se afirma aqui o dia nem o tipo do cadastro — isso é o `semear-dev.ts`
   * decidindo. Afirma-se que os campos SAEM preenchidos, que é o que os
   * relatórios precisam e o que a ausência silenciou.
   */
  it('a pessoa física da semente tem data de nascimento — é o dado do relatório de aniversariantes', async () => {
    const [linha] = await na<{ n: string }>(
      vertz,
      `SELECT count(*)::text AS n FROM partner_tenant pv JOIN partners pa ON pa.id = pv.partner_id
        WHERE pa.person_type = 'individual' AND pa.birth_date IS NOT NULL`,
    )
    expect(
      Number(linha?.n),
      'sem pessoa física com `birth_date`, `/api/reports/birthdays` responde 200 e lista vazia — ' +
        'que parece handler quebrado e é semente faltando',
    ).toBeGreaterThan(0)
  })

  it('todo produto da semente nasce com tipo, e não todos com o mesmo', async () => {
    // Recorte por `LUM-%` de propósito: `subirBanco` semeia um catálogo PRÓPRIO
    // (`semearCatalogo`, em `apoio/banco.ts`) que não passa por `semear-dev.ts` e
    // não tem tipo. Medir `products` inteira aqui reprovaria por causa do
    // cenário do helper — o caso deve afirmar o que ESTA semeadura produz, e
    // nada além disso.
    const grupos = await na<{ name: string; n: string }>(
      vertz,
      `SELECT cl.name, count(*)::text AS n
         FROM products p JOIN catalog_lookups cl ON cl.id = p.product_type_id
        WHERE cl.kind = 'TIPO_PRODUTO' AND p.code LIKE 'LUM-%'
        GROUP BY cl.name`,
    )
    const total = grupos.reduce((soma, g) => soma + Number(g.n), 0)
    const [semTipo] = await na<{ n: string }>(
      vertz,
      "SELECT count(*)::text AS n FROM products WHERE product_type_id IS NULL AND code LIKE 'LUM-%'",
    )
    expect(Number(semTipo?.n), 'produto sem tipo sai com `productGroup: null` no estoque').toBe(0)
    expect(total).toBeGreaterThan(0)
    // Dois grupos, não um: com todos no mesmo, `?productGroup=` devolveria a
    // lista inteira e o filtro passaria verde sem filtrar coisa nenhuma.
    expect(
      grupos.length,
      'um grupo só torna o filtro `productGroup` indistinguível de não filtrar',
    ).toBeGreaterThan(1)
  })
})

describe('papel da semeadura', () => {
  it('`operator-full` inativo falha alto e não cria vínculo', async () => {
    for (const empresa of [vertz, viahf]) {
      await comEmpresa(banco.dono, empresa, (cliente) =>
        cliente.query('DELETE FROM employee_company WHERE employee_id = $1', [colaborador]),
      )
    }
    await banco.dono.query("UPDATE org_roles SET active = false WHERE slug = 'operator-full'")

    try {
      await expect(semearDesenvolvimento(banco.dono, banco.donoDoControle)).rejects.toThrow(
        'papel operator-full não encontrado para a semeadura',
      )
      for (const empresa of [vertz, viahf]) {
        const [linha] = await na<{ n: string }>(
          empresa,
          'SELECT count(*)::text AS n FROM employee_company WHERE employee_id = $1',
          [colaborador],
        )
        expect(Number(linha?.n)).toBe(0)
      }
    } finally {
      await banco.dono.query("UPDATE org_roles SET active = true WHERE slug = 'operator-full'")
      await semearDesenvolvimento(banco.dono, banco.donoDoControle)
    }
  })
})

function obrigatorio(valor: string | undefined): string {
  if (valor === undefined) throw new Error('semeadura não devolveu a empresa esperada')
  return valor
}
