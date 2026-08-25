/**
 * O identificador do pedido — o fio que costura log, cabeçalho e `audit_log`.
 *
 * ## O que estava errado antes
 *
 * Duas coisas, e as duas silenciosas.
 *
 * 1. **O id padrão do Fastify é um contador do processo** (`req-1`, `req-2`, …).
 *    Ele reinicia do 1 a cada `restart: unless-stopped`, então `req-42` de hoje
 *    de manhã e `req-42` de agora são a mesma string para dois pedidos
 *    diferentes. Quem grepar o log de uma semana acha os dois e não tem como
 *    saber qual é qual.
 * 2. **O Fastify confia num cabeçalho do cliente.** `requestIdHeader` vale
 *    `'request-id'` por padrão: chegando esse cabeçalho, o valor dele VIRA o
 *    `req.id`, sem validação de tamanho nem de conteúdo. Qualquer um na
 *    internet podia escolher o identificador com que aparece no nosso log — e
 *    escolher o mesmo de outra pessoa, ou um valor de 8 KB.
 *
 * Daí `requestIdHeader: false` em `servidor.ts`, que desliga a herança do
 * cabeçalho e força este gerador em TODO pedido.
 *
 * ## Por que `cf-ray` é a exceção, e `x-request-id` não é
 *
 * Em produção o pedido entra pelo túnel da Cloudflare, e a Cloudflare **escreve**
 * o `cf-ray` — cliente que mandar o seu tem o valor substituído na borda dela.
 * Então `cf-ray` não é afirmação do cliente sobre si mesmo: é o identificador que
 * a Cloudflare já usa nos logs DELA, e adotá-lo faz o mesmo pedido ter um nome só
 * dos dois lados. `x-request-id`, ao contrário, atravessa o túnel intocado — é o
 * cliente falando, e é justamente o que o item 2 acima descreve.
 *
 * Mesmo o `cf-ray` passa pelo filtro: aceita-se o formato dele (hexadecimal mais
 * sufixo de datacenter) e nada além. Identificador vai para dentro de linha de
 * log e de `payload` de auditoria — o que entra ali tem de ser inerte.
 *
 * A direção da correlação é servidor → cliente, nunca o contrário: quem nomeia o
 * pedido é este arquivo, e o nome volta no cabeçalho `x-request-id` da RESPOSTA,
 * que é o que o front mostra ao operador quando dá erro.
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

/**
 * O formato do `cf-ray`: 16 hexadecimais, hífen e o código do datacenter em
 * letras (ex.: `8f3c2a1b9d4e0007-GRU`). Fechado de propósito — expressão larga
 * ("qualquer coisa até 200 caracteres") aceitaria o que ela deveria barrar.
 */
const FORMATO_CF_RAY = /^[0-9a-f]{16}-[A-Z]{3}$/

/**
 * Nome do pedido. `cf-ray` quando a Cloudflare já nomeou; UUID v4 quando não.
 *
 * O UUID é sorteado, e não sequencial, pelo motivo do item 1: ele sobrevive a
 * reinício, e dois processos da mesma imagem não colidem.
 */
export function identificadorDoPedido(req: IncomingMessage): string {
  const cfRay = req.headers['cf-ray']
  if (typeof cfRay === 'string' && FORMATO_CF_RAY.test(cfRay)) return cfRay
  return randomUUID()
}
