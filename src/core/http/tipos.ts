/**
 * O que este servidor pendura no Fastify.
 *
 * `Session` é o dado da sessão server-side — o cookie carrega só o id opaco.
 * `db` e `empresaAtiva` são postos pela borda (`src/core/http/borda.ts`) e são a
 * única forma de um handler tocar o banco: quem quiser conexão fora dali teria
 * de abrir a sua, e o teste de arquitetura reprova isso.
 */

import type { Pool, PoolClient } from 'pg'
import type { Poder } from '../auth/permissoes.ts'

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
    /**
     * O pool do banco de CONTROLE — credencial, sessão e registry.
     *
     * Presente em todo request, inclusive nos públicos: ele não depende de
     * empresa nem de organização, é um só na instalação. Existe porque **criar e
     * alterar pessoa escreve nos dois bancos**: a ficha aqui, a credencial lá
     * (ver `src/modules/pessoas/rotas.ts`).
     *
     * Repare no que ele NÃO é: caminho para um handler alcançar o banco de
     * PRODUTO de outra organização. O controle não guarda dado de negócio, e
     * `org_databases` é somente-leitura para o papel de runtime — um handler que
     * pudesse reescrever o registry poderia reapontar o servidor para o banco de
     * outro cliente.
     */
    controle: Pool
    /** Empresa declarada nesta transação. `null` quando o operador não tem vínculo. */
    empresaAtiva: string | null
    /**
     * O que esta pessoa pode fazer NESTA empresa, lido do banco pela borda,
     * dentro da transação já recortada — nunca do cookie, que guarda id e nunca
     * poder.
     *
     * Está aqui porque as permissões FINAS (`PERMISSOES_FINAS`) dependem do
     * CORPO, e corpo a borda não olha: ela decide o acesso à família de caminho e
     * entrega o poder já resolvido para quem precisa perguntar de novo, mais
     * fundo. O handler que quiser reler o papel do banco estaria pagando a
     * consulta duas vezes e, pior, abrindo a chance de ler diferente.
     *
     * `null` fora do domínio e quando não há empresa ativa — os mesmos casos em
     * que `db` é `undefined`.
     */
    poder: Poder | null
  }
}
