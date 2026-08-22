/**
 * O que a auditoria pendura no request.
 *
 * Mora num arquivo próprio, e não em `src/core/http/tipos.ts`, pela mesma razão
 * que o mecanismo mora fora da borda: quem lê a borda tem de conseguir ler a
 * ordem das recusas sem esbarrar em campo de rastro.
 */

import type { Rastro } from './registro.ts'

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * O que os handlers declararam ter escrito. `null` = nada declarado, e o
     * rastro sai todo derivado do caminho — que é o caso da maioria.
     */
    rastros?: Rastro[] | null
    /**
     * O `id` do corpo da resposta, capturado antes da serialização. É de onde
     * sai o `row_id` de uma criação, que o caminho não tem como saber.
     */
    idDaResposta?: string | null
  }
}
