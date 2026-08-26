/**
 * O CATÁLOGO — a lista, num lugar só, de tudo que roda fora do request.
 *
 * Job novo é uma linha aqui. Não há passo de "registrar o job": o runner percorre
 * esta lista, cria a fila, registra o trabalhador e agenda o cron a partir dela.
 * É a mesma forma que `src/core/http/servidor.ts` usa para as rotas — e pela mesma
 * razão: lista que se mantém sozinha em dois lugares deixa de ser lista.
 *
 * **A periodicidade mora AQUI, e não dentro do job.** Um `cron` escondido no
 * módulo obrigaria a abrir N arquivos para responder "o que roda de madrugada?",
 * que é a pergunta que se faz quando o banco fica lento às 3h.
 */

import type { JobAgendado } from '../core/fila/fila.ts'
import { jobDoGiro } from './recalcular-giro.ts'

export const CATALOGO: readonly JobAgendado[] = [
  {
    // A barra separa assunto de ação. **Dois-pontos não serve**: o `pg-boss`
    // recusa nome de fila fora de `[alfanumérico _ - . /]`, e a recusa é um
    // `AssertionError` na PARTIDA do runner — medido ao escrever isto.
    fila: 'estoque/recalcular-giro',
    // Todo dia às 3h (fuso de `FUSO`). Diário porque a entrada da conta é venda do
    // dia, e o mínimo que governa o alerta de ruptura não deveria ficar mais de um
    // expediente atrás do estoque. Às 3h porque a varredura lê a janela inteira de
    // `stock_movements` de cada empresa, e ninguém está vendendo.
    cron: '0 3 * * *',
    descricao: 'recalcula `product_tenant.min_stock` pelo giro de venda da janela',
    executar: jobDoGiro,
  },
]
