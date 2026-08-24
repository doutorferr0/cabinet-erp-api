/**
 * A transferência entre EMPRESAS do grupo, em DOIS TEMPOS (`0085`).
 *
 * A `0042` transfere entre DEPÓSITOS como par ATÔMICO. Aqui não dá, e a razão
 * não é de banco: **gravar em duas empresas na mesma transação exigiria
 * redeclarar o GUC no meio de uma ESCRITA, e a borda autorizou só uma delas.**
 * Sessão, empresa ativa, vínculo e papel foram conferidos para a empresa A; um
 * INSERT em B ali dentro usaria uma autorização que ninguém fez.
 *
 * Em dois tempos, cada lado commita sob a PRÓPRIA autorização, na PRÓPRIA
 * transação, com o GUC declarado UMA vez. **`contexto.ts` não muda uma linha** —
 * e é essa a diferença entre resolver o problema e afrouxar a garantia.
 *
 * ## A assimetria entre ESCRITA e LEITURA, que é o coração deste módulo
 *
 * - **Nenhuma escrita cruza empresa.** `enviar` grava só em A; `receber`, só em
 *   B. As duas passam pelo `comEmpresa` normal da borda.
 * - **A leitura cruza, e já era autorizada.** `remessasPendentesPara` roda sob
 *   `emCadaEmpresa` — `BEGIN READ ONLY`, no ponto único, o mesmo caminho que
 *   `/auth/tenants` usa desde a `0003` para dizer em quais empresas a pessoa
 *   trabalha. Não há política nova, predicado novo, nem exceção nova.
 *
 * **Por que a validação lida na leitura continua válida na escrita.** Entre ler
 * a remessa (transação read-only em A) e gravar o recebimento (transação de
 * escrita em B) há uma janela. Ela é inofensiva porque **a linha de saída é
 * IMUTÁVEL**: `intercompany_transfers` nasce sem `UPDATE` e sem `DELETE` no
 * GRANT. Não há o que mudar entre os dois instantes. Se um dia alguém abrir
 * aquele GRANT, esta função passa a ter uma corrida — e é por isso que a
 * imutabilidade está escrita na migração como garantia, não como detalhe.
 *
 * **`receber` RELÊ a remessa em vez de aceitá-la pronta, e isso é autorização,
 * não conveniência.** Com o documento vindo de fora, qualquer empresa do grupo
 * que soubesse o id gravava a entrada: a linha seria dela, a política dela
 * aprovaria, e o índice único global então trancaria a remessa longe da
 * destinatária de verdade — o envio de A para B parando no galpão de C, com 200
 * nos dois lados. A releitura confere `counterparty_tenant_id` na ORIGEM, que é
 * onde quem enviou o gravou. Ver `lerRemessaEnderecadaA`.
 *
 * **Quem recebe duas vezes esbarra no banco, não em `if`.**
 * `uq_intercompany_transfers_recebida` é UNIQUE GLOBAL em `shipment_id`: uma
 * remessa é recebida uma vez, por uma empresa. A conferência daqui existe para a
 * mensagem; a garantia é do índice.
 *
 * ## O que este módulo NÃO faz
 *
 * **Rota.** O contrato não publica caminho de transferência entre empresas — e
 * rota que não está no contrato não existe. Entram migração, módulo e teste; a
 * rota espera PR no `cabinet-erp-web`, como na `0047` (recebimento) e na `0062`
 * (separação).
 *
 * **Cancelar envio não recebido.** A peça fica no documento até B aceitar. Se o
 * envio foi engano, B recebe e devolve — outra remessa, em sentido contrário,
 * sem código novo. Ver o cabeçalho da `0085` para por que cancelar exigiria
 * abrir o GRANT que sustenta o parágrafo acima.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { type BancoTipado, bancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { emCadaEmpresa } from '../../core/tenancy/contexto.ts'
import { exigirDepositoUtilizavel } from './deposito.ts'
import { type LinhaDeMovimento, lancarMovimento } from './lancamento.ts'

export type LinhaDaRemessa = {
  readonly variantId: string
  /** `numeric(18,3)` como texto — ver a nota de precisão em `Lancamento`. */
  readonly quantity: string
}

