/**
 * Que exigência cada caminho do contrato carrega.
 *
 * A regra é por CAMINHO e não por operação, de propósito: operação nova num
 * caminho já conhecido nasce com a mesma exigência, sem ninguém lembrar de
 * cadastrá-la. E fica aqui, e não numa anotação no contrato, porque o contrato é
 * do front — política de acesso do servidor não é assunto dele.
 */

import type { Papel } from '../auth/papeis.ts'

export type Exigencia = {
  /** Não precisa de sessão. Só prova de vida, entrar e sair. */
  publica: boolean
  /** Rota de domínio: precisa de empresa e é bloqueada por `mustChangePassword`. */
  dominio: boolean
  /**
   * Papel MÍNIMO para ESCREVER neste caminho. `null` fora do domínio.
   *
   * Leitura não entra aqui: quem tem vínculo lê tudo da empresa em que tem
   * vínculo, e `viewer` existe exatamente para isso. Esconder leitura por papel
   * seria outra decisão, e ela não foi tomada — o RLS já garante que "tudo" é
   * só o da empresa declarada.
   */
  papelParaEscrever: Papel | null
}

/**
 * A matriz, por FAMÍLIA de caminho. Decidida com o user em 2026-08-19.
 *
 *   `viewer`          só leitura — não aparece aqui porque não escreve em lugar
 *                     nenhum, e é isso que a ausência quer dizer.
 *   `operator-sales`  quem vende: orçamento, pedido, CRM, parceiro, agenda,
 *                     tarefa. **Fora** do cadastro-mestre.
 *   `operator-full`   o acima + catálogo e estoque — o cadastro que vale para o
 *                     grupo inteiro, onde o erro de um vaza para todo mundo.
 *   `admin`           o acima + colaborador e vínculo: quem dá acesso.
 *   `owner`           tudo.
 *
 * A primeira entrada que casar o PREFIXO vence, então a ordem importa: o mais
 * específico vem antes. Prefixo e não igualdade porque `/api/quotes/{id}/cancel`
 * é a mesma política de `/api/quotes` — se cada sufixo precisasse de linha
 * própria, a rota nova é que ficaria sem.
 */
const MATRIZ: ReadonlyArray<readonly [string, Papel]> = [
  // Quem dá acesso a quem. Vínculo é o que decide o papel dos outros, então ele
  // não pode ser escrito por quem o papel limita.
  ['/api/employees', 'admin'],
  // Lookups são do grupo: setor, cargo, unidade. Sem escrita no contrato de hoje
  // — a linha existe para que a primeira já nasça no lugar certo.
  ['/api/catalog-lookups', 'admin'],

  // Cadastro-mestre: produto, variante e estoque valem para a organização
  // inteira, e o preço/saldo por empresa pende deles.
  ['/api/products', 'operator-full'],
  ['/api/variants', 'operator-full'],

  // Operacional de venda.
  ['/api/quotes', 'operator-sales'],
  ['/api/orders', 'operator-sales'],
  ['/api/crm', 'operator-sales'],
  ['/api/partners', 'operator-sales'],
  // A OBRA do cliente. Fica com quem vende, e não no cadastro-mestre, porque ela
  // nasce DENTRO da venda: o orçamento é que pergunta onde o móvel vai. Exigir
  // `operator-full` faria o vendedor parar no meio do atendimento para pedir que
  // outra pessoa cadastrasse o endereço do cliente dele.
  ['/api/works', 'operator-sales'],
  ['/api/activities', 'operator-sales'],
  ['/api/tasks', 'operator-sales'],
  ['/api/todos', 'operator-sales'],
  // A OBRA do cliente — o canteiro que a venda referencia. Entra aqui e não no
  // cadastro-mestre porque é dado de uma venda específica, como o orçamento e o
  // pedido, e quem cria obra é quem está vendendo.
  //
  // A linha nasce NESTE commit porque foi ele que sincronizou o contrato: a regra
  // do repo é que família nova de `/api` sem papel declarado reprova em
  // `tests/papeis.test.ts`, e a bateria varre o `openapi-v1.json`. **A decisão é
  // da issue #42 (Obra), não desta** — trocar o papel é uma linha, e é lá que
  // está o contexto para trocá-lo. `owner` não serve de espera: o bucket `owner`
  // abaixo é para família SEM escrita no contrato, e `/api/works` já publica
  // `CreateWork` e `UpdateWork`.
  ['/api/works', 'operator-sales'],

  // Sem escrita no contrato de hoje, e sem decisão de produto sobre quem
  // escreveria. Nascem FECHADAS: o dia em que a operação de escrita aparecer, a
  // conta é de quem a criou abrir a linha de propósito — não de quem esqueceu.
  ['/api/projects', 'owner'],
  ['/api/dashboard', 'owner'],
]

export function classificar(caminho: string): Exigencia {
  if (caminho.startsWith('/health')) {
    return { publica: true, dominio: false, papelParaEscrever: null }
  }
  // Entrar e sair não podem exigir estar dentro.
  if (caminho === '/auth/login' || caminho === '/auth/logout') {
    return { publica: true, dominio: false, papelParaEscrever: null }
  }
  // O resto de `/auth` exige sessão mas NÃO é domínio: trocar a senha precisa
  // funcionar exatamente quando `mustChangePassword` está bloqueando o resto. E
  // não carrega papel: trocar a PRÓPRIA senha e escolher a PRÓPRIA empresa ativa
  // não são poder sobre dado de ninguém.
  if (caminho.startsWith('/auth')) {
    return { publica: false, dominio: false, papelParaEscrever: null }
  }
  return { publica: false, dominio: true, papelParaEscrever: papelDaFamilia(caminho) }
}

/**
 * Caminho de domínio sem linha na matriz cai em `owner` — fecha, não abre.
 *
 * Um `null` aqui viraria "sem exigência", e a rota esquecida entraria liberada
 * para `viewer`. Fechado ela para de funcionar para todo mundo menos o dono, o
 * que é ruidoso e rápido de achar; aberta ela funciona perfeitamente e cala.
 * `tests/papeis.test.ts` reprova antes disso, varrendo o contrato — este ramo é
 * a rede embaixo, não o plano.
 */
function papelDaFamilia(caminho: string): Papel {
  return MATRIZ.find(([prefixo]) => caminho.startsWith(prefixo))?.[1] ?? 'owner'
}

/** Só para a guarda: o caminho tem linha própria na matriz? */
export function temLinhaNaMatriz(caminho: string): boolean {
  return MATRIZ.some(([prefixo]) => caminho.startsWith(prefixo))
}
