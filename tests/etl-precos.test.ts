/**
 * A FASE 3 DO ETL — os perfis de custo e os índices de venda do Softlux.
 *
 * As duas fases anteriores têm bateria própria fora do vitest
 * (`scripts/etl/autoteste.ts`, `autoteste-negocio.ts`), e **nenhuma delas roda no
 * CI**: o job `testes` chama `pnpm test`, que é vitest, e o `.github/workflows`
 * não tem passo que invoque aqueles dois arquivos. Guarda que ninguém executa é
 * guarda que envelhece verde. Esta fase mora aqui por isso.
 *
 * São três coisas provadas, e a primeira é a que protege as outras duas:
 *
 * 1. **O mapa é a transcrição do CONTRATO.** As 17 colunas de `Custo` que
 *    `mapa-precos.ts` traduz saem das descrições de `CostProfileDto` — o front é
 *    dono do contrato e o renomeia quando quiser. Se `ipiPercent` deixar de citar
 *    `Cus_IPI`, ou se um campo novo passar a citar uma coluna que o mapa não lê,
 *    isto fica vermelho NOMEANDO o campo. Sem esta sonda, a carga passaria a
 *    gravar no lugar errado sem que nada reprovasse.
 * 2. **A conversão de escala não passa por float.** `65,5100` tem de virar
 *    `655100` exato — e `parseFloat('65.51') * 10000` dá `655099.9999999999`.
 * 3. **A carga é idempotente, recorta por empresa e não escolhe no empate.** Com
 *    banco de verdade, porque é o `FORCE ROW LEVEL SECURITY` das duas tabelas e a
 *    ausência de `UNIQUE` em `partner_tenant.code` que decidem o resultado.
 *
 * A fonte real (`docs/legado/config/`) vive no repositório do FRONT e pode não
 * estar na máquina — os casos que dependem dela se declaram pulados em vez de
 * reprovar, e os que não dependem usam dump fabricado aqui dentro.
 */

