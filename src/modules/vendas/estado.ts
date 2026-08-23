/**
 * A MÁQUINA DE ESTADOS do documento de venda, numa tabela só.
 *
 * O ciclo do pedido tem três estados e cinco ações, e a pergunta "esta ação vale
 * neste estado?" tem quinze respostas. Espalhadas por `if` dentro de cada
 * handler, quatorze delas ficariam certas e a décima quinta ficaria esquecida —
 * e a esquecida não aparece como erro, aparece como **200**: o documento
 * encerrado aceita a alteração, e quem lê depois não tem como saber que ela
 * entrou fora de hora.
 *
 * Por isso a matriz é DADO, e não código. Ela se lê de uma vez, a bateria a
 * percorre célula a célula (`tests/ciclo-de-venda.test.ts`), e ação nova obriga
 * a preencher a coluna inteira — TypeScript reprova o `Record` incompleto antes
 * de o teste rodar.
 *
 * ## Por que `concluded` é estado, e não a data que o legado guarda
 *
 * `Ven_DataFechaVenda` é `date` no Softlux, carimbada pelo `FrmFecha_projeto`, e
 * `Ven_Situacao` continua `A`. Quem lê a tabela não distingue pedido em
 * andamento de pedido encerrado sem interpretar uma data — e cada relatório de
 * lá interpreta à sua maneira. Aqui a conclusão fecha o documento para escrita,
 * e isso é o que um ESTADO faz. `closed_at` continua existindo, com o papel que
 * sempre teve: a data.
 *
 * ## O que esta matriz NÃO decide
 *
 * Papel e permissão — quem pode concluir é a borda quem responde, antes daqui
 * (`classificacao.ts`). E a pré-condição de ENTREGA que o `FrmFecha_projeto`
 * tem ("todas as entregas fechadas, ou força com permissão") não está aqui
 * porque entrega não existe neste servidor: não há tabela, não há rota, não há
 * contrato. Escrever a célula agora seria escrever uma regra que sempre passa —
 * a forma mais cara de fingir que a trava existe.
 */

import { conflito, TIPO } from '../../core/http/problema.ts'

/** Os três estados de `orders.status`. O CHECK da `0037` tem estes e mais nenhum. */
export type EstadoDoPedido = 'active' | 'concluded' | 'cancelled'

/** As ações que perguntam à matriz antes de tocar no documento. */
export type AcaoDoCiclo = 'edit' | 'cancel' | 'conclude' | 'demo-return' | 'transfer'

/**
 * A célula: `null` quando a ação vale, ou a frase da recusa.
 *
 * A frase é do OPERADOR, não do log: ela sai em `detail` do problem+json e é o
 * que a tela imprime. Por isso ela diz o que aconteceu com o documento, e não
 * qual transição a matriz recusou.
 */
type Celula = string | null

/**
 * Quinze células, escritas por extenso.
 *
 * **Nenhuma linha é "tudo proibido" por atalho.** `cancelled` e `concluded`
 * recusam as cinco, e mesmo assim cada uma tem a sua frase: "pedido cancelado" e
 * "pedido concluído" mandam o operador para saídas diferentes, e uma mensagem
 * genérica ("operação inválida") o mandaria para o suporte.
 */
export const MATRIZ: Record<EstadoDoPedido, Record<AcaoDoCiclo, Celula>> = {
  active: {
    edit: null,
    cancel: null,
    conclude: null,
    'demo-return': null,
    transfer: null,
  },
  concluded: {
    edit: 'Pedido concluído não aceita alteração.',
    // Cancelar concluído NÃO é permitido, e a alternativa foi considerada: o
    // legado deixa (`ven_situacao='C'` sobrescreve qualquer coisa). Aqui não,
    // porque conclusão é o ponto em que o documento vira histórico — e histórico
    // que muda de situação depois é o que faz dois relatórios do mesmo mês darem
    // números diferentes conforme o dia em que rodaram.
    cancel: 'Pedido concluído não se cancela. O documento já é histórico.',
    conclude: 'Pedido já está concluído.',
    'demo-return': 'Pedido concluído não recebe devolução.',
    transfer: 'Pedido concluído não troca de profissional.',
  },
  cancelled: {
    edit: 'Pedido cancelado não aceita alteração.',
    cancel: 'Pedido já está cancelado.',
    conclude: 'Pedido cancelado não se conclui.',
    // O cancelamento já devolveu o que tinha saído; uma segunda devolução
    // somaria a peça ao saldo duas vezes.
    'demo-return': 'Pedido cancelado não recebe devolução.',
    transfer: 'Pedido cancelado não troca de profissional.',
  },
}

/**
 * Recusa a ação quando a matriz a proíbe. Não devolve nada: quem passa, segue.
 *
 * **A URN é a mesma para as onze recusas** (`transicao-invalida`), e o contrato
 * explica por quê: a saída da tela é a mesma nos onze casos — reler o documento,
 * porque o estado que ela mostra é passado. URN por transição multiplicaria o
 * vocabulário sem dar à tela uma decisão nova. Quem tem saída PRÓPRIA sai daqui:
 * a demonstração em aberto tem URN só dela, porque ali o operador resolve com
 * dois cliques em vez de recarregar.
 */
export function exigirTransicao(estado: string, acao: AcaoDoCiclo): void {
  const linha = MATRIZ[estado as EstadoDoPedido]
  // Estado que a matriz não conhece é defeito de dado, não pedido inválido: o
  // CHECK do banco não deixaria chegar aqui. Recusar é a leitura conservadora —
  // deixar passar seria escrever sobre linha que ninguém sabe o que é.
  if (linha === undefined) {
    throw conflito('Situação do pedido desconhecida.', TIPO.transicaoInvalida)
  }
  const recusa = linha[acao]
  if (recusa !== null) throw conflito(recusa, TIPO.transicaoInvalida)
}
