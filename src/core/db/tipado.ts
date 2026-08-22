/**
 * O Drizzle entra como CAMADA DE CONSULTA, e nada mais.
 *
 * Quem abre conexão, abre transação, declara `app.current_tenant` e confere
 * sessão/empresa/vínculo/papel continua sendo a borda (`src/core/http/borda.ts`)
 * mais o ponto único (`src/core/tenancy/contexto.ts`). Este helper só embrulha o
 * `PoolClient` que a borda JÁ recortou, para que a consulta tenha tipo estático.
 *
 * **Por que embrulhar o cliente e nunca um `Pool`:** o RLS deste repo depende de
 * `set_config('app.current_tenant', $1, true)` — `is_local = true`, valendo até o
 * fim da TRANSAÇÃO. Um `drizzle(pool)` pediria uma conexão nova a cada consulta,
 * e essa conexão não estaria dentro da transação da borda: sem o GUC declarado, a
 * política não casa e a leitura volta VAZIA. O sintoma seria "sumiu tudo", em
 * produção, num caminho que passou em todo teste feito com um tenant só. Por isso
 * `tests/drizzle.test.ts` reprova qualquer `drizzle(` fora deste arquivo, e
 * reprova este arquivo se ele passar a conhecer `Pool`.
 *
 * Uso, dentro de um handler:
 *
 *   const banco = bancoTipado(req.db)
 *   const linhas = await banco.select().from(esquema.product_tenant)
 *
 * `WHERE tenant_id = ...` continua desnecessário: quem recorta é a política, não
 * o autor da consulta. O ganho aqui é tipo de coluna, não segurança — e essa
 * distinção é o motivo de a adoção ser incremental, e não uma reescrita.
 *
 * A API relacional (`banco.query.x.findMany`) fica sem relações de propósito: o
 * `relations.ts` do gerador não é aproveitado (ver `puxar-schema.ts`). Junção se
 * escreve explícita, que é o que o SQL cru daqui já faz.
 */

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import * as esquema from './schema.gerado.ts'

export type BancoTipado = NodePgDatabase<typeof esquema>

/** Embrulha o cliente da transação já aberta e já recortada pela borda. */
export function bancoTipado(cliente: PoolClient): BancoTipado {
  return drizzle(cliente, { schema: esquema })
}

export { esquema }
