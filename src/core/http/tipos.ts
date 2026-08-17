/**
 * O que este servidor pendura no Fastify.
 *
 * `Session` é o dado da sessão server-side — o cookie carrega só o id opaco.
 * `db` e `empresaAtiva` são postos pela borda (`src/core/http/borda.ts`) e são a
 * única forma de um handler tocar o banco: quem quiser conexão fora dali teria
 * de abrir a sua, e o teste de arquitetura reprova isso.
 */

import type { PoolClient } from 'pg'

declare module 'fastify' {
  interface Session {
    employeeId: string
    organizationId: string
    /** Empresa em que o operador está trabalhando. `null` = nenhum vínculo ainda. */
    activeTenantId: string | null
    mustChangePassword: boolean
    displayName: string | null
  }

  interface FastifyRequest {
    /**
     * Cliente com a transação do request JÁ aberta e a empresa JÁ declarada.
     * `undefined` em rota pública e quando não há empresa ativa.
     */
    db?: PoolClient | undefined
    /** Empresa declarada nesta transação. `null` quando o operador não tem vínculo. */
    empresaAtiva: string | null
  }
}
