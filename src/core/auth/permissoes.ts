/**
 * O CATÁLOGO de permissões — a lista fechada de AÇÕES que um papel pode conter.
 *
 * Decisão do user em 2026-08-22 (issue #84), que **supersede a escala linear**
 * de `papeis.ts`: o poder deixa de ser um número comparável (`viewer` < `admin`)
 * e passa a ser um CONJUNTO de ações. O papel deixa de ser um dos cinco valores
 * fixos e passa a ser algo que o admin da organização monta por checkbox.
 *
 * ## Quem é dono de quê
 *
 *   **O catálogo é do CÓDIGO.** Esta lista é fixa e versionada aqui; só dev
 *   acrescenta permissão, e ela nasce junto do caminho que a exige. É o conjunto
 *   de checkboxes que a tela da fase 2 vai desenhar.
 *
 *   **O papel é do BANCO.** `org_roles` + `org_role_permissions` (migração
 *   `0031`) guardam quais permissões cada papel tem. Quem cria papel é o admin,
 *   não a migração.
 *
 *   **A atribuição é do VÍNCULO.** `employee_company.role_id` é o lugar onde a
 *   pessoa recebe o papel, e continua sendo POR EMPRESA — a mesma pessoa é
 *   `viewer` numa e `admin` em outra. Nada disso muda aqui.
 *
 * ## Por que não existe permissão de LEITURA nesta lista
 *
 * A issue ilustra o desenho com `produtos:ver`. Ela não entra na fase 1, e a
 * ausência é decisão declarada, não esquecimento: o CLAUDE.md fixa que **leitura
 * não é filtrada por papel** — quem tem vínculo lê tudo da empresa em que tem
 * vínculo, e é para isso que `viewer` existe. Uma permissão `produtos:ver` no
 * catálogo de hoje seria um checkbox que ninguém confere: desmarcá-lo não
 * esconderia nada, e a tela mentiria para quem o desmarcou.
 *
 * Ela entra no dia em que a decisão de produto "esconder leitura por papel" for
 * tomada — junto do código que a exige, como toda permissão daqui.
 *
 * ## Por que `orcamento:imprimir` não está aqui
 *
 * Mesma regra: não existe caminho no contrato que a exija — ela depende de uma
 * rota de impressão que o contrato ainda não tem. Permissão sem caminho que a
 * exija é fantasia de catálogo, e `tests/permissoes.test.ts` reprova quem
 * acrescentar uma.
 *
 * ## `venda:ver-margem` também não está, e a medição agora é uma GUARDA
 *
 * Ela é a primeira linha de `SisPermissaoEspecial` no legado ("mostrar margem de
 * lucro por venda") e não entra porque não há o que esconder: o contrato não
 * declara margem nem custo em resposta de VENDA. Um checkbox "ver margem" que
 * não apaga campo nenhum da resposta é pior que a ausência dele — quem o
 * desmarcasse ficaria achando que fechou alguma coisa. Ela nasce junto do campo,
 * como toda permissão daqui.
 *
 * **Este parágrafo já mentiu uma vez, e é por isso que ele encolheu.** Ele
 * afirmava "a única ocorrência de `cost` no arquivo inteiro está numa frase de
 * descrição da obra". Era verdade quando foi escrito e deixou de ser sem uma
 * linha daqui mudar: o contrato passou a publicar `unitCostCents` em
 * `PurchaseOrderItemDto` e `PurchaseOrderItemWriteRequest`. A conclusão continua
 * certa (custo de COMPRA não é margem de VENDA), mas a medição que a sustentava
 * virou falsa e nada ficou vermelho — que é como uma afirmação de ausência
 * morre: em silêncio.
 *
 * A contagem saiu daqui e virou sonda escopada em
 * `tests/excecoes-do-legado.test.ts`, que varre o `openapi-v1.json` procurando
 * margem/custo em schema cujo nome começa com `Quote` ou `Order`. Enquanto não
 * achar, este "ainda não" continua verdadeiro; no dia em que o front publicar o
 * campo, o teste fica vermelho pedindo a decisão em vez de deixá-la envelhecer
 * num comentário.
 *
 * O mesmo vale, com sonda própria e pelo mesmo motivo, para as outras quatro
 * exceções do legado (limites de compra do cliente, repreçamento do orçamento,
 * quantidade sugerida de compra, quitar conta pelo módulo de venda) — sem coluna
 * e sem rota. O inventário com o motivo de cada uma está em
 * `src/modules/orcamento/especiais.ts`; o que DATA cada motivo é a guarda.
 *
 * **`depositos:gerenciar` estava nesta lista e saiu dela**: a api#79 fase 2
 * trouxe `/api/stock-locations`, e com o caminho a permissão deixou de ser
 * fantasia. É o ciclo que este arquivo descreve funcionando — a permissão entra
 * junto do código que a exige, nunca antes.
 *
 * ## O vocabulário é PT-BR, e o dono final dele é o contrato
 *
 * Os nomes seguem literalmente os do desenho aprovado (`produtos:editar`,
 * `estoque:movimentar`). Quando a tela de checkboxes entrar (web#292), o
 * contrato passa a publicá-los e o front vira o dono do vocabulário, como é de
 * regra neste repo. Divergência ali se conserta com migração de renomeação, não
 * editando esta lista sozinha.
 *
 * ## O NOME da ação nova não se inventa aqui
 *
 * `docs/catalogo-de-permissoes.md` mede as 170 opções de acesso do legado contra
 * este catálogo e diz, por bloco, qual ação cada issue de módulo vai trazer —
 * `compras:editar` na #162, `financeiro:lancar` na #110, e assim por diante.
 * Quem acrescenta permissão junto do caminho que a exige toma o nome de lá.
 *
 * Não é fonte deste arquivo, e não pode ser: a regra continua sendo que a ação
 * entra com o caminho, nunca antes. O documento lista o que AINDA não existe
 * exatamente para que duas issues não batizem a mesma ação de dois jeitos.
 */

