/**
 * A busca da regra fiscal: NCM × operação × CFOP × consumidor final × UF.
 *
 * A chave é a que a tela do legado usa (`topicos/transcricaosoftlux.md` §6.5,
 * grade "Busca automática dos Impostos da NFe vinculada ao NCM"), e a busca é
 * EXATA — não há coringa, não há precedência, não há "a regra mais específica
 * vence". Isso é escolha, não simplificação preguiçosa: precedência fiscal é
 * decisão de contador, e uma ordem inventada aqui responderia com uma alíquota
 * errada de cara séria. Enquanto não houver quem decida, casa ou não casa.
 *
 * Nenhuma consulta escreve `WHERE tenant_id`: `tax_rules` está sob `FORCE ROW
 * LEVEL SECURITY` e quem recorta é a política, sobre a empresa que a borda
 * declarou na transação deste request.
 */

import type { PoolClient } from 'pg'
import type { RegraFiscal } from './calculo.ts'

/** O que identifica uma operação, do lado de quem pergunta. */
export type ChaveDaRegra = {
  ncm: string
  operationId: string
  cfop: string
  finalConsumer: boolean
  uf: string
  /** Data da operação, `YYYY-MM-DD`. É ela que escolhe entre as vigências. */
  em: string
}

/**
 * As colunas de alíquota, e mais o `id` — que sai junto de propósito.
 *
 * Sem o `id`, um documento recalculado meses depois não tem como dizer QUAL
 * linha produziu aquele número, e a regra pode ter sido desativada no meio. O
 * cálculo é derivado; a procedência dele não pode ser.
 */
export type RegraResolvida = RegraFiscal & {
  id: string
  icmsCst: string | null
  ipiCst: string | null
  ibsCst: string | null
  cbsCst: string | null
}

const COLUNAS = `id,
       icms_cst, icms_rate, icms_base_reduction, icms_st_mva, icms_st_rate,
       ipi_cst, ipi_rate, pis_rate, cofins_rate,
       ibs_cst, ibs_rate, ibs_base_reduction,
       cbs_cst, cbs_rate, cbs_base_reduction`

/**
 * A regra vigente para a chave, ou `null` quando não há.
 *
 * **`null` não é erro aqui, e quem chama decide o que fazer com ele.** É o caso
 * do produto recém-cadastrado, cujo NCM ainda não tem linha — e devolver zero
 * imposto seria pior que devolver nada: um documento sairia com imposto zerado,
 * plausível e errado, sem ninguém acusar. Zero é uma resposta fiscal legítima
 * (isenção), e por isso não pode ser também o valor de "não sei".
 *
 * A vigência é fechada nos dois lados: `valid_from <= em` e (`valid_to` nulo ou
 * `>= em`). O índice único garante uma linha ativa por chave e `valid_from`, mas
 * NÃO impede duas vigências ativas que se sobreponham no tempo — daí o `LIMIT 1`
 * com a mais recente primeiro. Sobreposição é dado inconsistente, e a mais
 * recente é a leitura menos surpreendente enquanto não houver contador para
 * dizer como o cadastro deve impedi-la.
 */
export async function resolverRegra(
  cliente: PoolClient,
  chave: ChaveDaRegra,
): Promise<RegraResolvida | null> {
  const { rows } = await cliente.query(
    `SELECT ${COLUNAS}
       FROM tax_rules
      WHERE active
        AND ncm = $1
        AND operation_id = $2
        AND cfop = $3
        AND final_consumer = $4
        AND uf = $5
        AND valid_from <= $6::date
        AND (valid_to IS NULL OR valid_to >= $6::date)
      ORDER BY valid_from DESC
      LIMIT 1`,
    [chave.ncm, chave.operationId, chave.cfop, chave.finalConsumer, chave.uf, chave.em],
  )

  const linha = rows[0]
  return linha ? daLinha(linha) : null
}

/**
 * O `pg` devolve `integer` como `number` e `uuid`/`varchar` como string, então a
 * conversão é só de forma — de `snake_case` do banco para o `camelCase` que o
 * cálculo espera. Nulo passa como nulo: `calcularImpostosDoItem` trata nulo e
 * zero igual na conta, e a diferença entre "não fala disso" e "diz que é
 * isento" existe para o relatório, não para a aritmética.
 */
function daLinha(linha: Record<string, unknown>): RegraResolvida {
  return {
    id: linha.id as string,
    icmsCst: (linha.icms_cst as string | null) ?? null,
    icmsRate: linha.icms_rate as number | null,
    icmsBaseReduction: linha.icms_base_reduction as number | null,
    icmsStMva: linha.icms_st_mva as number | null,
    icmsStRate: linha.icms_st_rate as number | null,
    ipiCst: (linha.ipi_cst as string | null) ?? null,
    ipiRate: linha.ipi_rate as number | null,
    pisRate: linha.pis_rate as number | null,
    cofinsRate: linha.cofins_rate as number | null,
    ibsCst: (linha.ibs_cst as string | null) ?? null,
    ibsRate: linha.ibs_rate as number | null,
    ibsBaseReduction: linha.ibs_base_reduction as number | null,
    cbsCst: (linha.cbs_cst as string | null) ?? null,
    cbsRate: linha.cbs_rate as number | null,
    cbsBaseReduction: linha.cbs_base_reduction as number | null,
  }
}
