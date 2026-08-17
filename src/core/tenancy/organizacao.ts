/**
 * Nível 1 do isolamento: a ORGANIZAÇÃO (o cliente da plataforma).
 *
 * Hoje é uma só, e o desenho aprovado — schema por organização — está adiado
 * conscientemente. Este arquivo existe assim mesmo porque é o **ponto único de
 * roteamento** que a decisão exige desde já: quando a promoção acontecer, quem
 * muda é ele, e nada mais precisa saber que mudou.
 *
 * Por isso a resolução não é uma constante no código. Uma constante seria mais
 * curta hoje e viraria caça ao literal espalhado depois.
 *
 * Falha em voz alta com zero ou com mais de uma linha: banco que já tem duas
 * organizações num schema só é banco que passou por esta função sem passar pela
 * decisão de arquitetura.
 */

import type { Pool } from 'pg'

export type Organizacao = { id: string; code: string; name: string }

let memoria: Organizacao | undefined

export async function resolverOrganizacao(pool: Pool): Promise<Organizacao> {
  if (memoria) return memoria
  const { rows } = await pool.query<Organizacao>(
    'SELECT id, code, name FROM organizations ORDER BY created_at',
  )
  if (rows.length !== 1) {
    throw new Error(
      `Esperava exatamente uma organização neste schema, encontrei ${rows.length}. ` +
        'Nível 1 (schema por organização) está adiado — enquanto estiver, duas ' +
        'organizações no mesmo schema é dado de clientes diferentes lado a lado.',
    )
  }
  memoria = rows[0] as Organizacao
  return memoria
}

/** Só para teste: cada container é um banco novo, e a memória não pode atravessar. */
export function esquecerOrganizacao(): void {
  memoria = undefined
}