/**
 * Conjunto FECHADO, na ordem em que a tela deve agrupá-los: primeiro o
 * operacional de venda, depois o cadastro-mestre, depois quem dá acesso.
 *
 * Toda permissão daqui é exigida por pelo menos uma família de caminho em
 * `src/core/http/classificacao.ts`. Não é convenção: é caso de teste.
 */
export const PERMISSOES = [
  // --- operacional de venda: o dia a dia de quem atende ---
  'parceiros:editar',
  'obras:editar',
  'orcamento:editar',
  'pedidos:editar',
  'crm:editar',
  'tarefas:editar',
  'atividades:editar',
  // --- cadastro-mestre: vale para o grupo inteiro, o erro de um vaza para todos ---
  'produtos:editar',
  'estoque:movimentar',
  // Nasceu na api#79 fase 2, com o caminho que a exige (`/api/stock-locations`)
  // — exatamente como o cabeçalho deste arquivo previu. Separada de
  // `estoque:movimentar` porque são poderes diferentes: movimentar é o dia a dia
  // de quem opera, e criar ou desativar depósito muda a leitura de saldo de todo
  // mundo. Nenhum template de fábrica a concede.
  'depositos:gerenciar',
  'lookups:gerenciar',
  // O PAGAMENTO da empresa: condições e os três limites de parcelamento
  // (`/api/payment-terms`, `/api/installment-policy`). Separada de
  // `orcamento:editar` porque são poderes diferentes — escolher a condição num
  // documento é o dia a dia de quem vende; MUDAR o teto de parcelas, o mínimo da
  // parcela ou o piso para parcelar muda o que todo vendedor da empresa pode
  // oferecer, e é decisão de quem responde pelo caixa.
  //
  // Nenhum template de fábrica a concede, pelo mesmo critério de
  // `depositos:gerenciar`: `Proprietário` e `Administrador` alcançam por
  // `grants_all`, e `Operação completa` vende sem redesenhar a política de
  // crédito da casa.
  'pagamento:gerenciar',
  // O que sai IMPRESSO da empresa: o título do orçamento, as cláusulas
  // comerciais da última página (`/api/print-settings`) e as medidas de etiqueta
  // (`/api/label-layouts`). Nasceu na api#163 fase A, com os caminhos que a
  // exigem — como manda o cabeçalho deste arquivo.
  //
  // Separada de `orcamento:editar` porque o alcance é outro: quem edita um
  // orçamento mexe num documento; quem edita as cláusulas mexe nas CONDIÇÕES
  // COMERCIAIS de todos os documentos que a empresa ainda vai imprimir — e o
  // cliente assina embaixo delas.
  //
  // **Não é a permissão de imprimir.** Esta configura o impresso; imprimir é
  // outra coisa, e entra com o caminho que a exigir (`orcamento:imprimir`).
  // Nenhum template de fábrica a concede.
  'impressao:configurar',
  // A LIBERAÇÃO do pedido para o galpão (`/api/orders/{id}/items/{n}/release`).
  // Nasce com o caminho que a exige, como `depositos:gerenciar` nasceu com
  // `/api/stock-locations` — até a FASE A do contrato ela teria sido fantasia de
  // catálogo, e este arquivo fecha por escrito que isso não entra.
  //
  // **É a ÚNICA da escada, e a assimetria é a decisão.** Separar e entregar não
  // pedem permissão nenhuma: são execução do que já foi autorizado, e o gate
  // delas é o CHECK monótono da `0062`, que não depende de papel — quem pula a
  // liberação não separa, nem sendo dono. Pedir permissão para separar poria o
  // conferente do galpão dependendo de um `admin` para fazer o trabalho dele,
  // enquanto o ato que COMPROMETE a peça (reservar saldo, prometer ao cliente)
  // seguia aberto. No legado é o mesmo desenho: `FrmLiberarProdutos` é a tela
  // com permissão, e a separação acontece na conferência.
  //
  // Nenhum template de fábrica a concede, pelo critério de `depositos:gerenciar`
  // e `pagamento:gerenciar`: `Proprietário` e `Administrador` alcançam por
  // `grants_all`, e conceder a `Operação completa` seria dar poder novo a todo
  // operador já existente — efeito que implementar handler não pode ter.
  'venda:liberar-entrega',
  // Os TRÊS fatores do preço de venda — o índice do fornecedor
  // (`/api/price-indexes`), a tabela dele por variante
  // (`/api/table-prices/{variantId}`) e as deduções da compra
  // (`/api/cost-profiles`, cujos handlers ainda são do trilho de CUSTO). Uma
  // permissão para os três de propósito: sem tabela o índice não multiplica nada,
  // e quem edita a cascata move o preço final exatamente como quem edita o
  // índice. Seriam três checkboxes que só funcionam marcados juntos.
  //
  // O caminho da tabela não é aninhado na variante, e a razão é a MATRIZ: ela
  // casa por prefixo, e o trecho que a distinguiria do kardex vem depois do
  // parâmetro. Aninhada, ela herdaria `estoque:movimentar`.
  //
  // Separada de `produtos:editar` e de `estoque:movimentar` pelo critério de
  // `pagamento:gerenciar`: mexer no índice muda o preço de TODA peça daquele
  // fornecedor, em todo orçamento que vier depois. Quem vende usa o preço; quem
  // o define responde pela margem da casa.
  //
  // **É a permissão que este arquivo previu duas vezes e não pôde criar.** O
  // cabeçalho diz que permissão entra "junto do código que a exige, nunca
  // antes", e até a `0082` não havia caminho de preço no contrato. Nenhum
  // template de fábrica a concede, pelo mesmo critério das outras duas.
  //
  // **`venda:ver-margem` continua fora, e o motivo do cabeçalho continua
  // valendo:** o contrato publica o preço CALCULADO, não custo nem margem, e um
  // checkbox que não apaga campo nenhum da resposta é pior que a ausência dele.
  'precos:gerenciar',
  // COMPRAR — pedido e ordem de compra (`/api/purchase-requests`,
  // `/api/purchase-orders`). Nasce agora porque agora existe operação que ela
  // alcança: a linha de `classificacao.ts` dizia, por escrito, que a ação
  // "entra junto dos handlers, para não criar hoje um poder que não alcança
  // operação nenhuma".
  //
  // **Separada de `pedidos:editar`, e o contrato diz por quê:** aquele é o pedido
  // de VENDA. "Comprar é comprometer dinheiro da empresa com um terceiro, e é a
  // primeira ação deste contrato que faz isso. O vendedor que fecha a venda não é
  // necessariamente quem compra — no legado o setor COMPRAS tem 92 opções de RBAC
  // próprias."
  'compras:editar',
  // --- as EXCEÇÕES da venda: não abrem tela, furam uma regra dentro dela ---
  // Estas duas não são exigidas por CAMINHO — ver `PERMISSOES_FINAS`, logo
  // abaixo, e `src/modules/orcamento/especiais.ts`, que é quem as confere.
  'venda:desconto-acima-do-teto',
  'venda:alterar-valor',
  // IMPRIMIR o orçamento (api#163 fase B). Também não é exigida por CAMINHO, e
  // por um motivo diferente do das duas de cima: a matriz governa ESCRITA, e
  // imprimir é `GET`. Pôr `orcamento:imprimir` na linha de `/api/quotes`
  // fecharia a família inteira para quem não a tem — o contrário do que ela
  // significa.
  //
  // **É a primeira LEITURA filtrada por papel neste repo, e a exceção é
  // deliberada.** O `CLAUDE.md` fixa que quem tem vínculo lê tudo da empresa; o
  // legado discorda em um ponto e só nele: `SisPermissao` tem cinco ações, e
  // `Consultar` e `Imprimir` são DUAS, separadas, em 875 linhas de permissão
  // real. Ver na tela é olhar; imprimir produz o papel que sai da empresa e vai
  // assinado para a mão do cliente.
  //
  // Quem confere é `src/modules/impressao/rotas.ts`, com `req.poder`.
  'orcamento:imprimir',
  // IMPRIMIR o pedido (api#163 fase C). **Permissão SEPARADA e não a mesma de
  // orçamento**, e o legado é quem manda: `SisPermissao` é por FORMULÁRIO, e
  // orçamento e pedido são telas distintas com linhas distintas. Além disso o
  // pedido impresso carrega a CONDIÇÃO DE PAGAMENTO e as parcelas, que o
  // orçamento não traz — quem pode ver a proposta não necessariamente pode levar
  // para fora o papel que diz quanto o cliente ainda deve.
  //
  // Vale para ela tudo o que vale para a de cima: não é exigida por CAMINHO
  // (imprimir é `GET`, e a matriz governa escrita), está em `PERMISSOES_DE_ACAO`,
  // e nenhum template de fábrica a concede.
  'pedidos:imprimir',
  // --- quem dá acesso a quem ---
  'colaboradores:gerenciar',
  // --- o que ninguém além do papel de sistema alcança (ver abaixo) ---
  'sistema:administrar',
] as const

