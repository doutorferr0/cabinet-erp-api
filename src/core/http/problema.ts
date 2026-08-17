/**
 * `application/problem+json` (RFC 9457) — a forma única de erro do contrato.
 *
 * **O discriminador de máquina viaja em `type`, não num campo extra.** Não é
 * preferência: `ProblemDetails` do contrato tem shape FECHADO (`type`, `title`,
 * `status`, `detail`, `instance`), e o serializador do Fastify apaga em silêncio
 * qualquer propriedade fora dele. Um `code` inventado sairia do handler e não
 * chegaria ao cliente — erro que passa em teste de unidade e some no fio.
 *
 * `type` é exatamente o campo que a RFC reserva para identificar o TIPO do
 * problema, então não há nada a inventar: URN estável aqui, mensagem legível em
 * `detail`. Código é para código, texto é para gente.
 *
 * Uma exceção declarada no próprio contrato: `/health/db` responde
 * `ReadinessStatus` também no 503, porque quem lê prova de vida é orquestrador.
 */

/** URNs estáveis. Mudar um destes é mudança de contrato com o front. */
export const TIPO = {
  generico: 'about:blank',
  semSessao: 'urn:cabinet:erro:sem-sessao',
  senhaPrecisaTrocar: 'urn:cabinet:erro:senha-precisa-trocar',
  semVinculoComEmpresa: 'urn:cabinet:erro:sem-vinculo-com-empresa',
  semEmpresaAtiva: 'urn:cabinet:erro:sem-empresa-ativa',
  ordenacaoInvalida: 'urn:cabinet:erro:ordenacao-invalida',
  senhaAtualInvalida: 'urn:cabinet:erro:senha-atual-invalida',
  senhaFraca: 'urn:cabinet:erro:senha-fraca',
  naoImplementado: 'urn:cabinet:erro:nao-implementado',
} as const

export class ErroHttp extends Error {
  readonly status: number
  readonly titulo: string
  readonly tipo: string

  constructor(status: number, titulo: string, detalhe: string, tipo: string = TIPO.generico) {
    super(detalhe)
    this.name = 'ErroHttp'
    this.status = status
    this.titulo = titulo
    this.tipo = tipo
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
 * Logado e barrado. Dois casos, e os dois são 403 por decisão do contrato:
 * `mustChangePassword` bloqueando domínio, e empresa sem vínculo.
 *
 * 403 e não 404 no caso do vínculo: dizer "não encontrado" esconderia de
 * propósito a existência da empresa, e o `tenantId` não é segredo — ele viaja em
 * `/auth/tenants`. O que é controlado é o acesso, não a existência.
 */
export function proibido(detalhe: string, tipo: string = TIPO.generico): ErroHttp {
  return new ErroHttp(403, 'Forbidden', detalhe, tipo)
}

export function pedidoInvalido(detalhe: string, tipo: string = TIPO.generico): ErroHttp {
  return new ErroHttp(400, 'Bad Request', detalhe, tipo)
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
  }
}
