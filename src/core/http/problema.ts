/**
 * `application/problem+json` (RFC 9457) — a forma única de erro do contrato.
 *
 * **Só membro DECLARADO no schema sobrevive.** O serializador do Fastify apaga em
 * silêncio qualquer propriedade fora do `ProblemDetails`, então um campo
 * inventado sai do handler e não chega ao cliente. O contrato declara `type`,
 * `title`, `status`, `detail`, `instance` e **duas extensões**:
 *
 *   `fields[]` — validação POR CAMPO, para o erro chegar ao controle do
 *   formulário em vez de virar frase solta no topo. Viaja no **400**; não existe
 *   422 neste contrato, e dois códigos para a mesma coisa obrigariam cada caminho
 *   a escolher um e a tela a tratar os dois.
 *
 *   `existingPartnerId` — só no 409 de documento já cadastrado. É ele que
 *   habilita "vincular esta empresa ao cadastro existente"; sem o campo, o 409
 *   vira beco sem saída.
 *
 * O discriminador de máquina viaja em `type` — o campo que a RFC reserva para
 * identificar o TIPO do problema. URN estável ali, frase legível em `detail`.
 *
 * Uma exceção declarada no próprio contrato: `/health/db` responde
 * `ReadinessStatus` também no 503, porque quem lê prontidão é orquestrador.
 */

