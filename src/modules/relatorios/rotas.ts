/**
 * `/api/reports/*` — os dez relatórios de gestão, e nada além de LEITURA.
 *
 * O módulo não tem migração de domínio, não tem tabela e não escreve: ele lê o
 * que os outros gravaram e responde a pergunta somada. É por isso que a linha
 * dele na matriz de papéis é `PERMISSAO_RESERVADA` — não há escrita a autorizar,
 * e quem tem vínculo lê tudo da empresa em que tem vínculo.
 *
 * As consultas moram em dois arquivos por assunto, e não num só de 900 linhas:
 * `vendas.ts` soma documento (seis relatórios) e `estoque.ts` olha saldo e
 * cadastro (quatro). O que os dez compartilham — envelope, paginação, período —
 * está em `envelope.ts` e `periodo.ts`.
 */

import type { RouteHandlerMethod } from 'fastify'
import { rotasDeEstoqueDeRelatorio } from './estoque.ts'
import { rotasDeVendasDoRelatorio } from './vendas.ts'

export function rotasDeRelatorios(): Record<string, RouteHandlerMethod> {
  return {
    ...rotasDeVendasDoRelatorio(),
    ...rotasDeEstoqueDeRelatorio(),
  }
}
