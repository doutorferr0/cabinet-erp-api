/**
 * O BALANÇO — a contagem física que ajusta o saldo para o que existe (`0042`).
 *
 * Quatro estados, nesta ordem: **abrir → congelar → lançar → fechar**.
 *
 *   `open`    o documento existe e ainda não tem linha nenhuma
 *   `frozen`  o esperado virou FOTO: uma linha por variante em escopo
 *   `posted`  as diferenças viraram movimento no kardex
 *   `closed`  terminal
 *
 * **Por que CONGELAR é um passo próprio, e não um detalhe.** Sem ele, a
 * diferença seria medida contra o saldo no instante do LANÇAMENTO — que andou
 * enquanto a equipe percorria o galpão. O ajuste "corrigiria" o que a venda já
 * tinha corrigido, e o resultado é estoque errado com um documento afirmando que
 * foi conferido. Congelado, `expected_qty` é um número datado, e a diferença
 * significa exatamente "o que contamos menos o que o sistema dizia NAQUELE
 * instante".
 *
 * **A DECISÃO REGISTRADA: balanço NÃO bloqueia venda.** Nada aqui trava linha,
 * variante ou depósito, e não é omissão — é escolha, e ela tem preço nos dois
 * lados. O que se ganha: a loja não para para contar, que é o comportamento que
 * qualquer operação real exige. O que se paga, dito por escrito: entre o
 * congelamento e o lançamento o saldo pode ter andado por venda, e nesse caso o
 * ajuste lançado leva o saldo para um valor que já não é o contado — o kardex
 * fica CORRETO (todo movimento está lá, com origem e ordem), mas o saldo final
 * não é a contagem. A alternativa — travar a variante em contagem — transforma
 * balanço em parada de operação, e foi por isso que não foi escolhida.
 *
 * **TUDO passa pelo kardex.** É aqui que a tentação da lição nº 2 volta com mais
 * força, porque a contagem CHEGA como valor absoluto ("tem 7 aqui") e o caminho
 * curto seria `UPDATE stock_balances SET qty = 7`. Isso é literalmente o
 * `set Epr_estoque = :valor` do legado, com o log à parte, que perde baixa
 * concorrente sem sinal. O que entra no kardex é a DIFERENÇA (`contado -
 * esperado`), e ela é calculada NO BANCO, em `numeric` — nunca em `number`, que
 * transformaria três casas decimais em dízima.
 *
 * **Produto fora do balanço.** Uma contagem pode ter escopo: congela-se uma
 * LISTA de variantes, e o que não está nela não ganha linha, não é comparado e
 * não é ajustado. E dentro do escopo, `counted_qty` nulo é INFORMAÇÃO — "estava
 * na lista e ninguém contou" —, distinta de zero, que é "fui lá e não achei
 * nenhum". Só o zero vira baixa; o nulo não gera movimento. Trocar um pelo outro
 * zeraria o estoque de tudo o que a equipe não alcançou.
 */

import { eq, sql } from 'drizzle-orm'
import { type BancoTipado, esquema } from '../../core/db/tipado.ts'
import { conflito, naoEncontrado } from '../../core/http/problema.ts'
import { type LinhaDeMovimento, lancarMovimento } from './lancamento.ts'

export type EstadoDaContagem = 'open' | 'frozen' | 'posted' | 'closed'

export type ContagemAberta = {
  readonly id: string
  readonly number: string
}

type LinhaDaContagem = {
  id: string
  number: string | number
  location_id: string
  status: string
}

/**
 * Abre a contagem. Recusa (409) a SEGUNDA aberta no mesmo depósito.
 *
 * Duas contagens vivas no mesmo galpão produzem duas fotos do mesmo esperado, e
 * a segunda a lançar ajusta contra um número que a primeira já mexeu — o
 * clássico ajuste em dobro. O índice parcial `ix_inventory_counts_abertas` da
 * `0042` existe para esta pergunta.
 *
 * **Não é UNIQUE no banco de propósito:** um índice único parcial recusaria com
 * 500 de constraint, e recusaria também o caso legítimo de duas contagens
 * FECHADAS. Aqui a recusa é 409 com mensagem, que é o que o operador precisa
 * ler.
 */
