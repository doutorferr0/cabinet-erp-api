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
  // O PERFIL DE FAIXAS vem antes da família do colaborador, pelo motivo da grade
  // de participação: sem esta linha ele herda `colaboradores:gerenciar`, e quem
  // cadastra gente passaria a definir quanto ela ganha de comissão. São decisões
  // diferentes, e o legado as separa em telas diferentes.
  ['/api/employees/:id/commission-tiers', PERMISSAO_RESERVADA],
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

  // Operacional de venda.
  ['/api/quotes', 'orcamento:editar'],
  // A LIBERAÇÃO vem ANTES de `/api/orders`, e a ordem é a regra inteira: a
  // primeira entrada que casa o prefixo vence, então esta linha específica tem de
  // preceder a da família, senão liberar herdaria `pedidos:editar` e todo
  // vendedor liberaria peça para o galpão.
  //
  // **O prefixo está na forma do FASTIFY (`:id`), e não na do contrato (`{id}`),
  // porque é a do Fastify que roda:** `classificar` recebe `req.routeOptions.url`.
  // Esta é a PRIMEIRA linha da matriz com parâmetro, então até aqui as duas formas
  // coincidiam e a diferença não tinha como aparecer — escrita como `{id}`, ela
  // passaria na guarda (que varre o contrato) e nunca casaria em produção, e a
  // liberação herdaria `pedidos:editar` em silêncio. `tests/papeis.test.ts`
  // converte uma na outra ao varrer, como `tests/auditoria.test.ts` já fazia.
  //
  // **Só ela.** Separar (`/pick`) e entregar (`/api/deliveries/...`) caem em
  // `pedidos:editar` de propósito — são execução do que já foi autorizado, e o
  // gate delas é o CHECK monótono da `0062`, que não olha papel nenhum.
  ['/api/orders/:id/items/:lineNumber/release', 'venda:liberar-entrega'],
  // A GRADE DE PARTICIPAÇÃO vem ANTES da família do pedido, e a linha é a dívida
  // que a FASE A do G8 deixou escrita: sem ela, `/api/orders/:id/participants`
  // casa `/api/orders` e herda `pedidos:editar` — o Vendedor gravaria o PRÓPRIO
  // percentual de comissão. Enquanto a operação respondia 501 era inofensivo;
  // com o handler ligado (api#118, FASE B) é escrita de dinheiro.
  //
  // Fica em `sistema:administrar` porque é a MESMA exigência de `/api/commissions`
  // e `/api/technical-reserves` — quem edita participação decide quanto sai do
  // caixa para quem indicou a venda, e o erro só aparece no fechamento, quando o
  // título já nasceu. O contrato pede "admin ou superior, e é INTERINO"; a
  // permissão nomeada é decisão do modelo por AÇÃO, e escolher aqui uma das
  // existentes (`pedidos:editar`, `parceiros:editar`) seria decidir por um trilho
  // de comissão quem mexe no rateio dos outros.
  ['/api/orders/:id/participants', PERMISSAO_RESERVADA],
  ['/api/orders', 'pedidos:editar'],
  // O ROMANEIO é da família do pedido, e não uma sua: quem carrega o caminhão é
  // quem atende, e exigir permissão própria para fechar entrega poria a expedição
  // parada esperando quem tem o papel. A `0062` já impede o que importa — fechar
  // sem dizer quando e para quem, e lançar item que ninguém separou.
  ['/api/deliveries', 'pedidos:editar'],
  // A FILA DE SEPARAÇÃO é família própria porque o CAMINHO é próprio
  // (`/api/picking-queue`, e não um sub-recurso do pedido) — e caminho de domínio
  // sem linha cai em `sistema:administrar`, que fecharia a fila para o galpão
  // inteiro.
  //
  // Declara `pedidos:editar` mesmo NÃO tendo escrita nenhuma: a coluna da direita
  // é a exigência para ESCREVER, e leitura nunca passa por permissão — o
  // `Visualizador` lê a fila como lê o resto da empresa em que tem vínculo. A
  // ação existe aqui para o dia em que a fila ganhar uma escrita (marcar
  // separado em lote é o candidato óbvio), e é a mesma do documento de que ela é
  // derivada.
  ['/api/picking-queue', 'pedidos:editar'],

  // --- HERDADAS do `sync:contract`, e de trilhos que não são este ------------
  //
  // O contrato é cópia e não se escolhe aos pedaços: trazer a entrega trouxe
  // PERFIL DE CUSTO (`web#335`) e COMISSÕES (`web#337`) junto. Nenhuma delas tem
  // módulo, tabela ou handler no api — as 18 operações respondem 501, nomeadas
  // em `AINDA_SEM_HANDLER` e em `PENDENTES`.
  //
  // **Nascem em `sistema:administrar`, que é o mesmo efeito de não ter linha —**
  // caminho de domínio sem entrada já cai ali. O que a linha acrescenta não é
  // política, é DONO: escolher a permissão de um módulo alheio seria palpite, e
  // a `api#176` já pagou esse palpite uma vez. Quem implementar decide, e trocar
  // esta linha é uma linha.
  // IMPRESSÃO e ETIQUETAS. As três chegaram FECHADAS pela api#198, que
  // sincronizou o contrato e escreveu, com razão, que decidir a permissão de um
  // módulo alheio seria palpite — *"quem implementar decide, e trocar esta linha
  // é uma linha"*. É a api#163 (G10) implementando, e esta é a linha.
  //
  // As duas que TÊM escrita passam a exigir `impressao:configurar`. A ação é a
  // mesma nas duas porque o poder é o mesmo: decidir como a empresa aparece no
  // papel que sai porta afora — o título do orçamento, as cláusulas comerciais
  // que o cliente assina, e a medida do rolo de etiqueta.
  ['/api/label-layouts', 'impressao:configurar'],
  ['/api/print-settings', 'impressao:configurar'],
  // O TIMBRE (`web#373`). Mesma ação que as duas de cima, e pelo mesmo motivo:
  // decidir como a empresa aparece no papel que sai porta afora. Aqui isso é
  // literal — razão social, CNPJ e Inscrição Estadual no alto de toda página.
  //
  // **É a primeira escrita deste repo numa tabela GLOBAL sem RLS.** `tenants`
  // não tem política nenhuma (a `0068` deixou o achado escrito), então esta
  // linha da matriz e o `WHERE id = req.empresaAtiva` de `gravarTimbre` são as
  // duas únicas coisas entre um `PUT` e o timbre da vizinha. Nas outras famílias
  // o banco seria a terceira; nesta, não é.
  ['/api/company-letterhead', 'impressao:configurar'],
  // `/api/labels` CONTINUA fechada, e não por falta de dono: a única operação
  // dela é `GET .../print`. Esta coluna governa ESCRITA, e a borda nem consulta
  // o papel num GET — mesmo desenho de `/api/reports`. Não é aqui que a
  // permissão de IMPRIMIR vai morar; ela precisa de mecanismo próprio, e ele
  // entra com o motor de render (fase B).
  ['/api/labels', PERMISSAO_RESERVADA],
  ['/api/commissions', 'sistema:administrar'],
  ['/api/technical-reserves', 'sistema:administrar'],
  ['/api/goods-receipts', 'sistema:administrar'],
  // **AS TRES DE PRECO SAEM DE `sistema:administrar` NESTE PR**, e e o ciclo que
  // o comentario acima descreve funcionando: elas nasceram fechadas porque
  // ninguem tinha o modulo, e agora tem. Trocar a linha era uma linha.
  //
  // As TRES com a MESMA exigencia, e nao uma para cada: tabela, indice e deducoes
  // sao os tres fatores do mesmo numero — quem edita a cascata move o preco final
  // exatamente como quem edita o indice. Seriam tres checkboxes que so funcionam
  // marcados juntos.
  //
  // `/api/cost-profiles` entra junto mesmo com os handlers dela ainda em 501: a
  // TABELA existe desde a `0082` (o indice aponta para ela), e a exigencia de
  // escrita e a mesma no dia em que o trilho de CUSTO servir as rotas.
  //
  // **A tabela de preco e `/api/table-prices/{variantId}` e NAO
  // `/api/variants/{variantId}/table-prices`, e esta matriz e a razao.** Ela casa
  // por PREFIXO (primeiro que casa ganha), e o trecho que distinguiria a tabela de
  // `stock-movements`/`stock-balances` vem DEPOIS do parametro — prefixo nenhum
  // alcanca la. Aninhada, ela herdaria `estoque:movimentar`: quem movimenta
  // estoque passaria a editar PRECO, em silencio.
  ['/api/cost-profiles', 'precos:gerenciar'],
  ['/api/price-indexes', 'precos:gerenciar'],
  ['/api/table-prices', 'precos:gerenciar'],
  ['/api/crm', 'crm:editar'],
  // O mesmo do colaborador, do outro lado: sem a linha, o perfil de participação
  // do profissional herda `parceiros:editar` — o Vendedor cadastra o arquiteto que
  // indicou a venda e, de quebra, escolhe o percentual dele.
  ['/api/partners/:id/commission-tiers', PERMISSAO_RESERVADA],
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
  // COMPRAS (web#316, handlers na api#162). A linha que estava aqui dizia que a
  // ação `compras:editar` "entra junto dos handlers, para não criar hoje um poder
  // que não alcança operação nenhuma" — os handlers chegaram, e ela entrou.
  //
  // O contrato a nomeia nas duas criações: "**Permissão: `compras:editar`.** Não
  // é `pedidos:editar` (que é o pedido de VENDA) nem `estoque:movimentar`".
  //
  // **`/api/purchases` fica com a mesma linha embora só tenha GET**, e é de
  // propósito: esta coluna governa ESCRITA, então nenhuma das duas consultas
  // passa por ela hoje. O dia em que a família ganhar escrita, ela nasce com o
  // poder da família a que pertence — em vez de cair no fechamento por omissão e
  // parar de funcionar para todo mundo menos `owner`/`admin`.
  ['/api/purchase-orders', 'compras:editar'],
  ['/api/purchase-requests', 'compras:editar'],
  ['/api/purchases', 'compras:editar'],
  ['/api/permissions', PERMISSAO_RESERVADA],
  ['/api/projects', PERMISSAO_RESERVADA],
  ['/api/dashboard', PERMISSAO_RESERVADA],
  // MULTIEMPRESA (`web#374`), herdada pelo `sync:contract` desta PR. `/api/tenants`
  // é o CRUD da EMPRESA, e reservá-la não é inércia: quem cria ou desativa
  // empresa muda o alcance do isolamento de todo mundo — é a decisão que fica
  // acima de qualquer papel de fábrica, do mesmo jeito que `/api/permissions`.
  // A família responde 501; a linha entra agora porque a matriz não distingue
  // "reservada por decisão" de "ninguém declarou".
  ['/api/tenants', PERMISSAO_RESERVADA],
  // ═══ HERDADAS pelo `sync:contract` desta PR — 25 operações de DOIS trilhos ═══
  //
  // O contrato é CÓPIA e não se escolhe aos pedaços: sincronizá-lo para publicar
  // as três rotas do G10 trouxe a família inteira das outras duas. Nenhuma tem
  // módulo, tabela nem handler no api, e todas respondem 501.
  //
  // **As dezesseis nascem FECHADAS, e a linha não decide política.** Sem ela o
  // efeito seria idêntico — caminho sem linha cai em `PERMISSAO_RESERVADA` pelo
  // ramo logo abaixo. O que a linha acrescenta é o DONO: escolher aqui uma das
  // ações existentes seria, por um trilho de impressão, decidir quem mexe no
  // caixa dos outros. Quem implementar troca a linha, e trocar é uma linha.
  //
  // CICLO DE CREDENCIAL / suporte da plataforma (`web#366`).
  ['/api/platform/support-grants', PERMISSAO_RESERVADA],
  // FINANCEIRO e CAIXA (G7, `web#340`/`web#358`). Título, parcela, baixa,
  // movimento de caixa, transferência — e os três cadastros de apoio
  // (`bank-accounts`, `cash-registers`, `payment-modes`), que só publicam GET
  // hoje mas entram com a linha para não caírem no fechamento por omissão no dia
  // em que ganharem escrita. Mesmo argumento de `/api/purchases`, acima.
  ['/api/financial-titles', PERMISSAO_RESERVADA],
  ['/api/financial-installments', PERMISSAO_RESERVADA],
  ['/api/financial-settlements', PERMISSAO_RESERVADA],
  ['/api/cash-movements', PERMISSAO_RESERVADA],
  ['/api/cash-transfers', PERMISSAO_RESERVADA],
  ['/api/bank-accounts', PERMISSAO_RESERVADA],
  ['/api/cash-registers', PERMISSAO_RESERVADA],
  ['/api/payment-modes', PERMISSAO_RESERVADA],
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
