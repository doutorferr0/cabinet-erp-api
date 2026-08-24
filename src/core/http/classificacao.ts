/**
 * Que exigência cada caminho do contrato carrega.
 *
 * A regra é por CAMINHO e não por operação, de propósito: operação nova num
 * caminho já conhecido nasce com a mesma exigência, sem ninguém lembrar de
 * cadastrá-la. E fica aqui, e não numa anotação no contrato, porque o contrato é
 * do front — política de acesso do servidor não é assunto dele.
 */

import { PERMISSAO_RESERVADA, type Permissao } from '../auth/permissoes.ts'

export type Exigencia = {
  /** Não precisa de sessão. Só prova de vida, entrar e sair. */
  publica: boolean
  /** Rota de domínio: precisa de empresa e é bloqueada por `mustChangePassword`. */
  dominio: boolean
  /**
   * A AÇÃO que o papel do vínculo precisa conter para ESCREVER neste caminho.
   * `null` fora do domínio.
   *
   * Era `papelParaEscrever: Papel` até 2026-08-22 — um degrau da escala linear,
   * comparado por `alcanca()`. Virou permissão por decisão do user (issue #84):
   * o papel deixou de ser um número e passou a ser um conjunto de ações que o
   * admin monta por checkbox, e "papel mínimo" não é pergunta que se faça a um
   * conjunto.
   *
   * Leitura não entra aqui: quem tem vínculo lê tudo da empresa em que tem
   * vínculo, e `Visualizador` existe exatamente para isso. Esconder leitura por
   * permissão seria outra decisão, e ela não foi tomada — o RLS já garante que
   * "tudo" é só o da empresa declarada.
   */
  permissaoParaEscrever: Permissao | null
}

/**
 * A matriz, por FAMÍLIA de caminho. Decidida com o user em 2026-08-19, e
 * reescrita em 2026-08-22 (issue #84): as MESMAS famílias, com a coluna da
 * direita trocada de degrau da escala para AÇÃO do catálogo.
 *
 * A tradução foi uma a uma, e é ela que sustenta a compat — `tests/permissoes.
 * test.ts` congela a matriz antiga e cobra que cada um dos cinco papéis escreva
 * exatamente onde escrevia antes:
 *
 *   `operator-sales`  virou o template Vendedor, com as sete ações de venda.
 *   `operator-full`   virou Operação completa: as sete + `produtos:editar` e
 *                     `estoque:movimentar`, o cadastro-mestre que vale para o
 *                     grupo inteiro.
 *   `admin` e `owner` viraram papel de SISTEMA, que alcança tudo — inclusive as
 *                     duas famílias que a escala reservava só ao `owner`.
 *   `viewer`          virou Visualizador, sem ação nenhuma, e a ausência é o
 *                     papel: leitura nunca passou por permissão.
 *
 * A primeira entrada que casar o PREFIXO vence, então a ordem importa: o mais
 * específico vem antes. Prefixo e não igualdade porque `/api/quotes/{id}/cancel`
 * é a mesma política de `/api/quotes` — se cada sufixo precisasse de linha
 * própria, a rota nova é que ficaria sem.
 */