export type PedidoDeEnvio = {
  /** A empresa que ENVIA. É a da transação, já autorizada pela borda. */
  readonly empresa: string
  /** A empresa que vai receber. Precisa ser do mesmo grupo — ver `enviar`. */
  readonly destinoEmpresaId: string
  /** O galpão de ONDE sai, nesta empresa. */
  readonly origemLocalId: string
  readonly reason: string
  readonly employeeId: string | null
  readonly linhas: readonly LinhaDaRemessa[]
}

export type RemessaEnviada = {
  readonly id: string
  readonly number: string
  readonly movimentos: readonly LinhaDeMovimento[]
}

/**
 * Uma remessa vista de FORA da empresa que a gravou — o que a leitura cruzada
 * devolve para quem vai receber.
 */
export type RemessaPendente = {
  /** A empresa de ORIGEM: dona da linha de saída. */
  readonly origemEmpresaId: string
  /** O `id` da linha de saída — vira `shipment_id` na entrada. */
  readonly id: string
  readonly number: string
  readonly reason: string
  readonly occurredAt: Date | string
  readonly linhas: readonly LinhaDaRemessa[]
}

export type PedidoDeRecebimento = {
  /** A empresa que RECEBE. É a da transação, já autorizada pela borda. */
  readonly empresa: string
  /** A empresa de ORIGEM, dona da linha de saída. */
  readonly origemEmpresaId: string
  /** O `id` da linha de saída. */
  readonly remessaId: string
  /** O galpão ONDE entra, nesta empresa. */
  readonly destinoLocalId: string
  readonly employeeId: string | null
}

export type RemessaRecebida = {
  readonly id: string
  readonly number: string
  readonly movimentos: readonly LinhaDeMovimento[]
}

/**
 * As empresas da mesma organização — o "grupo".
 *
 * `tenants` é tabela GLOBAL (sem RLS, com GRANT DML desde a `0002`), então esta
 * leitura não precisa de empresa declarada. É o mesmo motivo pelo qual
 * `organization_id` pôde virar `NOT NULL` na `0003`: toda empresa está em uma.
 */