export type Permissao = (typeof PERMISSOES)[number]

/**
 * As permissões que **nenhuma família de caminho exige** — e que, mesmo assim,
 * não são fantasia.
 *
 * A régua de `tests/permissoes.test.ts` sempre foi "toda permissão do catálogo é
 * exigida por alguma linha da matriz". Ela vale para permissão de ACESSO: a
 * pergunta "esta pessoa escreve em `/api/products`?" se responde antes de olhar
 * o corpo, e é a borda quem a responde.
 *
 * As exceções do legado (`SisPermissaoEspecial`, 259 linhas) não cabem ali por
 * um motivo que não é de arrumação: `POST /api/quotes` com 8% de desconto e o
 * mesmo `POST /api/quotes` com 30% são o mesmo caminho, o mesmo método e a mesma
 * permissão de acesso — o que muda é o CORPO. Pôr `venda:desconto-acima-do-teto`
 * na matriz por caminho fecharia `/api/quotes` inteiro para quem não a tem, que
 * é o contrário do que ela significa.
 *
 * **Isto não afrouxa a régua, troca a prova exigida.** Permissão daqui não vale
 * por declaração: `tests/permissoes-especiais.test.ts` gera um caso HTTP a
 * partir desta lista e cobra, para cada entrada, que exista cenário medindo 403
 * sem a permissão e sucesso com ela. Entrada nova sem cenário reprova nomeando —
 * uma lista de nomes sem enforcement por trás é exatamente a fantasia que a
 * régua original existe para impedir, só que num lugar novo.
 */