/** URNs estáveis. Mudar um destes é mudança de contrato com o front. */
export const TIPO = {
  generico: 'about:blank',
  semSessao: 'urn:cabinet:erro:sem-sessao',
  senhaPrecisaTrocar: 'urn:cabinet:erro:senha-precisa-trocar',
  semVinculoComEmpresa: 'urn:cabinet:erro:sem-vinculo-com-empresa',
  /**
   * Tem vínculo, tem empresa, e o PAPEL não alcança a escrita.
   *
   * URN própria, e não o 403 genérico, porque é o único dos três 403 em que a
   * pessoa não tem nada a fazer sozinha: trocar a senha ela faz, escolher outra
   * empresa ela faz, ganhar papel maior depende de um `admin`. A tela que não
   * distinguir isto manda o `viewer` tentar de novo para sempre — e distinguir
   * por TEXTO quebra na primeira revisão de frase.
   */
  papelInsuficiente: 'urn:cabinet:erro:papel-insuficiente',
  semEmpresaAtiva: 'urn:cabinet:erro:sem-empresa-ativa',
  ordenacaoInvalida: 'urn:cabinet:erro:ordenacao-invalida',
  paginacaoInvalida: 'urn:cabinet:erro:paginacao-invalida',
  filtroInvalido: 'urn:cabinet:erro:filtro-invalido',
  papelInvalido: 'urn:cabinet:erro:papel-invalido',
  camposInvalidos: 'urn:cabinet:erro:campos-invalidos',
  documentoJaCadastrado: 'urn:cabinet:erro:documento-ja-cadastrado',
  /**
   * E-mail de colaborador repetido no grupo. Separado do documento porque a
   * consequência é outra: e-mail é a CREDENCIAL (`uq_employees_email_lower`), e o
   * 409 dele não oferece "vincular ao cadastro existente" — duas pessoas não
   * compartilham login. Sem membro de extensão junto, e não por esquecimento: o
   * contrato só declara `fields` e `existingPartnerId`, e o serializador do
   * Fastify apaga em silêncio qualquer outro.
   */
  emailJaCadastrado: 'urn:cabinet:erro:email-ja-cadastrado',
  /** `POST /api/employees/{id}/link` sobre vínculo que já existe. Muda com `PUT`. */
  vinculoJaExiste: 'urn:cabinet:erro:vinculo-ja-existe',
  /**
   * `POST /api/quotes/{id}/order` sobre orçamento que já virou pedido.
   *
   * URN própria, e não o 409 genérico, porque a tela tem uma ação para ele —
   * abrir o pedido que já existe. Sem discriminador, o operador vê "conflito" e
   * a única saída é tentar de novo, criando o segundo pedido que o contrato
   * chama de "o erro que ninguém vê até a compra sair dobrada".
   */
  pedidoJaConvertido: 'urn:cabinet:erro:pedido-ja-convertido',
  transicaoInvalida: 'urn:cabinet:erro:transicao-invalida',
  demonstracaoEmAberto: 'urn:cabinet:erro:demonstracao-em-aberto',
  orcamentoJaRevisado: 'urn:cabinet:erro:orcamento-ja-revisado',
  codigoJaCadastrado: 'urn:cabinet:erro:codigo-ja-cadastrado',
  /**
   * As quatro da família COMPRAS, todas declaradas no contrato pela web#316.
   *
   * As três primeiras são as recusas da ordem de compra, e o contrato explica por
   * que nenhuma delas é 400: **o corpo pode estar perfeitamente bem formado nas
   * três**, e o que está errado é o estado do mundo — o fornecedor da linha de
   * origem, a ordem que outro comprador montou primeiro, o mínimo que o
   * fornecedor cadastrou. Nada disso o cliente tinha como validar sozinho.
   *
   * `itemJaEmOrdem` faz dobradinha: além da corrida entre dois compradores, é o
   * discriminador dos dois 409 do PEDIDO (reescrever ou cancelar um pedido cuja
   * linha já foi comprada). É a mesma afirmação — "esta linha está presa a uma
   * ordem" — vista dos dois documentos, e uma URN própria para cada lado faria a
   * tela tratar como coisas diferentes o que tem a mesma saída: cancelar a ORDEM.
   */
  fornecedorDivergente: 'urn:cabinet:erro:fornecedor-divergente',
  itemJaEmOrdem: 'urn:cabinet:erro:item-ja-em-ordem',
  faturamentoMinimoNaoAtingido: 'urn:cabinet:erro:faturamento-minimo-nao-atingido',
  ordemJaEnviada: 'urn:cabinet:erro:ordem-ja-enviada',
  /**
   * `PUT`/desativação sobre `owner` ou `admin`, os papéis que toda organização
   * tem e ninguém edita.
   *
   * **409 e não 403, e o contrato explica por quê:** quem pede TEM a permissão de
   * gerenciar papéis — o que recusa é o RECURSO, não o pedinte. Um 403 aqui
   * mandaria o admin procurar uma permissão que não existe. URN própria porque a
   * tela tem o que fazer com ela: esconder `Alterar` na linha, em vez de deixar
   * o operador descobrir pelo erro.
   */
  papelDeSistema: 'urn:cabinet:erro:papel-de-sistema',
  hierarquiaEmLaco: 'urn:cabinet:erro:hierarquia-em-laco',
  /**
   * Os TRÊS do parcelamento, e são três porque são três correções diferentes na
   * tela — conflatá-las em `campos-invalidos` obrigaria a ler a frase, que é o
   * que este vocabulário existe para impedir.
   *
   * **400 e não 409, e a escolha é do contrato, contra o que a api#103 propôs.**
   * O par mais próximo é `hierarquiaEmLaco`: id bem formado cuja RELAÇÃO com o
   * estado existente é inválida. O 409 daqui é para conflito com recurso que JÁ
   * EXISTE (documento repetido, pedido já gerado); aqui não há segundo recurso —
   * há um `paymentTermId` que não serve para ESTE documento.
   */
  valorNaoParcelavel: 'urn:cabinet:erro:valor-nao-parcelavel',
  /**
   * Vale nos DOIS lados, e é o único dos três assim: cadastrar a condição com
   * mais parcelas que o teto, e escolher no documento uma que já as tenha. No
   * cadastro ele NÃO é `fields[]` de propósito — o corpo está certo, a empresa é
   * que não parcela tanto, e `fields[]` levaria a tela ao controle errado.
   */
  parcelasAcimaDoTeto: 'urn:cabinet:erro:parcelas-acima-do-teto',
  /**
   * O único que depende do TOTAL e do número de parcelas ao mesmo tempo: a mesma
   * condição passa num documento e falha no outro. A tela não consegue prevê-lo
   * filtrando o combo — ela precisa da recusa nomeada para explicar por que
   * aquela condição não serve PARA ESTE documento.
   */
  parcelaAbaixoDoMinimo: 'urn:cabinet:erro:parcela-abaixo-do-minimo',
  /**
   * As TRÊS recusas da escada física, e são três porque são três ações
   * diferentes na tela.
   *
   * `liberacao-acima-do-vendido` não tem ação — o operador digitou o número
   * errado, e a tela corrige o campo. `separacao-sem-liberacao` tem `liberar`.
   * `entrega-sem-separacao` tem `separar`. Um 409 genérico em cima das três
   * mandaria o operador descobrir qual degrau travou lendo a frase, que é
   * exatamente o que este vocabulário existe para impedir — e a frase muda na
   * primeira revisão de redação.
   *
   * O TETO das três é o mesmo CHECK (`ck_order_items_fisico_monotono`), e é ele
   * quem manda: estas URNs dizem qual dos quatro degraus a conta bateu, não
   * substituem a garantia.
   */
  liberacaoAcimaDoVendido: 'urn:cabinet:erro:liberacao-acima-do-vendido',
  separacaoSemLiberacao: 'urn:cabinet:erro:separacao-sem-liberacao',
  entregaSemSeparacao: 'urn:cabinet:erro:entrega-sem-separacao',
  /**
   * Romaneio que não está `open` — fechado ou cancelado, e nos dois casos a
   * porta está trancada pelo mesmo motivo formal: o documento saiu do estado em
   * que recebe item.
   *
   * **Uma URN para os dois estados, e não duas**, porque a tela faz a MESMA
   * coisa: abrir outro romaneio. Distinguir "fechado" de "cancelado" é
   * informação de leitura, e ela viaja em `status` do próprio recurso — que a
   * tela já tem na mão quando mostra o erro.
   */
  entregaFechada: 'urn:cabinet:erro:entrega-fechada',
  /**
   * Fechar romaneio sem um item lançado. URN própria porque a saída é a oposta
   * da que o operador tentou: quem não saiu se CANCELA, não se fecha. Sem o
   * discriminador, "conflito" no botão Fechar sugere tentar de novo.
   */
  entregaVazia: 'urn:cabinet:erro:entrega-vazia',
  /**
   * Lançar item de um pedido no romaneio de outro. Acontece de verdade: a
   * expedição tem vários romaneios abertos ao mesmo tempo, e o id certo é o do
   * pedido que está na tela. A tela troca o romaneio; um 409 sem nome a faria
   * duvidar da quantidade.
   */
  entregaDeOutroPedido: 'urn:cabinet:erro:entrega-de-outro-pedido',
  /**
   * As CINCO de COMISSÃO, que a `web#337` publicou e a FASE B do G8 passa a
   * emitir. Todas 409 — nenhuma é "o cliente digitou errado", e é por isso que
   * cada uma tem nome: a saída da tela é diferente em cada uma, e um 409
   * `about:blank` devolveria ao operador a mesma informação que ele já tinha.
   */
  /**
   * Fechar um período que já tem fechamento. `detail` diz QUANDO fechou — sem
   * isso o operador repete o gesto achando que o primeiro não pegou. Mesmo papel
   * de `pedidoJaConvertido`, que é o precedente.
   */
  periodoJaFechado: 'urn:cabinet:erro:periodo-ja-fechado',
  /**
   * Alguma origem do período JÁ foi paga em OUTRO fechamento, e nada é gravado.
   * É o índice `ux_commission_closing_entries_origem` falando, e ele existe
   * porque refechar o mesmo mês com datas um dia diferentes pagaria tudo de
   * novo. A saída é ajustar o período, não insistir — daí o `detail` nomear a
   * origem.
   */
  origemJaPaga: 'urn:cabinet:erro:origem-ja-paga',
  /**
   * Mexer numa participação (ou cancelar a reserva) que já virou linha de
   * fechamento. O que já foi pago não se reescreve pelo documento: a correção é
   * fechamento novo, e a URN é o que permite à tela oferecer esse caminho.
   */
  participanteJaApurado: 'urn:cabinet:erro:participante-ja-apurado',
  /**
   * Trocar o profissional PRINCIPAL pela grade de participação. A troca tem DATA
   * e justificativa, e quem a faz é `POST /api/orders/{id}/professional`; pela
   * grade a vigência seria reescrita sem ninguém dizer.
   */
  profissionalExigeTransferencia: 'urn:cabinet:erro:profissional-exige-transferencia',
  /**
   * O par (pedido, profissional) já tem reserva ATIVA — o índice parcial
   * `ux_technical_reserves_ativa`. Lançar de novo duplicaria o que o fechamento
   * vai pagar; a saída é cancelar a existente e lançar outra.
   */
  reservaJaLancada: 'urn:cabinet:erro:reserva-ja-lancada',
  naoEncontrado: 'urn:cabinet:erro:nao-encontrado',
  senhaAtualInvalida: 'urn:cabinet:erro:senha-atual-invalida',
  senhaFraca: 'urn:cabinet:erro:senha-fraca',
  naoImplementado: 'urn:cabinet:erro:nao-implementado',
} as const