import { existsSync, readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { acharLegado } from '../scripts/etl/fonte.ts'
import type { DumpDePrecos } from '../scripts/etl/legado-precos.ts'
import { ehVerdadeiro, escalar, lerPrecosDoLegado } from '../scripts/etl/legado-precos.ts'
import { CAMPOS_DO_PERFIL, traduzirPrecos } from '../scripts/etl/mapa-precos.ts'
import { gerarSqlDePrecos } from '../scripts/etl/sql-precos.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const CONTRATO = 'contracts/openapi-v1.json'

/** O legado está nesta máquina? A fonte é do outro repositório. */
function legadoDisponivel(): string | null {
  try {
    const base = acharLegado()
    return existsSync(`${base}/config/custo.csv`) ? base : null
  } catch {
    return null
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. o mapa contra o contrato
// ─────────────────────────────────────────────────────────────────────────────

type Schema = { properties?: Record<string, { description?: string }> }

function colunasQueOContratoNomeia(): Map<string, string> {
  const doc = JSON.parse(readFileSync(CONTRATO, 'utf8')) as {
    components?: { schemas?: Record<string, Schema> }
  }
  const dto = doc.components?.schemas?.CostProfileDto
  if (dto?.properties === undefined) throw new Error('CostProfileDto sumiu do contrato.')

  const porColuna = new Map<string, string>()
  for (const [campo, def] of Object.entries(dto.properties)) {
    const achado = /`(Cus_[A-Za-z0-9]+)`/.exec(def.description ?? '')
    if (achado?.[1] !== undefined) porColuna.set(achado[1], campo)
  }
  return porColuna
}

describe('o mapa é a transcrição do contrato, não uma decisão deste ETL', () => {
  it('toda coluna `Cus_*` que o contrato nomeia tem linha no mapa', () => {
    const doContrato = colunasQueOContratoNomeia()
    // `Cus_Nome` e `Cus_situacao` viram `name` e `active`, que a carga escreve
    // fora do mapa (são a identidade da linha, não um percentual dela).
    const fora = [...doContrato.keys()].filter(
      (c) => !CAMPOS_DO_PERFIL.has(c) && !['Cus_Nome', 'Cus_situacao'].includes(c),
    )
    expect(
      fora,
      `O contrato passou a nomear ${fora.join(', ')} e o mapa não traduz. ` +
        'Ou a coluna entra em CAMPOS_DO_PERFIL, ou o campo nasce sem fonte no legado.',
    ).toEqual([])
  })

  /**
   * As três colunas que o contrato NÃO nomeia, e por que elas continuam no mapa.
   *
   * `discount2Percent` diz "Segundo desconto, aplicado sobre o que **sobrou** do
   * primeiro"; o terceiro e o quarto seguem a mesma frase. A coluna sai da
   * numeração de `Cus_desconto1`, que o contrato nomeia, e da proc do legado, que
   * declara `@Cus_desconto1..4` na ordem. Lista fechada e curta de propósito: uma
   * quarta entrada aqui seria o mapa voltando a decidir por conta própria.
   */
  const SEM_CITACAO_NO_CONTRATO = ['Cus_desconto2', 'Cus_desconto3', 'Cus_desconto4']

  it('toda coluna do mapa continua nomeada pelo contrato, no MESMO campo', () => {
    const doContrato = colunasQueOContratoNomeia()
    const divergentes: string[] = []
    for (const [coluna, campo] of CAMPOS_DO_PERFIL) {
      const noContrato = doContrato.get(coluna)
      if (noContrato === undefined) {
        if (!SEM_CITACAO_NO_CONTRATO.includes(coluna)) {
          divergentes.push(`${coluna}: o contrato não a cita mais`)
        }
        continue
      }
      // `discount1_percent` ↔ `discount1Percent`: a grafia difere, o campo não.
      const emCamelo = noContrato.replace(/([A-Z])/g, '_$1').toLowerCase()
      if (emCamelo !== campo.destino) {
        divergentes.push(`${coluna}: contrato diz ${noContrato}, o mapa grava ${campo.destino}`)
      }
    }
    expect(divergentes, divergentes.join(' · ')).toEqual([])
  })

  it('a lista das três não-citadas não envelhece: se o contrato citar, ela some', () => {
    // Sem esta guarda, `SEM_CITACAO_NO_CONTRATO` continuaria isentando colunas que
    // o contrato passou a nomear — e a sonda de cima deixaria de comparar
    // justamente onde passaria a haver o que comparar.
    const doContrato = colunasQueOContratoNomeia()
    const jaCitadas = SEM_CITACAO_NO_CONTRATO.filter((c) => doContrato.has(c))
    expect(
      jaCitadas,
      `${jaCitadas.join(', ')} agora tem citação no contrato — tire da lista para a comparação valer.`,
    ).toEqual([])
  })

  it('as colunas do mapa existem mesmo em `custo.csv`', () => {
    const base = legadoDisponivel()
    if (base === null) return
    const dump = lerPrecosDoLegado(base)
    const primeiro = dump.perfis[0]
    expect(primeiro).toBeDefined()
    const ausentes = [...CAMPOS_DO_PERFIL.keys()].filter((c) => !(c in (primeiro?.colunas ?? {})))
    expect(ausentes, `colunas que o mapa lê e o dump não tem: ${ausentes.join(', ')}`).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. a escala
// ─────────────────────────────────────────────────────────────────────────────

describe('a escala de 4 casas é convertida por texto, não por float', () => {
  it('`21,7400` vira 217400 — um dos 178 valores em que o float escorrega', () => {
    expect(escalar('21,7400', 'Cus_desconto1')).toBe(217_400)
    // Medido nos 2.128 valores decimais distintos de `custo.csv` +
    // `indice_preco.csv`: 178 divergem de `parseFloat(v) * 10000`. Neste, o float
    // fica ABAIXO do inteiro — e todo truncamento (`Math.trunc`, `| 0`,
    // `BigInt()`) perde uma unidade. `Math.round` salvaria os 178 hoje, o que é
    // pior do que não salvar: faria a correção parecer desnecessária até o dia em
    // que a diferença passasse de meio.
    expect(Number.parseFloat('21.74') * 10_000).toBeLessThan(217_400)
    expect(Math.trunc(Number.parseFloat('21.74') * 10_000)).toBe(217_399)
  })

  it('`65,5100` vira 655100 exato', () => {
    expect(escalar('65,5100', 'Cus_desconto1')).toBe(655_100)
  })

  it('9,75% vira 97500, como o teste de ouro do G9 já registrava', () => {
    expect(escalar('9,7500', 'Cus_IPI')).toBe(97_500)
  })

  it('fração mais curta é completada, e o inteiro puro também vale', () => {
    expect(escalar('10', 'x')).toBe(100_000)
    expect(escalar('2,5', 'x')).toBe(25_000)
    expect(escalar('0,0000', 'x')).toBe(0)
  })

  it('vazio é `null`, e não zero — as duas coisas são diferentes no banco', () => {
    expect(escalar('', 'x')).toBeNull()
    expect(escalar('   ', 'x')).toBeNull()
  })

  it('ponto para, porque milhar e decimal produziriam inteiros plausíveis', () => {
    expect(() => escalar('1.234', 'x')).toThrow(/ponto/)
  })

  it('dígito significativo além da 4ª casa para, em vez de ser truncado', () => {
    expect(() => escalar('0,00005', 'x')).toThrow(/4ª casa/)
    // Zero à direita não é dígito significativo — este passa.
    expect(escalar('1,50000', 'x')).toBe(15_000)
  })

  it('`Cus_FreteemCompra` vazio é falso, como o `DEFAULT` da coluna', () => {
    expect(ehVerdadeiro('True')).toBe(true)
    expect(ehVerdadeiro('False')).toBe(false)
    expect(ehVerdadeiro('')).toBe(false)
    expect(ehVerdadeiro(undefined)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. o que a tradução se recusa a decidir
// ─────────────────────────────────────────────────────────────────────────────

/** Um dump mínimo, fabricado — nenhum dado real precisa estar nesta máquina. */
function dumpDeMentira(): DumpDePrecos {
  const colunas = (extra: Record<string, string> = {}) => ({
    Cus_desconto1: '0,0000',
    Cus_IPI: '0,0000',
    Cus_FreteemCompra: 'False',
    ...extra,
  })
  return {
    perfis: [
      {
        codigo: '1',
        fornecedor: '10',
        nome: 'PADRAO',
        ativo: true,
        colunas: colunas({ Cus_IPI: '9,7500' }),
      },
      { codigo: '2', fornecedor: '20', nome: 'A', ativo: true, colunas: colunas() },
      { codigo: '3', fornecedor: '20', nome: 'B', ativo: true, colunas: colunas() },
      { codigo: '4', fornecedor: '30', nome: '', ativo: true, colunas: colunas() },
    ],
    indices: [
      { fornecedor: '10', perfil: '1', descricao: 'PADRAO', indice: '2,5600', ativo: true },
      { fornecedor: '20', perfil: '2', descricao: 'A', indice: '3,0000', ativo: true },
      { fornecedor: '20', perfil: '3', descricao: 'B', indice: '4,0000', ativo: true },
    ],
  }
}

describe('a tradução recusa em voz alta o que seria uma decisão inventada', () => {
  it('fornecedor com dois índices não recebe nenhum, e sai nomeado', () => {
    const t = traduzirPrecos(dumpDeMentira())
    expect(t.indices.map((i) => i.fornecedor)).toEqual(['10'])
    expect(t.fornecedoresComVariosIndices).toEqual([{ fornecedor: '20', tabelas: ['A', 'B'] }])
    // Os dois índices perdidos aparecem individualmente — a lista é o inventário
    // de que a decisão de modelo precisa, não um contador.
    expect(t.recusas.filter((r) => r.referencia === 'for_codigo 20')).toHaveLength(2)
  })

  it('perfil sem `Cus_Nome` não entra: o nome é metade da chave única', () => {
    const t = traduzirPrecos(dumpDeMentira())
    expect(t.perfis.map((p) => p.codigo)).toEqual(['1', '2', '3'])
    expect(t.recusas.some((r) => r.referencia === 'Cus_codigo 4' && /branco/.test(r.motivo))).toBe(
      true,
    )
  })

  it('`Cus_codigo` repetido não resolve índice — penduraria na cascata errada', () => {
    const dump = dumpDeMentira()
    const perfis = [
      ...dump.perfis,
      {
        codigo: '1',
        fornecedor: '40',
        nome: 'HOMONIMO',
        ativo: true,
        colunas: { Cus_IPI: '1,0000' },
      },
    ]
    const t = traduzirPrecos({ perfis, indices: dump.indices })
    expect(t.indices).toHaveLength(0)
    expect(t.recusas.some((r) => /nomeia mais de um perfil/.test(r.motivo))).toBe(true)
  })

  it('índice cujo perfil foi recusado não entra com `cost_profile_id` nulo', () => {
    // Nulo ali é um caso REAL da fonte — "fornecedor sem deduções". Se o índice
    // órfão entrasse assim, as duas afirmações ficariam indistinguíveis no banco.
    const t = traduzirPrecos({
      perfis: [{ codigo: '9', fornecedor: '50', nome: '', ativo: true, colunas: {} }],
      indices: [{ fornecedor: '50', perfil: '9', descricao: 'X', indice: '2,0000', ativo: true }],
    })
    expect(t.indices).toHaveLength(0)
    expect(t.recusas.some((r) => /não entrou/.test(r.motivo))).toBe(true)
  })

  it('percentual fora de 0..100 é recusado antes de o CHECK do banco reprovar', () => {
    const t = traduzirPrecos({
      perfis: [
        { codigo: '1', fornecedor: '1', nome: 'X', ativo: true, colunas: { Cus_IPI: '120,0000' } },
      ],
      indices: [],
    })
    expect(t.perfis).toHaveLength(0)
    expect(t.recusas[0]?.motivo).toMatch(/fora de 0\.\.100%/)
  })

  it('índice zero ou negativo não entra — zeraria o preço do fornecedor inteiro', () => {
    const perfis = [{ codigo: '1', fornecedor: '1', nome: 'X', ativo: true, colunas: {} }]
    const t = traduzirPrecos({
      perfis,
      indices: [{ fornecedor: '1', perfil: '1', descricao: 'X', indice: '0,0000', ativo: true }],
    })
    expect(t.indices).toHaveLength(0)
    expect(t.recusas.some((r) => /não é positivo/.test(r.motivo))).toBe(true)
  })

  it('as colunas sem destino continuam contadas — zero seria o mapa parando de medir', () => {
    const base = legadoDisponivel()
    if (base === null) return
    const t = traduzirPrecos(lerPrecosDoLegado(base))
    expect(t.colunasSemDestino.length).toBeGreaterThan(0)
    expect(t.colunasSemDestino).toContain('Cus_TributacaoICMS')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. a carga, contra banco de verdade
// ─────────────────────────────────────────────────────────────────────────────

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/** Dá ao parceiro do cenário o código do legado e o papel de fornecedor. */
async function prepararFornecedor(empresa: string, parceiro: string, code: string): Promise<void> {
  await banco.dono.query('UPDATE partners SET is_supplier = true WHERE id = $1', [parceiro])
  await comEmpresa(banco.dono, empresa, async (cliente) => {
    await cliente.query(
      'UPDATE partner_tenant SET code = $3 WHERE tenant_id = $1 AND partner_id = $2',
      [empresa, parceiro, code],
    )
  })
}

async function contar(empresa: string, tabela: string): Promise<number> {
  return await comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ n: string }>(`SELECT count(*) AS n FROM ${tabela}`)
    return Number(rows[0]?.n ?? '0')
  })
}

function sqlDe(dump: DumpDePrecos, empresa: string, prefixo = ''): string {
  const t = traduzirPrecos(dump)
  return gerarSqlDePrecos(t.perfis, t.indices, {
    empresa,
    fonte: 'teste',
    prefixo,
    perfisNaFonte: dump.perfis.length,
    indicesNaFonte: dump.indices.length,
    perfis: t.perfis.length,
    indices: t.indices.length,
    recusas: t.recusas.length,
    fornecedoresAmbiguos: t.fornecedoresComVariosIndices.length,
  })
}

describe('a carga contra o banco', () => {
  it('grava o perfil e o índice do fornecedor que existe, com a escala do contrato', async () => {
    const { abacaxi, codigoAbacaxi, parceiroAbacaxi } = banco.cenario
    await prepararFornecedor(abacaxi, parceiroAbacaxi, '10')

    await banco.dono.query(sqlDe(dumpDeMentira(), codigoAbacaxi))

    const gravado = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      const { rows } = await cliente.query<{
        name: string
        ipi_percent: number
        index_value: number | null
        freight_in_purchase: boolean
      }>(
        `SELECT c.name, c.ipi_percent, c.freight_in_purchase, pi.index_value
           FROM cost_profiles c
           LEFT JOIN price_indexes pi ON pi.cost_profile_id = c.id AND pi.tenant_id = c.tenant_id
          WHERE c.name = 'PADRAO'`,
      )
      return rows[0]
    })

    expect(gravado?.ipi_percent).toBe(97_500)
    expect(gravado?.index_value).toBe(25_600)
    expect(gravado?.freight_in_purchase).toBe(false)
  })

  it('rodar de novo não duplica — a carga é ADITIVA', async () => {
    const { abacaxi, codigoAbacaxi } = banco.cenario
    const antesPerfis = await contar(abacaxi, 'cost_profiles')
    const antesIndices = await contar(abacaxi, 'price_indexes')

    await banco.dono.query(sqlDe(dumpDeMentira(), codigoAbacaxi))

    expect(await contar(abacaxi, 'cost_profiles')).toBe(antesPerfis)
    expect(await contar(abacaxi, 'price_indexes')).toBe(antesIndices)
  })

  it('perfil cujo fornecedor não está no banco grava ZERO linhas, sem erro', async () => {
    // É o desenho — o ETL não cria fornecedor. O que não pode é passar por
    // gravado: quem conta é a conferência do `--aplicar`, e é ela que este caso
    // justifica.
    const { abacaxi, codigoAbacaxi } = banco.cenario
    const dump = dumpDeMentira()
    const dumpDeOutro = {
      perfis: [
        {
          codigo: '77',
          fornecedor: '999',
          nome: 'FANTASMA',
          ativo: true,
          colunas: dump.perfis[0]?.colunas ?? {},
        },
      ],
      indices: [],
    }

    await banco.dono.query(sqlDe(dumpDeOutro, codigoAbacaxi))

    const achado = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      const { rowCount } = await cliente.query(
        "SELECT 1 FROM cost_profiles WHERE name = 'FANTASMA'",
      )
      return rowCount
    })
    expect(achado).toBe(0)
  })

  it('código que casa com DOIS fornecedores não escolhe: grava zero', async () => {
    // `partner_tenant` tem PK `(tenant_id, partner_id)` e só um ÍNDICE em `code`
    // — dois parceiros da mesma empresa podem ter o mesmo código do legado, e no
    // Softlux os códigos são por tabela (cliente 26 ≠ fornecedor 26). Escolher um
    // penduraria a negociação no cadastro errado.
    const { abacaxi, codigoAbacaxi } = banco.cenario
    const { rows } = await banco.dono.query<{ id: string }>(
      "INSERT INTO partners (legal_name, is_supplier) VALUES ('SÓSIA', true) RETURNING id",
    )
    const sosia = rows[0]?.id
    expect(sosia).toBeDefined()
    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await cliente.query(
        'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
        [abacaxi, sosia, '10'],
      )
    })

    const dump: DumpDePrecos = {
      perfis: [{ codigo: '5', fornecedor: '10', nome: 'AMBIGUO', ativo: true, colunas: {} }],
      indices: [],
    }
    await banco.dono.query(sqlDe(dump, codigoAbacaxi))

    const quantos = await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      const { rowCount } = await cliente.query("SELECT 1 FROM cost_profiles WHERE name = 'AMBIGUO'")
      return rowCount
    })
    expect(quantos).toBe(0)
    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await cliente.query('DELETE FROM partner_tenant WHERE tenant_id = $1 AND partner_id = $2', [
        abacaxi,
        sosia,
      ])
    })
    await banco.dono.query('DELETE FROM partners WHERE id = $1', [sosia])
  })

  it('a carga da empresa A não aparece na empresa B', async () => {
    const { uva } = banco.cenario
    const naUva = await comEmpresa(banco.dono, uva, async (cliente) => {
      const { rowCount } = await cliente.query("SELECT 1 FROM cost_profiles WHERE name = 'PADRAO'")
      return rowCount
    })
    expect(naUva).toBe(0)
  })

  it('o `--prefixo-fornecedor` muda o código procurado, e sem ele nada casa', async () => {
    const { abacaxi, codigoAbacaxi, parceiroUva } = banco.cenario
    // `parceiroUva` é cadastro da ORGANIZAÇÃO — o vínculo é que é por empresa,
    // então dar a ele um vínculo na abacaxi é legítimo e é o que o caso precisa.
    // Um segundo fornecedor, na abacaxi, sob o code `FOR-70`.
    await banco.dono.query('UPDATE partners SET is_supplier = true WHERE id = $1', [parceiroUva])
    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await cliente.query(
        'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
        [abacaxi, parceiroUva, 'FOR-70'],
      )
    })

    const dump: DumpDePrecos = {
      perfis: [{ codigo: '8', fornecedor: '70', nome: 'COM PREFIXO', ativo: true, colunas: {} }],
      indices: [],
    }

    await banco.dono.query(sqlDe(dump, codigoAbacaxi))
    expect(await existe(abacaxi, 'COM PREFIXO')).toBe(0)

    await banco.dono.query(sqlDe(dump, codigoAbacaxi, 'FOR-'))
    expect(await existe(abacaxi, 'COM PREFIXO')).toBe(1)
  })
})

async function existe(empresa: string, nome: string): Promise<number> {
  return await comEmpresa(banco.dono, empresa, async (cliente) => {
    const { rowCount } = await cliente.query('SELECT 1 FROM cost_profiles WHERE name = $1', [nome])
    return rowCount ?? 0
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. a fonte real, quando ela está por perto
// ─────────────────────────────────────────────────────────────────────────────

describe('contra os 385 perfis e os 376 índices reais', () => {
  it('a fonte inteira atravessa a tradução, e o que fica de fora é nomeado', () => {
    const base = legadoDisponivel()
    if (base === null) return
    const dump = lerPrecosDoLegado(base)
    expect(dump.perfis).toHaveLength(385)
    expect(dump.indices).toHaveLength(376)

    const t = traduzirPrecos(dump)
    // 384: o único de fora é o `Cus_codigo` 0 do fornecedor 26, sem nome.
    expect(t.perfis).toHaveLength(384)
    // 132 dos 216 fornecedores têm um índice só; os outros 84 concentram 244.
    expect(t.indices).toHaveLength(132)
    expect(t.fornecedoresComVariosIndices).toHaveLength(84)

    // Toda linha da fonte ou entrou, ou tem recusa com motivo. Nenhuma some.
    const perdidas = dump.perfis.length + dump.indices.length - t.perfis.length - t.indices.length
    expect(t.recusas).toHaveLength(perdidas)
  })

  it('nenhum valor real estoura a faixa que o CHECK do banco cobra', () => {
    const base = legadoDisponivel()
    if (base === null) return
    const t = traduzirPrecos(lerPrecosDoLegado(base))
    for (const perfil of t.perfis) {
      for (const [coluna, valor] of perfil.valores) {
        if (typeof valor !== 'number') continue
        expect(valor, `${perfil.nome}.${coluna}`).toBeGreaterThanOrEqual(0)
        expect(valor, `${perfil.nome}.${coluna}`).toBeLessThanOrEqual(1_000_000)
      }
    }
  })
})