export const PERMISSOES_FINAS: readonly Permissao[] = [
  'venda:desconto-acima-do-teto',
  'venda:alterar-valor',
]

/**
 * As permissões de AÇÃO — a TERCEIRA categoria, e ela nasceu na api#163.
 *
 * Não são de acesso (a matriz por família decide essas) e não são finas (aquelas
 * dependem do CORPO, e o mecanismo delas é `override` no `audit_log`). Estas são
 * exigidas por um CAMINHO — e mesmo assim não cabem na matriz, por um motivo
 * mecânico: **a matriz só é consultada em ESCRITA**, e a borda nem olha o papel
 * num `GET` (`src/core/http/borda.ts`, o `!SO_LEITURA.has(req.method)`).
 *
 * `orcamento:imprimir` é a primeira. Pôr a linha em `/api/quotes` fecharia a
 * família inteira para quem não a tem — o contrário do que ela significa —, e
 * pôr em `/api/quotes/{id}/print` não faria efeito nenhum, porque o método é
 * `GET`. Então a conferência é do handler, com `req.poder`.
 *
 * **A origem é `SisPermissao`, não `SisPermissaoEspecial`.** As finas vêm das
 * 259 exceções do legado; esta vem das CINCO AÇÕES que o legado tem por tela
 * (`Alterar`, `Excluir`, `Consultar`, **`Imprimir`**, `Inserir`), em 875 linhas
 * de permissão real. É a única das cinco que este repo ainda não modelava,
 * porque era a única que não é escrita nem leitura comum.
 *
 * **Cada entrada declara ONDE está medida**, e o caso em `tests/permissoes.test.ts`
 * confere que a bateria existe, cita a permissão e tem asserção de 403. Sem
 * isso, acrescentar um nome aqui bastaria para tirar a permissão da régua do
 * catálogo sem escrever enforcement nenhum — que é exatamente o buraco que
 * `PERMISSOES_FINAS` já teve de tapar com `tests/permissoes-especiais.test.ts`.
 */