/** Uma linha da matriz: o PREFIXO do caminho e a ação exigida para escrever nele. */
export type EntradaDaMatriz = readonly [prefixo: string, permissao: Permissao]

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
  ['/api/employees', 'colaboradores:gerenciar'],
  // O CRUD de papéis entra na MESMA família de "quem dá acesso a quem", e por
  // decisão: criar papel é criar poder, e quem pode montar um papel com
  // `colaboradores:gerenciar` pode se dar o acesso que quiser. Uma permissão
  // própria (`papeis:gerenciar`) separaria as duas coisas na tela sem separá-las
  // na prática — quem tem uma consegue a outra em dois cliques.
  //
  // Consequência declarada: nenhum template de FÁBRICA contém esta ação, então
  // hoje só `owner` e `admin` (papel de sistema, `grants_all`) escrevem em
  // `/api/roles`. É o que o contrato descreve quando diz que a tela de papéis é
  // do admin.
  ['/api/roles', 'colaboradores:gerenciar'],

  // Cadastro-mestre: produto, variante e estoque valem para a organização
  // inteira, e o preço/saldo por empresa pende deles.
  ['/api/products', 'produtos:editar'],
  ['/api/variants', 'estoque:movimentar'],
  // O DEPÓSITO não fica com quem movimenta: criar ou desativar depósito muda a
  // leitura de saldo de TODO mundo na empresa, e não é operação de atendimento.
  //
  // **É a permissão que a #84 previu e não pôde criar** — `permissoes.ts` diz,
  // por escrito, que `depositos:gerenciar` "nasce com a issue #79 fase 2", e
  // nasceu aqui: permissão sem caminho que a exija é fantasia de catálogo, e até
  // este PR não havia caminho. A decisão 4 do user (2026-08-22) pedia `admin`
  // como piso INTERINO enquanto a matriz fosse por papel; a matriz virou
  // conjunto de ações antes de o interino chegar, então ele não chegou a existir.
  //
  // Nenhum template de fábrica a concede: `Proprietário` e `Administrador`
  // alcançam por `grants_all`, e `Operação completa` movimenta estoque sem
  // redesenhar o galpão.
  ['/api/stock-locations', 'depositos:gerenciar'],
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
  ['/api/catalog-lookups', 'lookups:gerenciar'],
  // As duas do PAGAMENTO, e as duas com a mesma exigência de propósito: a
  // condição e a política são a mesma decisão vista de dois lados — cadastrar um
  // 12× e subir o teto para 12 têm exatamente o mesmo efeito na tela de quem
  // vende, e separá-las daria a impressão de que uma é mais barata que a outra.
  ['/api/payment-terms', 'pagamento:gerenciar'],
  ['/api/installment-policy', 'pagamento:gerenciar'],
  // O perfil de CUSTO do fornecedor. Mesma família de "quem decide o que a casa
  // pode oferecer" das duas de cima, com permissão própria — ver
  // `permissoes.ts`. A LEITURA (listar, detalhar e SIMULAR) não passa por aqui:
  // quem tem vínculo lê tudo da empresa, e é para isso que `Visualizador`
  // existe. `SimulateCostProfile` é `POST` e não escreve nada, então esconder a
  // simulação atrás da permissão de escrita negaria a conta a quem pode ver o
  // preço — sem esconder o preço.
  ['/api/cost-profiles', 'custo:gerenciar'],

  // COMISSOES (G8) e RESERVA TECNICA, herdadas do `sync:contract` desta PR — o
  // front publicou as seis familias depois da web#335, e caminho de dominio sem
  // linha aqui e o que esta guarda reprova.
  //
  // Nascem com a permissao RESERVADA, e isso NAO e palpite: e a regra escrita do
  // repo — familia nova fecha, para que caminho esquecido pare de funcionar em
  // vez de funcionar calado. Escolher `pedidos:editar` ou `colaboradores:
  // gerenciar` aqui seria decidir, por um trilho de PRECO, quem pode mexer no
  // rateio de comissao dos outros — e foi assim que `compras:editar` quase
  // entrou num template de fabrica por palpite.
  //
  // Consequencia declarada: hoje so `owner` e `admin` (papel de sistema,
  // `grants_all`) escreveriam nelas — e as seis respondem 501 de qualquer forma.
  // Quem implementar o modulo troca estas seis linhas de proposito. Dono: api#118.
  ['/api/technical-reserves', PERMISSAO_RESERVADA],
  ['/api/commissions', PERMISSAO_RESERVADA],
  // Segunda rodada de divida herdada: recebimento (G3), separacao/entrega (G4)
  // e o INDICE de preco (metade VENDA do G9, saida por outro assento). Mesmo
  // criterio das duas de cima — nascem FECHADAS, e quem implementar o modulo
  // troca a linha de proposito.
  //
  // `/api/price-indexes` e `/api/table-prices` sao as que mais pedem cuidado:
  // elas decidem o PRECO DE VENDA, e a permissao delas conversa com
  // `custo:gerenciar` deste trilho — mas quem decide isso e quem entrega a
  // metade VENDA, com a tela na frente.
  ['/api/goods-receipts', PERMISSAO_RESERVADA],
  ['/api/picking-queue', PERMISSAO_RESERVADA],
  ['/api/deliveries', PERMISSAO_RESERVADA],
  ['/api/price-indexes', PERMISSAO_RESERVADA],
  ['/api/table-prices', PERMISSAO_RESERVADA],

  // Operacional de venda.
  ['/api/quotes', 'orcamento:editar'],
  ['/api/orders', 'pedidos:editar'],
  ['/api/crm', 'crm:editar'],
  ['/api/partners', 'parceiros:editar'],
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
  ['/api/works', 'obras:editar'],
  ['/api/activities', 'atividades:editar'],
  ['/api/tasks', 'tarefas:editar'],
  ['/api/todos', 'tarefas:editar'],
  // Sem escrita no contrato de hoje, e sem decisão de produto sobre quem
  // escreveria. Nascem FECHADAS: o dia em que a operação de escrita aparecer, a
  // conta é de quem a criou abrir a linha de propósito — não de quem esqueceu.
  // Catálogo de permissões: GET e nada mais. Nasce FECHADA como as de baixo — o
  // dia em que existir escrita aqui (permissão criada em runtime), a conta é de
  // quem a criar abrir a linha de propósito. A LEITURA não passa por esta coluna
  // em momento nenhum: quem tem vínculo lê.
  // SERVIÇO. Nasceu FECHADA no `sync:contract` da api#103 porque não havia
  // decisão de produto sobre quem escreve — e a linha dizia, por escrito, que
  // `produtos:editar` era "o palpite óbvio, e palpite não é decisão".
  //
  // A decisão CHEGOU, e é do contrato: `CreateService` declara "**Papel:
  // `operator-full` ou superior**, a mesma linha de corte de `products` e
  // `catalog-lookups`". Então a linha abre com a permissão que JÁ desenha essa
  // linha de corte, em vez de uma `servicos:editar` nova que nenhum template de
  // fábrica concederia — permissão nova com o mesmo corte da velha não separa
  // poder nenhum, só cria um segundo lugar onde esquecer de conceder.
  //
  // Que serviço não SEJA produto (decisão 1 da web#308) é afirmação sobre a
  // MODELAGEM — sem variante, sem saldo, fora do kardex, e por isso tabela
  // própria na `0075`. Não é afirmação sobre quem pode mexer: os dois são
  // cadastro que os documentos de todo mundo congelam, e é esse o critério desta
  // coluna.
  ['/api/services', 'produtos:editar'],
  // RELATÓRIOS de gestão (web#314), herdados pelo mesmo sync. Dono: issue #111.
  // Fechada custa pouco aqui: as dez operações são GET, e esta coluna só governa
  // ESCRITA — nenhuma delas passa por ela. A LEITURA continua sendo "quem tem
  // vínculo lê", que é o desenho de todo o resto.
  ['/api/reports', PERMISSAO_RESERVADA],
  // COMPRAS (web#316/api#129). A fundação de dados está integrada, mas os 14
  // handlers ainda respondem 501. O contrato pede `compras:editar`; essa ação
  // entra junto dos handlers, para não criar hoje um poder que não alcança
  // operação nenhuma. Até lá a família nasce fechada.
  ['/api/purchase-orders', PERMISSAO_RESERVADA],
  ['/api/purchase-requests', PERMISSAO_RESERVADA],
  ['/api/purchases', PERMISSAO_RESERVADA],
  ['/api/permissions', PERMISSAO_RESERVADA],
  ['/api/projects', PERMISSAO_RESERVADA],
  ['/api/dashboard', PERMISSAO_RESERVADA],
]

