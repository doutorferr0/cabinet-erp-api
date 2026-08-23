/**
 * O ESTADO FÍSICO de uma linha do pedido — derivado, nunca guardado.
 *
 * O legado tem a escada: pendente → liberado → separado → entregue. O que ele
 * não tem, e a operação usa o dia todo, é o PARCIAL: a linha de 10 peças com 10
 * liberadas, 6 separadas e 2 entregues é o caso normal de uma cozinha que sai em
 * três viagens.
 *
 * **Por isso o estado é DERIVAÇÃO e não coluna.** Um `status varchar` teria de
 * escolher um dos três degraus para exibir, jogando fora os outros dois — e, pior,
 * poderia divergir das quantidades: bastava alguém gravar a quantidade e esquecer
 * o rótulo, e a grade passaria a dizer "separado" sobre peça que ninguém tirou da
 * prateleira. Aqui a incoerência não é representável: o estado é uma função das
 * três quantidades, e elas são recortadas pelo CHECK monótono da `0062`.
 *
 * **A regra de qual degrau exibir, e por que ela é a conservadora.** O degrau é
 * o mais avançado que cobre a linha INTEIRA:
 *
 *   entregue == quantidade  → `delivered`
 *   separado == quantidade  → `picked`
 *   liberado == quantidade  → `released`
 *   nenhum dos três         → `pending`
 *
 * A alternativa — exibir o degrau mais avançado que teve QUALQUER progresso —
 * marcaria como "entregue" a linha de 10 com 1 entregue, e é assim que peça fica
 * no galpão com o pedido dizendo que saiu. Errar para o lado de baixo faz a fila
 * de separação mostrar item a mais; errar para cima faz o cliente ligar. O
 * `parcial` ao lado carrega o resto da verdade: há progresso acima do degrau
 * exibido, e a tela sabe pintar o "6 de 10".
 */

/** Os quatro degraus, na ordem da escada do legado. */
export const ESTADOS_FISICOS = ['pending', 'released', 'picked', 'delivered'] as const

export type EstadoFisico = (typeof ESTADOS_FISICOS)[number]

/** Os três verbos que movem a linha, e que `order_fulfillments.kind` grava. */
export const ATOS_FISICOS = ['release', 'pick', 'deliver'] as const

export type AtoFisico = (typeof ATOS_FISICOS)[number]

/**
 * As quantidades de uma linha. Números, não strings: `numeric` chega do `pg` em
 * texto e a conversão mora na borda do módulo, não espalhada por cada conta.
 */
export type ProgressoDaLinha = {
  quantity: number
  quantity_released: number
  quantity_picked: number
  quantity_delivered: number
}

export type SituacaoDaLinha = {
  estado: EstadoFisico
  /** Há progresso ACIMA do degrau exibido — o "6 de 10" da grade. */
  parcial: boolean
  /** Quanto ainda pode ser liberado / separado / entregue, nesta ordem. */
  aLiberar: number
  aSeparar: number
  aEntregar: number
  /** 0 a 100, com uma casa. É o que a tela de situação pinta na barra. */
  percentualEntregue: number
}

export function situacaoDaLinha(linha: ProgressoDaLinha): SituacaoDaLinha {
  const { quantity, quantity_released, quantity_picked, quantity_delivered } = linha

  const estado: EstadoFisico =
    quantity_delivered >= quantity
      ? 'delivered'
      : quantity_picked >= quantity
        ? 'picked'
        : quantity_released >= quantity
          ? 'released'
          : 'pending'

  // Progresso acima do degrau exibido. `delivered` nunca é parcial: ele já é o
  // fim da escada, e não há degrau acima em que sobrar progresso.
  const parcial =
    estado === 'delivered'
      ? false
      : estado === 'picked'
        ? quantity_delivered > 0
        : estado === 'released'
          ? quantity_picked > 0
          : quantity_released > 0

  return {
    estado,
    parcial,
    aLiberar: quantity - quantity_released,
    aSeparar: quantity_released - quantity_picked,
    aEntregar: quantity_picked - quantity_delivered,
    // Divisão por zero não acontece: `ck_order_items_quantidade_positiva` (0016)
    // recusa linha com quantidade zero desde que o pedido existe.
    percentualEntregue: Math.round((quantity_delivered / quantity) * 1000) / 10,
  }
}

/**
 * O TETO de um ato, na linha em que ele vai ser lançado.
 *
 * É a mesma conta que o CHECK monótono da `0062` faz no banco, e a duplicação é
 * deliberada — as duas respondem perguntas diferentes. O CHECK garante que a
 * incoerência NUNCA entra, inclusive por script de carga que ninguém revisa;
 * esta função é o que permite dizer QUAL foi o excesso antes de tentar, e a
 * diferença aparece na resposta: sem ela o operador que pediu 8 receberia o
 * texto do Postgres sobre uma constraint, em inglês, com o nome da coluna.
 *
 * Quem manda é o banco. Se um dia as duas discordarem, a escrita falha e o
 * pedido não passa — que é a ordem certa de errar.
 */
export function tetoDoAto(ato: AtoFisico, linha: ProgressoDaLinha): number {
  const situacao = situacaoDaLinha(linha)
  return ato === 'release'
    ? situacao.aLiberar
    : ato === 'pick'
      ? situacao.aSeparar
      : situacao.aEntregar
}

/** A coluna de cache que cada ato incrementa. Um lugar só: montar o nome da
 *  coluna no chamador é por onde `pick` passaria a somar em `released`. */
export const COLUNA_DO_ATO = {
  release: 'quantity_released',
  pick: 'quantity_picked',
  deliver: 'quantity_delivered',
} as const satisfies Record<AtoFisico, string>

/**
 * O que falta para o ato ser possível, em PT-BR, ou `null` quando ele cabe.
 *
 * As três frases nomeiam o degrau que falta, e não o número: "separe antes de
 * entregar" diz o que fazer; "quantidade excede o disponível" manda o operador
 * adivinhar qual dos três degraus travou.
 */
export function recusaDoAto(
  ato: AtoFisico,
  quantidade: number,
  linha: ProgressoDaLinha,
): string | null {
  if (quantidade <= 0) return 'A quantidade do movimento tem de ser maior que zero.'

  const teto = tetoDoAto(ato, linha)
  if (quantidade <= teto) return null

  const restante = teto.toLocaleString('pt-BR')
  if (ato === 'release') {
    return `A liberação excede o que foi vendido nesta linha — restam ${restante}.`
  }
  if (ato === 'pick') {
    return `Só é possível separar o que foi liberado — restam ${restante} liberados.`
  }
  return `Só é possível entregar o que foi separado — restam ${restante} separados.`
}
