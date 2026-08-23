/**
 * O depósito PADRÃO da empresa, resolvido sob demanda.
 *
 * Decisão do user (2026-08-22, item 3), e é o mesmo precedente da linha de
 * `product_tenant` que nasce no primeiro movimento (2026-08-18): o kardex não
 * pode depender de alguém ter lembrado de cadastrar depósito antes de
 * movimentar. Não existe rota de criação de empresa no contrato, então empresa
 * nova não tem outro lugar onde ganhar o seu — e `/api/stock-locations` ainda
 * não nasceu no contrato, que é quem declara rota.
 *
 * A migração `0030` cria o `PRINCIPAL` de toda empresa que JÁ existia. Este
 * arquivo cobre as que vierem depois, e é por isso que ele não é redundante com
 * o backfill: os dois cobrem metades diferentes do tempo.
 *
 * **O `ON CONFLICT` é sem alvo de propósito.** Duas escritas simultâneas na
 * mesma empresa colidem em DUAS travas diferentes — `uq_stock_locations_code`
 * (o código `PRINCIPAL` repetido) e `ux_stock_locations_default` (o índice
 * parcial que garante um padrão por empresa) —, e um alvo nomeado cobriria só a
 * primeira: a segunda voltaria como 500. Sem alvo, qualquer uma das duas vira
 * "não fiz nada", e a releitura logo abaixo é quem devolve o id de quem chegou
 * primeiro.
 */

import { and, eq } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'

/** Nome tomado do legado (`EstoqueTipo`: PRINCIPAL, SHOWROOM, …). */
const CODIGO_PADRAO = 'PRINCIPAL'
const NOME_PADRAO = 'Depósito Principal'

/**
 * O id do depósito padrão da empresa declarada na transação, criando-o se ainda
 * não houver.
 *
 * Sem `WHERE tenant_id` na leitura: quem recorta é a política. O `tenant_id` da
 * ESCRITA é obrigatório porque a coluna é `NOT NULL` — e o `WITH CHECK` da
 * política é que confere se o valor escrito é mesmo o da empresa declarada.
 */
export async function depositoPadrao(banco: BancoTipado, empresa: string): Promise<string> {
  const achado = await lerPadrao(banco)
  if (achado !== undefined) return achado

  await banco
    .insert(esquema.stock_locations)
    .values({ tenant_id: empresa, code: CODIGO_PADRAO, name: NOME_PADRAO, is_default: true })
    .onConflictDoNothing()

  const depois = await lerPadrao(banco)
  if (depois === undefined) {
    // Só chega aqui se o INSERT não gravou E a releitura não achou — o que
    // significa que a política recusou a linha, não que houve corrida. Falhar
    // alto é o certo: seguir daqui gravaria kardex sem "onde".
    throw new Error('não foi possível resolver o depósito padrão da empresa')
  }
  return depois
}

/**
 * As duas recusas de um depósito PEDIDO, num lugar só.
 *
 * **404 para depósito que a empresa não tem.** A política some com a linha antes
 * de o módulo a ver, então o galpão da vizinha é indistinguível de um que não
 * existe — e é assim que se quer: distinguir contaria que ele existe. Mesma
 * decisão do `customerId` da obra.
 *
 * **409 para depósito inativo.** Cadastro fora de uso não é engano de digitação,
 * e a diferença de código importa para a tela: 404 manda procurar outro, 409
 * manda reativar.
 *
 * Mora aqui porque os documentos de estoque da `0042` e da `0069` fazem a MESMA
 * pergunta — quatro deles, mais a rota do kardex. Quatro cópias da mesma recusa
 * é como uma delas deixa de recusar sem ninguém notar: o dia em que "inativo"
 * ganhar uma exceção, ela entra em três lugares e falta no quarto.
 *
 * `rotulo` entra na mensagem porque a transferência tem DUAS pontas e "depósito
 * não encontrado" não diria qual delas.
 */
export async function exigirDepositoUtilizavel(
  banco: BancoTipado,
  id: string,
  rotulo?: string,
): Promise<void> {
  const linhas = await banco
    .select({ active: esquema.stock_locations.active })
    .from(esquema.stock_locations)
    .where(eq(esquema.stock_locations.id, id))
    .limit(1)

  const deposito = linhas[0]
  const qual = rotulo === undefined ? 'Depósito' : `Depósito de ${rotulo}`
  if (deposito === undefined) throw naoEncontrado(`${qual} não encontrado.`)
  if (!deposito.active) throw conflito(`${qual} está inativo.`)
}

async function lerPadrao(banco: BancoTipado): Promise<string | undefined> {
  const linhas = await banco
    .select({ id: esquema.stock_locations.id })
    .from(esquema.stock_locations)
    .where(
      and(eq(esquema.stock_locations.is_default, true), eq(esquema.stock_locations.active, true)),
    )
    .limit(1)
  return linhas[0]?.id
}