export function classificar(caminho: string): Exigencia {
  if (caminho.startsWith('/health')) {
    return { publica: true, dominio: false, permissaoParaEscrever: null }
  }
  // Entrar e sair não podem exigir estar dentro.
  if (caminho === '/auth/login' || caminho === '/auth/logout') {
    return { publica: true, dominio: false, permissaoParaEscrever: null }
  }
  // O resto de `/auth` exige sessão mas NÃO é domínio: trocar a senha precisa
  // funcionar exatamente quando `mustChangePassword` está bloqueando o resto. E
  // não carrega papel: trocar a PRÓPRIA senha e escolher a PRÓPRIA empresa ativa
  // não são poder sobre dado de ninguém.
  if (caminho.startsWith('/auth')) {
    return { publica: false, dominio: false, permissaoParaEscrever: null }
  }
  return { publica: false, dominio: true, permissaoParaEscrever: permissaoDaFamilia(caminho) }
}

/**
 * Caminho de domínio sem linha na matriz cai em `sistema:administrar` — fecha,
 * não abre. É o mesmo desenho de antes, com o nome novo: era `owner`, o degrau
 * que nenhum outro alcançava, e virou a ação que nenhum papel montado por
 * checkbox pode conter.
 *
 * Um `null` aqui viraria "sem exigência", e a rota esquecida entraria liberada
 * para o Visualizador. Fechada, ela para de funcionar para todo mundo menos o
 * papel de sistema, o que é ruidoso e rápido de achar; aberta, ela funciona
 * perfeitamente e cala. `tests/papeis.test.ts` reprova antes disso, varrendo o
 * contrato — este ramo é a rede embaixo, não o plano.
 */
function permissaoDaFamilia(caminho: string): Permissao {
  return MATRIZ.find(([prefixo]) => caminho.startsWith(prefixo))?.[1] ?? PERMISSAO_RESERVADA
}

/** Só para a guarda: o caminho tem linha própria na matriz? */
export function temLinhaNaMatriz(caminho: string): boolean {
  return MATRIZ.some(([prefixo]) => caminho.startsWith(prefixo))
}