export const PERMISSOES_DE_ACAO: ReadonlyArray<{
  permissao: Permissao
  /** O caminho e o método que a exigem, para leitura humana. */
  onde: string
  /** A bateria que mede a recusa. Conferida por caso, não por convenção. */
  bateria: string
}> = [
  {
    permissao: 'orcamento:imprimir',
    onde: 'GET /api/quotes/{id}/print',
    bateria: 'tests/impressao.test.ts',
  },
  {
    permissao: 'pedidos:imprimir',
    onde: 'GET /api/orders/{id}/print',
    bateria: 'tests/impressao-pedido.test.ts',
  },
]

/**
 * A permissão que FECHA um caminho, e o que ela substitui.
 *
 * Antes, família de domínio sem linha na matriz caía em `owner` — o degrau mais
 * alto da escala, que fecha em vez de abrir. A escala morreu; o fechamento
 * continua, e agora ele tem nome: `sistema:administrar` é a única permissão que
 * nenhum template de fábrica concede e que nenhum papel montado por checkbox
 * pode conter. Só papel de SISTEMA a alcança, e só porque papel de sistema
 * alcança tudo.
 *
 * Consequência declarada: caminho esquecido para de funcionar para todo mundo
 * menos `owner`/`admin` — ruidoso e rápido de achar. Aberto, ele funcionaria
 * perfeitamente e calaria.
 */
export const PERMISSAO_RESERVADA: Permissao = 'sistema:administrar'

export function ehPermissao(valor: string): valor is Permissao {
  return (PERMISSOES as readonly string[]).includes(valor)
}

/**
 * O PODER de um vínculo: o que aquela pessoa pode fazer NAQUELA empresa.
 *
 * `tudo` não é atalho de performance — é a diferença entre papel de sistema e
 * papel montado. `owner` e `admin` são "acesso completo" por definição do user,
 * e listar as permissões deles uma a uma faria toda permissão NOVA nascer sem o
 * admin poder usá-la, até alguém lembrar de escrever a migração que a concede.
 * O defeito apareceria como "o administrador não consegue mexer na tela nova".
 */
export type Poder = {
  /** O `slug` do papel no vínculo. Vai para o `detail` do 403, e nada mais. */
  papel: string
  /** Papel de SISTEMA: alcança toda permissão do catálogo, inclusive as futuras. */
  tudo: boolean
  permissoes: ReadonlySet<Permissao>
}

export function poderPermite(poder: Poder, permissao: Permissao): boolean {
  return poder.tudo || poder.permissoes.has(permissao)
}

/**
 * Os cinco papéis de hoje, convertidos em papel de banco pela migração `0031`.
 *
 * **Esta lista é uma AFIRMAÇÃO sobre o que a `0031` semeia, não a fonte dela.**
 * A migração tem a sua própria cópia, escrita em SQL, e isso é deliberado — é a
 * mesma decisão de `src/core/tenancy/tabelas.ts`: migração é foto do schema num
 * instante do tempo, e uma migração que lesse esta lista faria mudar a lista
 * amanhã reescrever o passado. Quem cruza as duas é `tests/permissoes.test.ts`,
 * contra um banco recém-migrado.
 *
 * A partir do CRUD de papéis (fase 3) o admin pode editar um template — banco e
 * código divergem então de propósito, e o teste continua valendo porque mede
 * banco NOVO: o que a migração semeia, não o que o operador fez depois.
 *
 * **Compat:** `slug` é exatamente o papel antigo. Vínculo que já existe continua
 * apontando para o mesmo texto e resolve pelas permissões do template — nenhuma
 * linha de `employee_company` é reescrita pela `0031`.
 */