/** Um `type` que ESTE servidor emite. O contrato conhece um a mais — ver abaixo. */
export type TipoDeProblema = (typeof TIPO)[keyof typeof TIPO]

/**
 * O TÍTULO canônico de cada tipo (RFC 9457 §3.1.2) — o texto da tabela do
 * `ProblemType`, no contrato.
 *
 * Em PT-BR porque **a tela imprime o `title` como veio**: não há camada de
 * tradução, e o cabeçalho é o que o operador lê. Título derivado do STATUS, que
 * é o que este arquivo fazia até aqui, devolve a informação que o status já deu
 * — `Conflict` em cima de sete conflitos com saídas diferentes na tela não
 * distingue nenhum deles.
 *
 * **Isto é uma segunda cópia da tabela do contrato, e cópia envelhece calada.**
 * Por isso ela é conferida contra o `contracts/openapi-v1.json` em
 * `tests/titulos-do-contrato.test.ts`, texto a texto: título trocado aqui, ou
 * URN nova lá, reprova nomeando qual.
 */
export const TITULO_POR_TIPO: Record<Exclude<TipoDeProblema, typeof TIPO.generico>, string> = {
  [TIPO.semSessao]: 'Sem sessão',
  [TIPO.senhaPrecisaTrocar]: 'Senha precisa ser trocada',
  [TIPO.semVinculoComEmpresa]: 'Sem vínculo com a empresa',
  [TIPO.papelInsuficiente]: 'Papel insuficiente',
  [TIPO.semEmpresaAtiva]: 'Sem empresa ativa',
  [TIPO.ordenacaoInvalida]: 'Ordenação inválida',
  [TIPO.paginacaoInvalida]: 'Paginação inválida',
  [TIPO.filtroInvalido]: 'Filtro inválido',
  [TIPO.papelInvalido]: 'Papel inválido',
  [TIPO.camposInvalidos]: 'Campos inválidos',
  [TIPO.documentoJaCadastrado]: 'Documento já cadastrado',
  [TIPO.emailJaCadastrado]: 'E-mail já cadastrado',
  [TIPO.vinculoJaExiste]: 'Vínculo já existe',
  [TIPO.pedidoJaConvertido]: 'Pedido já gerado',
  [TIPO.transicaoInvalida]: 'Transição inválida',
  [TIPO.demonstracaoEmAberto]: 'Demonstração em aberto',
  [TIPO.orcamentoJaRevisado]: 'Orçamento já revisado',
  [TIPO.codigoJaCadastrado]: 'Código já cadastrado',
  [TIPO.fornecedorDivergente]: 'Fornecedor divergente',
  [TIPO.itemJaEmOrdem]: 'Item já está em uma ordem',
  [TIPO.faturamentoMinimoNaoAtingido]: 'Faturamento mínimo não atingido',
  [TIPO.ordemJaEnviada]: 'Ordem já enviada',
  [TIPO.papelDeSistema]: 'Papel de sistema',
  [TIPO.hierarquiaEmLaco]: 'Hierarquia em laço',
  [TIPO.valorNaoParcelavel]: 'Valor não parcelável',
  [TIPO.parcelasAcimaDoTeto]: 'Parcelas acima do teto',
  [TIPO.parcelaAbaixoDoMinimo]: 'Parcela abaixo do mínimo',
  [TIPO.liberacaoAcimaDoVendido]: 'Liberação acima do vendido',
  [TIPO.separacaoSemLiberacao]: 'Separação sem liberação',
  [TIPO.entregaSemSeparacao]: 'Entrega sem separação',
  [TIPO.entregaFechada]: 'Entrega fechada',
  [TIPO.entregaVazia]: 'Entrega vazia',
  [TIPO.entregaDeOutroPedido]: 'Entrega de outro pedido',
  [TIPO.periodoJaFechado]: 'Período já fechado',
  [TIPO.origemJaPaga]: 'Origem já paga',
  [TIPO.participanteJaApurado]: 'Participação já apurada',
  [TIPO.profissionalExigeTransferencia]: 'Troca de profissional exige transferência',
  [TIPO.reservaJaLancada]: 'Reserva técnica já lançada',
  [TIPO.naoEncontrado]: 'Não encontrado',
  [TIPO.senhaAtualInvalida]: 'Senha atual não confere',
  [TIPO.senhaFraca]: 'Senha fraca',
  [TIPO.naoImplementado]: 'Não implementado',
}

