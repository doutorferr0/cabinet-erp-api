/**
 * PROVISIONAR uma organização: dar ao banco de produto a identidade dela.
 *
 * A migração `0003` insere `organizations` com um id FIXO
 * (`0197c1a0-0000-7000-8000-000000000001`) e o código `PADRAO`. Isso era correto
 * enquanto o nível 1 era uma linha num banco compartilhado: o id precisava ser o
 * mesmo em toda instalação, e o comentário de lá diz exatamente isso.
 *
 * **Com um banco por organização, o mesmo id em todos é um defeito, e é grave.**
 * Ele não quebra nada no dia a dia — quebra a garantia: a trava 2 do roteador
 * pergunta ao banco recém-aberto de quem ele é, para recusar um destino trocado.
 * Se todo banco responde o mesmo uuid, a resposta é sempre "sim, sou eu", e a
 * conferência vira decoração. Foi assim que o defeito apareceu: pela colisão de
 * chave primária no controle, ao registrar a segunda organização.
 *
 * Então a identidade passa a ser dada AQUI, no provisionamento, e não pela
 * migração. A migração continua deixando o placeholder — é o que mantém a
 * instalação de uma organização só funcionando sem passo novo —, e provisionar é
 * o momento em que o banco deixa de ser "um banco migrado" e vira "o banco da
 * organização X".
 */

import type { Pool } from 'pg'

export type IdentidadeDaOrganizacao = { id: string; code: string; name: string }

/**
 * Faz este banco de produto declarar-se da organização informada.
 *
 * Idempotente: rodar de novo com a mesma identidade não muda nada. Rodar com
 * outra REPOINTA o banco — e é a única forma sancionada de fazer isso, porque
 * ela leva `tenants.organization_id` junto.
 *
 * ## Por que três comandos, e não um `UPDATE ... SET id`
 *
 * `tenants.organization_id` tem FK para `organizations (id)`, sem `DEFERRABLE`.
 * Trocar o id da linha existente violaria a referência no instante entre os dois
 * comandos, mesmo dentro de uma transação. Inserir a nova, repontar os filhos e
 * só então apagar a antiga nunca deixa a referência pendurada — e cada passo é
 * legível como o que é.
 */
export async function adotarOrganizacao(
  pool: Pool,
  identidade: IdentidadeDaOrganizacao,
): Promise<{ adotada: boolean }> {
  const cliente = await pool.connect()
  try {
    await cliente.query('BEGIN')

    const { rows } = await cliente.query<{ id: string }>('SELECT id FROM organizations')
    if (rows.length > 1) {
      throw new Error(
        `Este banco tem ${rows.length} organizações. Um banco de produto é de UMA ` +
          'organização — duas linhas aqui são dados de clientes diferentes lado a lado.',
      )
    }
    const atual = rows[0]?.id
    if (atual === identidade.id) {
      // Já é dele. Ainda assim atualiza nome e código: o registry pode ter
      // renomeado o cliente, e o banco do produto é quem responde à trava 2.
      await cliente.query('UPDATE organizations SET code = $2, name = $3 WHERE id = $1', [
        identidade.id,
        identidade.code,
        identidade.name,
      ])
      await cliente.query('COMMIT')
      return { adotada: false }
    }

    await cliente.query(
      `INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name`,
      [identidade.id, identidade.code, identidade.name],
    )
    await cliente.query('UPDATE tenants SET organization_id = $1', [identidade.id])
    await cliente.query('DELETE FROM organizations WHERE id <> $1', [identidade.id])

    await cliente.query('COMMIT')
    return { adotada: true }
  } catch (erro) {
    await cliente.query('ROLLBACK')
    throw erro
  } finally {
    cliente.release()
  }
}