export async function abrirBalanco(
  banco: BancoTipado,
  pedido: {
    readonly empresa: string
    readonly locationId: string
    readonly notes: string | null
    readonly employeeId: string | null
  },
): Promise<ContagemAberta> {
  const deposito = await banco
    .select({ active: esquema.stock_locations.active })
    .from(esquema.stock_locations)
    .where(eq(esquema.stock_locations.id, pedido.locationId))
    .limit(1)

  if (deposito[0] === undefined) throw naoEncontrado('Depósito não encontrado.')
  if (!deposito[0].active) throw conflito('Depósito inativo não recebe balanço.')

  const viva = await banco.execute(sql`
    SELECT id FROM inventory_counts
     WHERE location_id = ${pedido.locationId}
       AND status IN ('open', 'frozen')
     LIMIT 1`)
  if (viva.rows.length > 0) {
    throw conflito('Este depósito já tem um balanço em andamento.')
  }

  const criada = await banco
    .insert(esquema.inventory_counts)
    .values({
      tenant_id: pedido.empresa,
      location_id: pedido.locationId,
      notes: pedido.notes,
      employee_id: pedido.employeeId,
    })
    .returning({
      id: esquema.inventory_counts.id,
      number: esquema.inventory_counts.number,
    })

  const contagem = criada[0]
  if (contagem === undefined) {
    throw new Error('balanço: INSERT não devolveu o cabeçalho gravado.')
  }
  return { id: contagem.id, number: String(contagem.number) }
}

/**
 * Congela: tira a foto do esperado e cria as linhas.
 *
 * Sem `variantes`, o escopo é **tudo o que tem saldo naquele depósito**. Com
 * `variantes`, é exatamente aquela lista — e uma variante sem linha de saldo
 * entra com esperado ZERO, que é diferente de não entrar: "esperávamos nenhum,
 * vamos ver" é uma afirmação, e é a que pega peça que apareceu no galpão sem
 * nota.
 *
 * Devolve quantas linhas o escopo tem.
 */
export async function congelarBalanco(
  banco: BancoTipado,
  pedido: {
    readonly empresa: string
    readonly contagemId: string
    readonly variantes?: readonly string[]
  },
): Promise<number> {
  const contagem = await exigirEstado(banco, pedido.contagemId, 'open')

  // O INSERT ... SELECT roda no BANCO, e é o que faz a foto ser de um instante
  // só: trazer os saldos para a aplicação e devolvê-los como N inserts abriria
  // uma janela em que metade da foto é de antes de uma venda e metade de depois.
  const escopo =
    pedido.variantes === undefined
      ? sql`
          INSERT INTO inventory_count_items (tenant_id, count_id, variant_id, expected_qty)
          SELECT b.tenant_id, ${pedido.contagemId}, b.variant_id, b.qty
            FROM stock_balances b
           WHERE b.location_id = ${contagem.location_id}`
      : sql`
          INSERT INTO inventory_count_items (tenant_id, count_id, variant_id, expected_qty)
          SELECT ${pedido.empresa}, ${pedido.contagemId}, v.id, COALESCE(b.qty, 0)
            FROM unnest(${sql.param(pedido.variantes)}::uuid[]) AS v(id)
            LEFT JOIN stock_balances b
              ON b.location_id = ${contagem.location_id}
             AND b.variant_id = v.id`

  const inseridas = await banco.execute(escopo)

  await banco
    .update(esquema.inventory_counts)
    .set({ status: 'frozen', frozen_at: sql`now()`, updated_at: sql`now()` })
    .where(eq(esquema.inventory_counts.id, pedido.contagemId))

  return inseridas.rowCount ?? 0
}

/**
 * Registra o que foi contado numa linha do escopo.
 *
 * Só em `frozen`: contar antes de congelar não teria contra o que comparar, e
 * contar depois de lançar mudaria a base de um ajuste já feito.
 */
export async function registrarContagem(
  banco: BancoTipado,
  pedido: {
    readonly contagemId: string
    readonly variantId: string
    /** `numeric(18,3)` como texto. O banco recusa negativo — ninguém conta menos que zero. */
    readonly quantidade: string
  },
): Promise<void> {
  await exigirEstado(banco, pedido.contagemId, 'frozen')

  const alterada = await banco.execute(sql`
    UPDATE inventory_count_items
       SET counted_qty = ${pedido.quantidade}::numeric, counted_at = now()
     WHERE count_id = ${pedido.contagemId}
       AND variant_id = ${pedido.variantId}`)

  // Zero linhas aqui é a variante FORA do escopo congelado, e devolver sucesso
  // sobre isso faria a tela mostrar um número que não será lançado.
  if ((alterada.rowCount ?? 0) === 0) {
    throw naoEncontrado('Esta variante não está no escopo do balanço.')
  }
}