/**
 * `about:blank` é o tipo que NÃO distingue nada — ali o tipo é o próprio status,
 * e o título é a frase dele, também escrita na tabela do contrato.
 *
 * São estes seis porque são os que o contrato publica. Status fora da lista cai
 * no balde de `tituloDe`, e isso é decisão, não descuido — ver lá.
 */
export const TITULO_GENERICO_POR_STATUS: Record<number, string> = {
  400: 'Requisição inválida',
  401: 'Não autenticado',
  403: 'Sem permissão',
  404: 'Não encontrado',
  409: 'Conflito',
  500: 'Erro interno',
}

/**
 * O título que sai na resposta. **Do TIPO primeiro, do status só quando o tipo é
 * `about:blank`** — que é a regra inteira desta mudança.
 *
 * O balde do fim existe para status que a tabela não cobre e o Fastify produz
 * sozinho: `415` quando o `content-type` não casa com o que a operação aceita
 * (`FST_ERR_CTP_INVALID_MEDIA_TYPE`). Ele é uma recusa de pedido malformado, e a
 * frase honesta para ele é a de 4xx — não um `'Error'` que não é frase de nada.
 * Status novo que MEREÇA título próprio entra na tabela do contrato, por PR no
 * front, e daí nesta lista.
 */
export function tituloDe(tipo: TipoDeProblema, status: number): string {
  if (tipo !== TIPO.generico) return TITULO_POR_TIPO[tipo]
  return (
    TITULO_GENERICO_POR_STATUS[status] ?? (status < 500 ? 'Requisição inválida' : 'Erro interno')
  )
}