export type Template = {
  /** O papel antigo, preservado como chave humana em `org_roles.slug`. */
  slug: string
  nome: string
  /** `system` = fixo e não editável; `factory` = ponto de partida editável. */
  tipo: 'system' | 'factory'
  /** Só `system`: alcança tudo. Os `factory` listam permissão a permissão. */
  tudo: boolean
  permissoes: readonly Permissao[]
}

/**
 * **Nenhum template de fábrica concede permissão de `PERMISSOES_FINAS`**, e isso
 * é o desenho, não um esquecimento: no legado elas são `SisPermissaoEspecial` —
 * exceção concedida pessoa a pessoa, não atributo do cargo. `Proprietário` e
 * `Administrador` as alcançam por serem papel de SISTEMA (`tudo`), e qualquer
 * outra pessoa passa a tê-las por um papel montado no checkbox, que é onde a
 * decisão fica visível e reversível.
 *
 * Consequência declarada, que vale ler antes de mergear: até alguém montar esse
 * papel, quem hoje dá desconto acima de 10% ou digita preço diferente do de
 * tabela passa a levar **403** em vez de gravar. Antes desta fase o desconto
 * acima do teto era **400 para todo mundo, inclusive o dono** — ninguém perde
 * capacidade que tinha; o que muda é que agora ela existe para alguém.
 */

/** O que o vendedor faz: atende, orça, vende, e não mexe no cadastro do grupo. */
const DE_VENDA = [
  'parceiros:editar',
  'obras:editar',
  'orcamento:editar',
  'pedidos:editar',
  'crm:editar',
  'tarefas:editar',
  'atividades:editar',
] as const satisfies readonly Permissao[]

export const TEMPLATES: readonly Template[] = [
  {
    slug: 'owner',
    nome: 'Proprietário',
    tipo: 'system',
    tudo: true,
    permissoes: [],
  },
  {
    slug: 'admin',
    nome: 'Administrador',
    tipo: 'system',
    tudo: true,
    permissoes: [],
  },
  {
    slug: 'operator-full',
    nome: 'Operação completa',
    tipo: 'factory',
    tudo: false,
    // O de venda MAIS o cadastro-mestre: produto, estoque e lookup valem para a
    // organização inteira, e o preço/saldo por empresa pendem deles. O lookup
    // entrou aqui em 2026-08-20 (issue #66) e não em `Administrador`: um nome
    // digitado errado no `+...` reaparece no combo de TODAS as empresas, porque
    // `catalog_lookups` não tem `tenant_id` para o RLS recortar.
    //
    // **`compras:editar` NÃO está aqui, e a ausência é decisão.** O argumento a
    // favor era plausível — este é o template do galpão, quem movimenta estoque é
    // quem repõe —, e plausível não basta: o contrato nomeia a permissão nas duas
    // criações e diz que "o vendedor que fecha a venda não é necessariamente quem
    // compra", mas **não diz qual template a recebe**. Onde ele decidiu, a linha
    // abre (`/api/services` cita "`operator-full` ou superior" e por isso a
    // matriz lhe dá `produtos:editar`); onde não decidiu, quem decide é produto.
    //
    // O critério é o de `pagamento:gerenciar` e `depositos:gerenciar`: nascem sem
    // template, `Proprietário` e `Administrador` as alcançam por `grants_all`, e
    // quem quiser dar a mais alguém monta o papel no checkbox — onde a decisão
    // fica visível e reversível.
    //
    // **E há uma segunda razão, que é mecânica:** os templates de fábrica são
    // semeados pela `0031`, que está APLICADA e não se edita. Pôr a permissão só
    // aqui faz `tests/permissoes.test.ts` reprovar por divergência entre o banco
    // e o código — foi exatamente o que aconteceu —, e pô-la nos dois exigiria
    // uma migração que CONCEDE poder novo a todo `operator-full` que já existe em
    // produção. Isso não é efeito colateral de implementar handler.
    permissoes: [...DE_VENDA, 'produtos:editar', 'estoque:movimentar', 'lookups:gerenciar'],
  },
  {
    slug: 'operator-sales',
    nome: 'Vendedor',
    tipo: 'factory',
    tudo: false,
    permissoes: [...DE_VENDA],
  },
  {
    slug: 'viewer',
    nome: 'Visualizador',
    tipo: 'factory',
    tudo: false,
    // Nenhuma, e é isso que o papel É. Leitura não passa por permissão — quem
    // tem vínculo lê tudo da empresa em que tem vínculo.
    permissoes: [],
  },
]
