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
/** Uma linha da matriz: o PREFIXO do caminho e o papel mínimo para escrever nele. */
export type EntradaDaMatriz = readonly [prefixo: string, papel: Papel]

/**
 * Exportada por causa da GUARDA, e é uma decisão, não um vazamento.
 *
 * Duas entradas com o mesmo prefixo — ou uma específica DEPOIS de outra que já a
 * cobre — não são observáveis pelo comportamento: `classificar` devolve a mesma
 * resposta com e sem a linha inalcançável. Aconteceu em 2026-08-20, com
 * `/api/works` declarado duas vezes por duas PRs que mergearam com quatro
 * minutos de diferença, e a suíte inteira ficou verde.
 *
 * A alternativa era o teste casar as linhas por expressão regular sobre o texto
 * deste arquivo, e essa é a guarda que morre em silêncio: no dia em que a
 * expressão parasse de casar, ela acharia zero entrada e ficaria verde para
 * sempre. Exportar a lista é o que permite conferir DADO.
 *
 * Ler daqui de fora é leitura; a política continua sendo decidida por
 * `classificar`.
 */
export const MATRIZ: ReadonlyArray<EntradaDaMatriz> = [
  // Quem dá acesso a quem. Vínculo é o que decide o papel dos outros, então ele
  // não pode ser escrito por quem o papel limita.
  ['/api/employees', 'admin'],

  // Cadastro-mestre: produto, variante e estoque valem para a organização
  // inteira, e o preço/saldo por empresa pende deles.
  ['/api/products', 'operator-full'],
  ['/api/variants', 'operator-full'],
  // O DEPÓSITO fica com `admin`, e não com quem movimenta: criar ou desativar
  // depósito muda a leitura de saldo de TODO mundo na empresa, e não é operação
  // de atendimento. A linha nasce junto de `/api/employees` pela mesma razão que
  // aquela nasceu — quem redesenha o mapa não é quem anda por ele.
  //
  // **É interino, e o contrato diz isso na descrição de `CreateStockLocation`:**
  // vira a permissão nomeada `depositos:gerenciar` quando o modelo por AÇÃO
  // (api#84) entregar. Enquanto a matriz for por PAPEL, `admin` é o piso.
  //
  // Precisa vir ANTES de `/api/variants`? Não: são famílias disjuntas, e
  // `/api/variants/{id}/stock-balances` é LEITURA — papel não filtra leitura.
  ['/api/stock-locations', 'admin'],
  // As LISTAS DE APOIO entram aqui pelo mesmo critério, e a linha desceu para
  // este bloco em 2026-08-20 para que ele fique visível (issue #66). Ela nasceu
  // em `admin` quando não havia escrita no contrato — "nasce FECHADA", a regra
  // do bloco de baixo, que funcionou. A segunda metade dela é que faltou: a
  // escrita chegou na #38 e ninguém abriu a linha de propósito, então `admin`
  // era herança, não decisão.
  //
  // Decidido com o user: `operator-full`. `catalog_lookups` é tabela GLOBAL —
  // sem `tenant_id` e sem RLS, e a `0022` diz isso por escrito. Um nome digitado
  // errado no `+...` não fica na empresa de quem errou: reaparece no combo de
  // todas elas, nas 19 telas, e o RLS não recorta nada porque não há coluna a
  // recortar. Isso é, palavra por palavra, o critério de `operator-full` — "o
  // cadastro que vale para o grupo inteiro, onde o erro de um vaza para todo
  // mundo" —, o mesmo que já põe `/api/products` e `/api/variants` aqui.
  //
  // NÃO é `operator-sales`, e o argumento da OBRA (abaixo) é justamente o que
  // mostra por quê: ele vale lá porque obra TEM `tenant_id`, e o erro fica dentro
  // do tenant de quem errou. Aqui não fica.
  ['/api/catalog-lookups', 'operator-full'],

  // PAPÉIS E PERMISSÕES (api#84), publicados pela web#301 e ainda sem handler
  // aqui — as duas famílias respondem 501, e a linha existe porque a guarda de
  // COBERTURA da matriz não pergunta se a rota está implementada: ela pergunta
  // se alguém DECIDIU o papel. Sem linha, a família cairia em `owner` por
  // omissão — que fecha, mas por acidente.
  //
  // `admin` é a mesma companhia de `/api/employees`, e pelo mesmo motivo: quem
  // define papel não pode ser limitado pelo papel que define. A PR#86 (fase 1 da
  // #84) é quem confirma ou corrige estas duas ao trazer os handlers.
  ['/api/roles', 'admin'],
  ['/api/permissions', 'admin'],

  // Operacional de venda.
  ['/api/quotes', 'operator-sales'],
  ['/api/orders', 'operator-sales'],
  ['/api/crm', 'operator-sales'],
  ['/api/partners', 'operator-sales'],
  // A OBRA do cliente. Fica com quem vende, e não no cadastro-mestre, porque ela
  // nasce DENTRO da venda: o orçamento é que pergunta onde o móvel vai. Exigir
  // `operator-full` faria o vendedor parar no meio do atendimento para pedir que
  // outra pessoa cadastrasse o endereço do cliente dele.
  //
  // Esta linha existiu DUAS vezes na `main` por um dia: a PR#47 (que trouxe o
  // contrato) e a PR#48 (que trouxe a rota) declararam a mesma família, em
  // pontos diferentes do arquivo, e o merge das duas não viu conflito. Não
  // mudava o resultado — `find` devolve a primeira e as duas diziam
  // `operator-sales` —, e é justamente por isso que precisava sumir: com duas
  // linhas, mudar o papel na de baixo não muda nada e ninguém descobre por quê.
  ['/api/works', 'operator-sales'],
  ['/api/activities', 'operator-sales'],
  ['/api/tasks', 'operator-sales'],
  ['/api/todos', 'operator-sales'],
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