/** Um campo que a validação recusou, do jeito que o contrato descreve. */
export type ErroDeCampo = {
  /** Caminho no CORPO da requisição (`legalName`, `variants.0.priceCents`) —
   *  como o cliente o mandou. Nome de coluna do banco não serve: a tela não
   *  conhece o banco e não acharia o controle. */
  path: string
  message: string
}

export type Extensoes = {
  fields?: ErroDeCampo[]
  existingPartnerId?: string
}

export class ErroHttp extends Error {
  readonly status: number
  readonly titulo: string
  readonly tipo: TipoDeProblema
  readonly extensoes: Extensoes

  /**
   * **O título não é parâmetro.** Ele sai do TIPO, e quem escolhe o tipo já
   * disse tudo o que havia para escolher: passar os dois deixaria a mesma URN
   * sair com dois cabeçalhos diferentes, em dois caminhos diferentes, sem nada
   * reprovando.
   */
  constructor(
    status: number,
    detalhe: string,
    tipo: TipoDeProblema = TIPO.generico,
    extensoes: Extensoes = {},
  ) {
    super(detalhe)
    this.name = 'ErroHttp'
    this.status = status
    this.tipo = tipo
    this.titulo = tituloDe(tipo, status)
    this.extensoes = extensoes
  }
}

