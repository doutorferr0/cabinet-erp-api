/**
 * O JOB que recalcula `min_stock` a partir do giro, empresa por empresa.
 *
 * É o item 8 do trilho G12 e o primeiro morador do catálogo da fila. Roda sozinho
 * pelo agendador (`pnpm fila`) e também à mão, para uma rodada avulsa
 * (`pnpm job:giro`) — as duas portas chamam a MESMA função.
 *
 * ## POR QUE UMA TRANSAÇÃO POR EMPRESA
 *
 * Não é estilo: `comEmpresa` é o ponto ÚNICO onde `app.current_tenant` entra na
 * conexão, e ele declara UMA empresa por transação. Uma transação só para o grupo
 * inteiro exigiria redeclarar o GUC no meio de uma ESCRITA — e a única função que
 * redeclara (`emCadaEmpresa`) abre `BEGIN READ ONLY` justamente para não abrir
 * essa porta.
 *
 * O efeito colateral é a garantia que se quer: **a empresa cuja conta falhar
 * desfaz só a dela.** Um `ROLLBACK` global perderia o trabalho já feito nas outras
 * por causa de uma. E como o job é retentado pela fila, a rodada seguinte
 * recalcula tudo de novo sem estragar nada — a conta é função do estado do banco,
 * não um incremento.
 *
 * ## A LISTA DE EMPRESAS VEM DE `tenants`, NÃO DE QUEM TEM POLÍTICA
 *
 * Perguntar antes quais empresas configuraram seria uma leitura a mais para chegar
 * ao mesmo lugar: o `UPDATE … FROM inventory_turnover_policy` não acha linha
 * nenhuma na empresa que não configurou e devolve `aplicada: false` sem tocar em
 * nada. Uma verdade só, e ela mora na consulta — ver `src/modules/estoque/giro.ts`.
 *
 * `tenants` não é tabela por empresa (não tem `tenant_id`), então lê-la fora de
 * `comEmpresa` é o caminho normal, e não uma exceção ao recorte.
 */

import type { Pool } from 'pg'
import type { ResumoDaRodada } from '../core/fila/fila.ts'
import { comEmpresa } from '../core/tenancy/contexto.ts'
import { recalcularMinimoPorGiro } from '../modules/estoque/giro.ts'

export type RodadaDaEmpresa = {
  readonly empresaId: string
  /** `false` quando a empresa não tem política, ou a desligou. */
  readonly aplicada: boolean
  /** Quantas linhas de `product_tenant` mudaram de mínimo. */
  readonly variantes: number
}

export async function rodarRecalculoDoGiro(pool: Pool): Promise<RodadaDaEmpresa[]> {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM tenants ORDER BY id')

  const rodadas: RodadaDaEmpresa[] = []
  for (const { id } of rows) {
    const resultado = await comEmpresa(pool, id, (cliente) => recalcularMinimoPorGiro(cliente))
    rodadas.push({ empresaId: id, ...resultado })
  }
  return rodadas
}

/**
 * A mesma rodada, embrulhada no que a fila sabe ler.
 *
 * **A empresa que NÃO participa também vira linha**, e é de propósito: silêncio
 * aqui é indistinguível de "o job não a viu", e a pergunta que se faz quando um
 * mínimo parece velho é exatamente essa.
 */
export async function jobDoGiro(pool: Pool): Promise<ResumoDaRodada> {
  const rodadas = await rodarRecalculoDoGiro(pool)
  const participantes = rodadas.filter((r) => r.aplicada)
  const variantes = participantes.reduce((soma, r) => soma + r.variantes, 0)

  return {
    linhas: rodadas.map((r) =>
      r.aplicada
        ? `${r.empresaId}: ${r.variantes} variantes`
        : `${r.empresaId}: sem política ativa — não participa`,
    ),
    veredicto:
      `giro recalculado em ${participantes.length} de ${rodadas.length} empresas ` +
      `(${variantes} variantes)`,
  }
}

/**
 * Rodada AVULSA, sem fila: `pnpm job:giro`.
 *
 * Existe por dois motivos que não se resolvem com o agendador. O primeiro é
 * operacional: quem acabou de ligar a política numa empresa não quer esperar a
 * madrugada para ver o efeito. O segundo é de projeto — este arquivo importa a
 * fila só como TIPO, então o recálculo continua rodando num ambiente onde o
 * `pg-boss` não subiu. A fila diz QUANDO; ela não é condição para o QUÊ.
 */
async function principal(): Promise<void> {
  const { Pool } = await import('pg')
  const { urlDoBanco } = await import('../core/db/ambiente.ts')
  const pool = new Pool({ connectionString: urlDoBanco('runtime') })
  try {
    const resumo = await jobDoGiro(pool)
    for (const linha of resumo.linhas) console.log(`· ${linha}`)
    console.log(`✓ ${resumo.veredicto}`)
  } finally {
    await pool.end()
  }
}

// Só executa quando chamado como programa. Importado por teste, o módulo não abre
// conexão nenhuma — o processo de teste traz o próprio pool, apontado para o
// container dele.
if (process.argv[1]?.endsWith('recalcular-giro.ts')) {
  await principal()
}