export async function empresasDoGrupo(pool: Pool, empresaId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT t.id
       FROM tenants t
       JOIN tenants eu ON eu.organization_id = t.organization_id
      WHERE eu.id = $1
      ORDER BY t.id`,
    [empresaId],
  )
  return rows.map((linha) => linha.id)
}

/**
 * PRIMEIRO TEMPO: a peça sai do galpão de A e passa a existir no documento.
 *
 * O `sendDate` do `InventoryTransfer` do OFBiz. Depois deste COMMIT a peça não
 * está em depósito nenhum — está EM TRÂNSITO, e o que prova que ela existe é a
 * linha de saída. É o preço do trânsito, e foi decidido com ele.
 */
export async function enviar(
  banco: BancoTipado,
  pool: Pool,
  pedido: PedidoDeEnvio,
): Promise<RemessaEnviada> {
  const { empresa, destinoEmpresaId, origemLocalId, linhas } = pedido

  // Remessa sem linha gravaria cabeçalho e não moveria nada — um documento de
  // transferência que não transferiu. Nenhum CHECK pega isso (não há como contar
  // linhas de outra tabela), então é aqui ou em lugar nenhum.
  if (linhas.length === 0) {
    throw conflito('Remessa sem itens não move nada.')
  }
  // O CHECK `ck_intercompany_transfers_empresas_distintas` também recusa. A
  // recusa antecipada existe pela mensagem: a do banco chegaria como 500.
  if (destinoEmpresaId === empresa) {
    throw conflito('Origem e destino são a mesma empresa — use a transferência entre depósitos.')
  }

  // **Fora do grupo é recusa, e o padrão que fecha é este.** A `0085` não tem
  // como exigir mesma organização por CHECK (seria subconsulta), e sem esta
  // conferência qualquer empresa do banco seria destino válido — inclusive a de
  // outro cliente. Recusar é o que a issue #115 D3 chama de "o padrão que fecha".
  const grupo = await empresasDoGrupo(pool, empresa)
  if (!grupo.includes(destinoEmpresaId)) {
    throw conflito('A empresa de destino não é do mesmo grupo.')
  }

  await exigirDepositoUtilizavel(banco, origemLocalId, 'origem')

  const cabecalho = await banco
    .insert(esquema.intercompany_transfers)
    .values({
      tenant_id: empresa,
      number: sql`nextval('intercompany_transfer_number_seq')`,
      direction: 'out',
      counterparty_tenant_id: destinoEmpresaId,
      location_id: origemLocalId,
      reason: pedido.reason,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.intercompany_transfers.id,
      number: esquema.intercompany_transfers.number,
    })

  const documento = cabecalho[0]
  if (documento === undefined) {
    throw new Error('remessa: INSERT não devolveu o cabeçalho gravado.')
  }

  await banco.insert(esquema.intercompany_transfer_items).values(
    linhas.map((linha, indice) => ({
      tenant_id: empresa,
      transfer_id: documento.id,
      line_number: indice + 1,
      variant_id: linha.variantId,
      quantity: linha.quantity,
    })),
  )

  const origem = { tipo: 'intercompany', documento: documento.id } as const
  const movimentos: LinhaDeMovimento[] = []
  for (const linha of linhas) {
    // `-${quantity}` e não `Number(...) * -1`: `numeric(18,3)` atravessa como
    // texto exato, e passar por `number` para trocar o sinal troca precisão por
    // conveniência num número que tem de fechar.
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: origemLocalId,
        delta: `-${linha.quantity}`,
        motivo: pedido.reason,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  return { id: documento.id, number: String(documento.number), movimentos }
}

/**
 * O que mandaram para esta empresa e ela ainda não recebeu.
 *
 * **A única leitura do repo que atravessa empresa fora de `/auth/tenants`**, e
 * ela usa exatamente o mesmo caminho: `emCadaEmpresa`, `BEGIN READ ONLY`, GUC
 * redeclarado dentro do ponto único. Consultar `intercompany_transfers` sem
 * declarar empresa devolveria zero linhas — comportamento correto do RLS e
 * resposta errada para esta pergunta.
 *
 * **As duas metades vêm da MESMA varredura**, e é de propósito: as candidatas
 * saem das empresas de origem, e os `shipment_id` já consumidos saem desta
 * empresa. Ler os recebidos numa segunda transação abriria janela para a mesma
 * remessa aparecer como pendente depois de recebida.
 */
export async function remessasPendentesPara(
  pool: Pool,
  empresaId: string,
): Promise<RemessaPendente[]> {
  const grupo = await empresasDoGrupo(pool, empresaId)
  if (grupo.length <= 1) return []

  const varredura = await emCadaEmpresa(pool, grupo, async (cliente, atual) => {
    const banco = bancoTipado(cliente)
    if (atual === empresaId) {
      // Nesta empresa a pergunta é a outra: o que ela JÁ recebeu.
      const recebidas = await banco
        .select({ shipment_id: esquema.intercompany_transfers.shipment_id })
        .from(esquema.intercompany_transfers)
        .where(eq(esquema.intercompany_transfers.direction, 'in'))
      return {
        candidatas: [] as RemessaPendente[],
        recebidas: recebidas.map((l) => l.shipment_id).filter((id): id is string => id !== null),
      }
    }

    const saidas = await banco
      .select({
        id: esquema.intercompany_transfers.id,
        number: esquema.intercompany_transfers.number,
        reason: esquema.intercompany_transfers.reason,
        occurred_at: esquema.intercompany_transfers.occurred_at,
      })
      .from(esquema.intercompany_transfers)
      .where(
        and(
          eq(esquema.intercompany_transfers.direction, 'out'),
          eq(esquema.intercompany_transfers.counterparty_tenant_id, empresaId),
        ),
      )
      .orderBy(esquema.intercompany_transfers.occurred_at)

    if (saidas.length === 0) return { candidatas: [] as RemessaPendente[], recebidas: [] }

    // As linhas das candidatas em UMA consulta, e não uma por remessa: N+1 aqui
    // custaria uma ida ao banco por documento, dentro de uma transação que ainda
    // vai visitar as outras empresas do grupo.
    const itens = await banco
      .select({
        transfer_id: esquema.intercompany_transfer_items.transfer_id,
        variant_id: esquema.intercompany_transfer_items.variant_id,
        quantity: esquema.intercompany_transfer_items.quantity,
        line_number: esquema.intercompany_transfer_items.line_number,
      })
      .from(esquema.intercompany_transfer_items)
      .where(
        inArray(
          esquema.intercompany_transfer_items.transfer_id,
          saidas.map((s) => s.id),
        ),
      )
      .orderBy(esquema.intercompany_transfer_items.line_number)

    const candidatas = saidas.map((saida) => ({
      origemEmpresaId: atual,
      id: saida.id,
      number: String(saida.number),
      reason: saida.reason,
      occurredAt: saida.occurred_at,
      linhas: itens
        .filter((item) => item.transfer_id === saida.id)
        .map((item) => ({ variantId: item.variant_id, quantity: item.quantity })),
    }))

    return { candidatas, recebidas: [] as string[] }
  })

  const recebidas = new Set(varredura.flatMap((v) => v.resultado.recebidas))
  return varredura
    .flatMap((v) => v.resultado.candidatas)
    .filter((remessa) => !recebidas.has(remessa.id))
}

/**
 * Lê UMA remessa da empresa de origem, e só se ela for endereçada a `empresaId`.
 *
 * **É a autorização do segundo tempo, e ela mora aqui porque este é o único
 * lugar onde o dado é confiável.** `counterparty_tenant_id` foi gravado por
 * quem enviou, numa linha que não muda (sem `UPDATE`/`DELETE` no GRANT). Vindo
 * do corpo do pedido, seria uma afirmação do cliente sobre para quem a mercadoria
 * era — o mesmo tipo de afirmação que a borda recusa quando o papel vem do
 * cookie.
 *
 * Roda sob `emCadaEmpresa` (`BEGIN READ ONLY`) declarando a empresa de ORIGEM,
 * numa conexão própria do pool: a transação de escrita de quem recebe continua
 * com o GUC dela, declarado uma vez. **Nenhuma escrita cruza empresa e o GUC não
 * é redeclarado numa escrita** — a assimetria do módulo inteiro em uma função.
 *
 * Devolve 404 e não 403 quando não acha: para quem não é o destinatário, a
 * remessa não existe. Um 403 confirmaria que ela existe e é de outro, que é
 * informação sobre a operação alheia.
 */
async function lerRemessaEnderecadaA(
  pool: Pool,
  empresaId: string,
  origemEmpresaId: string,
  remessaId: string,
): Promise<RemessaPendente> {
  const grupo = await empresasDoGrupo(pool, empresaId)
  if (!grupo.includes(origemEmpresaId)) {
    throw naoEncontrado('Remessa não encontrada.')
  }

  const [visita] = await emCadaEmpresa(pool, [origemEmpresaId], async (cliente) => {
    const banco = bancoTipado(cliente)
    const cabecalhos = await banco
      .select({
        id: esquema.intercompany_transfers.id,
        number: esquema.intercompany_transfers.number,
        reason: esquema.intercompany_transfers.reason,
        occurred_at: esquema.intercompany_transfers.occurred_at,
      })
      .from(esquema.intercompany_transfers)
      .where(
        and(
          eq(esquema.intercompany_transfers.id, remessaId),
          eq(esquema.intercompany_transfers.direction, 'out'),
          // **A conferência inteira é esta linha.**
          eq(esquema.intercompany_transfers.counterparty_tenant_id, empresaId),
        ),
      )
      .limit(1)

    const cabecalho = cabecalhos[0]
    if (cabecalho === undefined) return undefined

    const itens = await banco
      .select({
        variant_id: esquema.intercompany_transfer_items.variant_id,
        quantity: esquema.intercompany_transfer_items.quantity,
      })
      .from(esquema.intercompany_transfer_items)
      .where(eq(esquema.intercompany_transfer_items.transfer_id, remessaId))
      .orderBy(esquema.intercompany_transfer_items.line_number)

    return {
      origemEmpresaId,
      id: cabecalho.id,
      number: String(cabecalho.number),
      reason: cabecalho.reason,
      occurredAt: cabecalho.occurred_at,
      linhas: itens.map((item) => ({ variantId: item.variant_id, quantity: item.quantity })),
    } satisfies RemessaPendente
  })

  const remessa = visita?.resultado
  if (remessa === undefined) throw naoEncontrado('Remessa não encontrada.')
  if (remessa.linhas.length === 0) throw conflito('Remessa sem itens não move nada.')
  return remessa
}

/**
 * SEGUNDO TEMPO: a peça chega ao galpão de B.
 *
 * O `receiveDate` do OFBiz. **`occurred_at` desta linha é outro instante, e é o
 * ponto do desenho** — a diferença entre os dois é quanto tempo a peça passou na
 * estrada, e foi por guardar as duas datas que a transferência do OFBiz é um
 * trânsito e não um evento.
 *
 * `number` é COPIADO da saída, não tirado da sequência: uma remessa tem um
 * número, e os dois lados o citam.
 */
export async function receber(
  banco: BancoTipado,
  pool: Pool,
  pedido: PedidoDeRecebimento,
): Promise<RemessaRecebida> {
  const { empresa, origemEmpresaId, remessaId, destinoLocalId } = pedido

  if (origemEmpresaId === empresa) {
    throw conflito('A remessa saiu desta mesma empresa.')
  }

  // **A remessa é RELIDA aqui, e não aceita como parâmetro — o furo que isso
  // fecha é real e apareceu escrevendo o teste.**
  //
  // Com o documento chegando pronto de fora, QUALQUER empresa do grupo que
  // soubesse o id podia gravar a entrada: a linha seria dela, o `WITH CHECK` da
  // política dela aprovaria, e o índice único global então trancaria a remessa
  // longe da destinatária de verdade. O envio de A para B acabaria no galpão de
  // C, com 200 nos dois lados.
  //
  // A releitura confere `counterparty_tenant_id = <esta empresa>` na ORIGEM, que
  // é o único lugar onde esse dado é confiável — a linha de saída é de A e é
  // imutável. Não é o objeto que o chamador trouxe; é o que a empresa de origem
  // gravou.
  const remessa = await lerRemessaEnderecadaA(pool, empresa, origemEmpresaId, remessaId)

  await exigirDepositoUtilizavel(banco, destinoLocalId, 'destino')

  // A conferência de "já recebida" é a do BANCO — `uq_..._recebida`, UNIQUE
  // global. Esta leitura existe para a mensagem: sem ela, receber duas vezes
  // sairia como violação de constraint, que a borda entrega como 500.
  const jaRecebida = await banco
    .select({ id: esquema.intercompany_transfers.id })
    .from(esquema.intercompany_transfers)
    .where(eq(esquema.intercompany_transfers.shipment_id, remessaId))
    .limit(1)
  if (jaRecebida.length > 0) {
    throw conflito('Esta remessa já foi recebida.')
  }

  const cabecalho = await banco
    .insert(esquema.intercompany_transfers)
    .values({
      tenant_id: empresa,
      number: Number(remessa.number),
      direction: 'in',
      counterparty_tenant_id: origemEmpresaId,
      location_id: destinoLocalId,
      shipment_id: remessa.id,
      reason: remessa.reason,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.intercompany_transfers.id,
      number: esquema.intercompany_transfers.number,
    })

  const documento = cabecalho[0]
  if (documento === undefined) {
    throw new Error('recebimento de remessa: INSERT não devolveu o cabeçalho gravado.')
  }

  await banco.insert(esquema.intercompany_transfer_items).values(
    remessa.linhas.map((linha, indice) => ({
      tenant_id: empresa,
      transfer_id: documento.id,
      line_number: indice + 1,
      variant_id: linha.variantId,
      quantity: linha.quantity,
    })),
  )

  // **A origem aponta para o documento DESTA empresa, não para o de A.** O
  // kardex de B tem de poder abrir o documento que ele cita, e o de A é
  // invisível daqui — é o RLS funcionando. O elo entre os dois é `shipment_id`,
  // e ele mora no cabeçalho, que é onde a leitura cruzada sabe procurar.
  const origem = { tipo: 'intercompany', documento: documento.id } as const
  const movimentos: LinhaDeMovimento[] = []
  for (const linha of remessa.linhas) {
    movimentos.push(
      await lancarMovimento(banco, {
        empresa,
        varianteId: linha.variantId,
        localId: destinoLocalId,
        delta: linha.quantity,
        motivo: remessa.reason,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  return { id: documento.id, number: String(documento.number), movimentos }
}

/**
 * O que ESTA empresa mandou e ainda não foi recebido — a outra ponta da
 * pergunta, para a tela de quem enviou.
 *
 * Precisa da leitura cruzada pelo mesmo motivo: quem grava o recebimento é a
 * empresa de destino, e a linha dela é invisível daqui. **Nada na linha de saída
 * muda quando ela é recebida** — o estado é DERIVADO da existência da entrada, e
 * não uma coluna que o outro lado teria de atualizar através do RLS.
 */
export async function remessasEmTransitoDe(
  pool: Pool,
  empresaId: string,
): Promise<RemessaPendente[]> {
  const grupo = await empresasDoGrupo(pool, empresaId)
  if (grupo.length <= 1) return []

  const varredura = await emCadaEmpresa(pool, grupo, async (cliente, atual) => {
    const banco = bancoTipado(cliente)
    if (atual === empresaId) {
      const saidas = await banco
        .select({
          id: esquema.intercompany_transfers.id,
          number: esquema.intercompany_transfers.number,
          reason: esquema.intercompany_transfers.reason,
          occurred_at: esquema.intercompany_transfers.occurred_at,
          counterparty_tenant_id: esquema.intercompany_transfers.counterparty_tenant_id,
        })
        .from(esquema.intercompany_transfers)
        .where(eq(esquema.intercompany_transfers.direction, 'out'))
        .orderBy(esquema.intercompany_transfers.occurred_at)
      return {
        enviadas: saidas.map((s) => ({
          origemEmpresaId: atual,
          id: s.id,
          number: String(s.number),
          reason: s.reason,
          occurredAt: s.occurred_at,
          linhas: [] as LinhaDaRemessa[],
        })),
        recebidas: [] as string[],
      }
    }

    const recebidas = await banco
      .select({ shipment_id: esquema.intercompany_transfers.shipment_id })
      .from(esquema.intercompany_transfers)
      .where(eq(esquema.intercompany_transfers.direction, 'in'))
    return {
      enviadas: [] as RemessaPendente[],
      recebidas: recebidas.map((l) => l.shipment_id).filter((id): id is string => id !== null),
    }
  })

  const recebidas = new Set(varredura.flatMap((v) => v.resultado.recebidas))
  return varredura
    .flatMap((v) => v.resultado.enviadas)
    .filter((remessa) => !recebidas.has(remessa.id))
}

/** As linhas de uma remessa desta empresa, para a leitura do documento. */
export async function linhasDaRemessa(
  banco: BancoTipado,
  transferId: string,
): Promise<Array<{ line_number: number; variant_id: string; quantity: string }>> {
  const linhas = await banco
    .select({
      line_number: esquema.intercompany_transfer_items.line_number,
      variant_id: esquema.intercompany_transfer_items.variant_id,
      quantity: esquema.intercompany_transfer_items.quantity,
    })
    .from(esquema.intercompany_transfer_items)
    .where(eq(esquema.intercompany_transfer_items.transfer_id, transferId))
    .orderBy(esquema.intercompany_transfer_items.line_number)

  if (linhas.length === 0) throw naoEncontrado('Remessa não encontrada.')
  return linhas
}