/** Sem sessão. Nunca usado para "logado, mas não pode" — isso é 403. */
export function naoAutenticado(
  detalhe = 'Sessão ausente ou expirada.',
  tipo: TipoDeProblema = TIPO.semSessao,
): ErroHttp {
  return new ErroHttp(401, detalhe, tipo)
}

/**
 * Logado e barrado. TRÊS casos, e os três são 403 por decisão do contrato:
 * `mustChangePassword` bloqueando domínio, empresa sem vínculo, e papel que não
 * alcança a escrita. Separados por `type`, nunca por texto.
 *
 * 403 e não 404 no caso do vínculo: dizer "não encontrado" esconderia de
 * propósito a existência da empresa, e o `tenantId` não é segredo — ele viaja em
 * `/auth/tenants`. O que é controlado é o acesso, não a existência.
 */
export function proibido(detalhe: string, tipo: TipoDeProblema = TIPO.generico): ErroHttp {
  return new ErroHttp(403, detalhe, tipo)
}

/**
 * Papel insuficiente para escrever.
 *
 * A mensagem nomeia o papel que a pessoa TEM, e não o que falta: "você é viewer"
 * é acionável (ela sabe a quem pedir), "é preciso ser operator-full" conta a
 * política de acesso do servidor a quem acabou de ser barrado por ela.
 */
export function papelInsuficiente(papel: string): ErroHttp {
  return proibido(`O papel \`${papel}\` não pode escrever neste recurso.`, TIPO.papelInsuficiente)
}

export function pedidoInvalido(
  detalhe: string,
  tipo: TipoDeProblema = TIPO.generico,
  extensoes: Extensoes = {},
): ErroHttp {
  return new ErroHttp(400, detalhe, tipo, extensoes)
}

/**
 * Validação por campo. A frase de topo é sempre a mesma e não tenta resumir o
 * que deu errado — quem diz isso é `fields[]`, ao lado de cada controle.
 */
export function camposInvalidos(fields: ErroDeCampo[]): ErroHttp {
  return pedidoInvalido('Confira os campos destacados.', TIPO.camposInvalidos, { fields })
}

export function naoEncontrado(detalhe: string): ErroHttp {
  return new ErroHttp(404, detalhe, TIPO.naoEncontrado)
}

export function conflito(
  detalhe: string,
  tipo: TipoDeProblema = TIPO.generico,
  extensoes: Extensoes = {},
): ErroHttp {
  return new ErroHttp(409, detalhe, tipo, extensoes)
}

/**
 * Recurso que EXIGE empresa e não tem uma na sessão.
 *
 * 409 e não 400: o contrato reserva este código para o caso, e o front trata
 * como pendência de AÇÃO da pessoa (escolher empresa), não como pedido malformado.
 * Vale para detalhe por id e para toda escrita — **listagem não usa isto**, ela
 * devolve `{rows:[],total:0}`, que é a semântica inegociável.
 */
export function semEmpresaAtiva(): ErroHttp {
  return conflito('Nenhuma empresa ativa na sessão.', TIPO.semEmpresaAtiva)
}

export function naoImplementado(operacao: string): ErroHttp {
  return new ErroHttp(
    501,
    `A operação \`${operacao}\` está no contrato e este servidor ainda não a implementa.`,
    TIPO.naoImplementado,
  )
}

export function corpoDoProblema(erro: ErroHttp, instancia: string): Record<string, unknown> {
  return {
    type: erro.tipo,
    title: erro.titulo,
    status: erro.status,
    detail: erro.message,
    instance: instancia,
    ...erro.extensoes,
  }
}
