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
  codigoJaCadastrado: 'urn:cabinet:erro:codigo-ja-cadastrado',
  hierarquiaEmLaco: 'urn:cabinet:erro:hierarquia-em-laco',
  naoEncontrado: 'urn:cabinet:erro:nao-encontrado',
  senhaAtualInvalida: 'urn:cabinet:erro:senha-atual-invalida',
  senhaFraca: 'urn:cabinet:erro:senha-fraca',
  naoImplementado: 'urn:cabinet:erro:nao-implementado',
} as const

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
  readonly tipo: string
  readonly extensoes: Extensoes

  constructor(
    status: number,
    titulo: string,
    detalhe: string,
    tipo: string = TIPO.generico,
    extensoes: Extensoes = {},
  ) {
    super(detalhe)
    this.name = 'ErroHttp'
    this.status = status
    this.titulo = titulo
    this.tipo = tipo
    this.extensoes = extensoes
  }
}

/** Sem sessão. Nunca usado para "logado, mas não pode" — isso é 403. */
export function naoAutenticado(
  detalhe = 'Sessão ausente ou expirada.',
  tipo: string = TIPO.semSessao,
): ErroHttp {
  return new ErroHttp(401, 'Unauthorized', detalhe, tipo)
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
export function proibido(detalhe: string, tipo: string = TIPO.generico): ErroHttp {
  return new ErroHttp(403, 'Forbidden', detalhe, tipo)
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
  tipo: string = TIPO.generico,
  extensoes: Extensoes = {},
): ErroHttp {
  return new ErroHttp(400, 'Bad Request', detalhe, tipo, extensoes)
}

/**
 * Validação por campo. A frase de topo é sempre a mesma e não tenta resumir o
 * que deu errado — quem diz isso é `fields[]`, ao lado de cada controle.
 */
export function camposInvalidos(fields: ErroDeCampo[]): ErroHttp {
  return pedidoInvalido('Confira os campos destacados.', TIPO.camposInvalidos, { fields })
}

export function naoEncontrado(detalhe: string): ErroHttp {
  return new ErroHttp(404, 'Not Found', detalhe, TIPO.naoEncontrado)
}

export function conflito(
  detalhe: string,
  tipo: string = TIPO.generico,
  extensoes: Extensoes = {},
): ErroHttp {
  return new ErroHttp(409, 'Conflict', detalhe, tipo, extensoes)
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
    'Not Implemented',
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