/**
 * Lança as diferenças no kardex e marca a contagem como `posted`.
 *
 * Um movimento por linha em que houve diferença. Linha não contada
 * (`counted_qty` nulo) e linha sem diferença não geram movimento nenhum —
 * lançar delta zero encheria o kardex de linhas que não explicam saldo nenhum, e
 * o kardex é o que se lê quando alguém pergunta o que aconteceu.
 */
export async function lancarBalanco(
  banco: BancoTipado,
  pedido: {
    readonly empresa: string
    readonly contagemId: string
    readonly employeeId: string | null
  },
): Promise<readonly LinhaDeMovimento[]> {
  const contagem = await exigirEstado(banco, pedido.contagemId, 'frozen')

  // A diferença é calculada em `numeric` PELO POSTGRES e chega como texto. Fazer
  // `Number(contado) - Number(esperado)` aqui devolveria 0.30000000000000004
  // para 0,1 e 0,2 — num número que vira movimento de estoque e tem de fechar
  // com a soma dos saldos.
  const diferencas = await banco.execute<{ variant_id: string; diferenca: string }>(sql`
    SELECT variant_id, (counted_qty - expected_qty)::text AS diferenca
      FROM inventory_count_items
     WHERE count_id = ${pedido.contagemId}
       AND counted_qty IS NOT NULL
       AND counted_qty <> expected_qty
     ORDER BY variant_id`)

  const origem = { tipo: 'inventory', documento: pedido.contagemId } as const
  const motivo = `Balanço ${contagem.number}`
  const movimentos: LinhaDeMovimento[] = []

  for (const linha of diferencas.rows) {
    movimentos.push(
      await lancarMovimento(banco, {
        empresa: pedido.empresa,
        varianteId: linha.variant_id,
        localId: contagem.location_id,
        delta: linha.diferenca,
        motivo,
        funcionarioId: pedido.employeeId,
        origem,
      }),
    )
  }

  await banco
    .update(esquema.inventory_counts)
    .set({ status: 'posted', posted_at: sql`now()`, updated_at: sql`now()` })
    .where(eq(esquema.inventory_counts.id, pedido.contagemId))

  return movimentos
}

/** Fecha a contagem. Terminal: `posted` → `closed`, e nada mais depois. */
export async function fecharBalanco(banco: BancoTipado, contagemId: string): Promise<void> {
  await exigirEstado(banco, contagemId, 'posted')
  await banco
    .update(esquema.inventory_counts)
    .set({ status: 'closed', closed_at: sql`now()`, updated_at: sql`now()` })
    .where(eq(esquema.inventory_counts.id, contagemId))
}

/**
 * A guarda da máquina de estados, num lugar só.
 *
 * **Estado errado é 409, não 404**: a contagem existe, e o que não cabe é a
 * transição. Devolver "não encontrada" mandaria o operador procurar um documento
 * que está na tela dele.
 *
 * O 404 aqui é da contagem de OUTRA empresa também, e por construção: quem
 * recorta é a política, então a linha da vizinha simplesmente não vem — e "não
 * existe" é a resposta certa, porque distinguir contaria que ela existe.
 */
async function exigirEstado(
  banco: BancoTipado,
  contagemId: string,
  esperado: EstadoDaContagem,
): Promise<LinhaDaContagem> {
  const linhas = await banco
    .select({
      id: esquema.inventory_counts.id,
      number: esquema.inventory_counts.number,
      location_id: esquema.inventory_counts.location_id,
      status: esquema.inventory_counts.status,
    })
    .from(esquema.inventory_counts)
    .where(eq(esquema.inventory_counts.id, contagemId))
    .limit(1)

  const contagem = linhas[0] as LinhaDaContagem | undefined
  if (contagem === undefined) throw naoEncontrado('Balanço não encontrado.')
  if (contagem.status !== esperado) {
    throw conflito(`Balanço está em "${contagem.status}", e esta operação exige "${esperado}".`)
  }
  return contagem
}
