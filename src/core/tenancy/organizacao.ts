/**
 * Nível 1 do isolamento: a ORGANIZAÇÃO (o cliente da plataforma).
 *
 * Desde 2026-08-26 ela é um BANCO dedicado, não uma linha num banco
 * compartilhado. Quem escolhe o banco é `roteador.ts`; este arquivo responde a
 * outra pergunta, mais estreita e mais importante: **de quem é o banco que eu
 * acabei de abrir?**
 *
 * A resposta vem do próprio banco do produto, que continua guardando a sua
 * `organizations` com UMA linha. Ela deixou de ser o registro do grupo (isso
 * agora é o controle) e virou a assinatura do banco — o que permite ao roteador
 * conferir o destino em vez de confiar nele.
 *
 * ## A memória de módulo saiu, e a razão é a mudança inteira
 *
 * Até aqui havia um `let memoria` guardando a organização resolvida, e ele era
 * correto enquanto existia UMA. Com N bancos ele passa a ser o defeito mais caro
 * possível: a primeira resolução venceria, e o pool da organização B receberia a
 * identidade da A — dado de um cliente respondendo com o nome de outro. O cache
 * agora é POR POOL, e um pool é de um banco só.
 */

import type { Pool } from 'pg'

export type Organizacao = { id: string; code: string; name: string }

const memoria = new WeakMap<Pool, Organizacao>()

/**
 * Quem é a organização deste banco de produto.
 *
 * Falha em voz alta com zero ou com mais de uma linha: banco de produto com duas
 * organizações é banco que passou por esta função sem passar pela decisão de
 * arquitetura — e, agora que o recorte de nível 1 é a CONEXÃO, seria também um
 * banco onde nada separa os dois clientes.
 */
export async function resolverOrganizacao(pool: Pool): Promise<Organizacao> {
  const lembrada = memoria.get(pool)
  if (lembrada) return lembrada

  const { rows } = await pool.query<Organizacao>(
    'SELECT id, code, name FROM organizations ORDER BY created_at',
  )
  if (rows.length !== 1) {
    throw new Error(
      `Esperava exatamente uma organização neste banco, encontrei ${rows.length}. ` +
        'O nível 1 é um banco dedicado por organização: duas linhas aqui são dados ' +
        'de clientes diferentes lado a lado, sem nada os separando.',
    )
  }
  const organizacao = rows[0] as Organizacao
  memoria.set(pool, organizacao)
  return organizacao
}

// Não há `esquecerOrganizacao()` aqui, e a ausência é a mudança: a memória de
// módulo que exigia esse ritual saiu junto com a organização única. Um cache por
// POOL morre com o pool, e cada teste abre o seu.
