/**
 * Monta o servidor a partir do CONTRATO, não de uma lista de rotas escrita à mão.
 *
 * `fastify-openapi-glue` lê `contracts/openapi-v1.json` e registra cada operação
 * com o schema de validação que o contrato descreve. A consequência prática é a
 * que se quer: **rota que não está no contrato não existe**, e parâmetro fora do
 * schema é 400 antes de chegar no handler — sem ninguém escrever validação.
 *
 * A outra consequência é que TODA operação do contrato ganha rota, inclusive as
 * que este servidor ainda não implementa. Elas respondem **501**, e isso é
 * melhor que 404: 404 diria "esse caminho não existe", quando o que é verdade é
 * "existe no contrato, o backend ainda não chegou nele".
 */

import path from 'node:path'
import fastifyCookie from '@fastify/cookie'
import fastifyCors from '@fastify/cors'
import fastifySession from '@fastify/session'
import Fastify, { type FastifyInstance } from 'fastify'
import openapiGlue from 'fastify-openapi-glue'
import { rotasDeAtividades } from '../../modules/atividades/rotas.ts'
import { rotasDeLookups } from '../../modules/catalogo/lookups.ts'
import { rotasDeCatalogo } from '../../modules/catalogo/rotas.ts'
import { rotasDeComissoes } from '../../modules/comissoes/rotas.ts'
import { rotasDeCompras } from '../../modules/compras/rotas.ts'
import { rotasDeOportunidades } from '../../modules/crm/oportunidades.ts'
import { rotasDePerdas } from '../../modules/crm/perdas.ts'
import { rotasDeCrm } from '../../modules/crm/rotas.ts'
import { rotasDeDashboard } from '../../modules/dashboard/rotas.ts'
import { rotasDeEntrega } from '../../modules/entrega/rotas.ts'
import { rotasDeDepositos } from '../../modules/estoque/depositos.ts'
import { rotasDeEstoque } from '../../modules/estoque/rotas.ts'
import { rotasDeSaldos } from '../../modules/estoque/saldos.ts'
import { rotasDeImpressao } from '../../modules/impressao/rotas.ts'
import { rotasDeObras } from '../../modules/obras/rotas.ts'
import { rotasDeOrcamento } from '../../modules/orcamento/rotas.ts'
import { rotasDePagamento } from '../../modules/pagamento/rotas.ts'
import { rotasDePapeis } from '../../modules/papeis/rotas.ts'
import { rotasDeParceiros } from '../../modules/parceiros/rotas.ts'
import { rotasDePessoas } from '../../modules/pessoas/rotas.ts'
import { rotasDePlanner } from '../../modules/planner/rotas.ts'
import { rotasDePerfisDeCusto } from '../../modules/precos/perfis.ts'
import { rotasDePrecos } from '../../modules/precos/rotas.ts'
import { rotasDeRelatorios } from '../../modules/relatorios/rotas.ts'
import { rotasDeSaude } from '../../modules/saude/rotas.ts'
import { rotasDeServicos } from '../../modules/servicos/rotas.ts'
import { rotasDeTarefas } from '../../modules/tarefas/rotas.ts'
import { rotasDeVendas } from '../../modules/vendas/rotas.ts'
import { auditoria } from '../auditoria/registro.ts'
import { ArmazemDeSessaoPostgres, agendarColheitaDeSessoes } from '../auth/armazem-de-sessao.ts'
import { rotasDeAutenticacao } from '../auth/rotas.ts'
import { pararMotor } from '../impressao/motor.ts'
import type { Roteador } from '../tenancy/roteador.ts'
import { borda } from './borda.ts'
import { corpoDoProblema, ErroHttp, naoImplementado } from './problema.ts'
import './tipos.ts'

const CONTRATO = path.resolve(import.meta.dirname, '../../../contracts/openapi-v1.json')

/** 12 horas. Jornada de trabalho com folga, sem virar sessão eterna. */
const DURACAO_DA_SESSAO_MS = 12 * 60 * 60 * 1000

/**
 * As ORIGENS que podem falar com esta API pelo navegador. Lista fechada, e é
 * fechada de propósito: `credentials: true` com origem aberta seria entregar a
 * sessão de quem estiver logado para qualquer página que a peça.
 *
 * Não há `*` possível aqui nem por engano — o próprio Fetch proíbe a combinação
 * `Access-Control-Allow-Origin: *` com `Allow-Credentials: true`. Isso torna a
 * lista uma decisão, não um esquecimento.
 *
 * `localhost` e `127.0.0.1` são origens DIFERENTES para o navegador, embora
 * sejam a mesma máquina, e o Vite imprime as duas ao subir. Deixar só uma faz o
 * dev funcionar ou não conforme o endereço que a pessoa copiou.
 *
 * Domínio novo (outro ambiente, front em outro host) entra AQUI, com PR — não
 * por variável de ambiente. Origem permitida é política, e política que muda no
 * `.env` da VM muda sem revisão e sem teste.
 */
export const ORIGENS_PERMITIDAS: readonly string[] = [
  'https://app.cabinetonline.cc',
  // Alias Pages do site real enquanto app.cabinetonline.cc não aponta pra ele:
  'https://app-real.cabinet-erp-web.pages.dev',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]

/**
 * Métodos declarados um a um porque o padrão do plugin é `GET,HEAD,POST` — e o
 * contrato tem `PUT` (que substitui o registro inteiro), `PATCH` e `DELETE`.
 * Aceitar o padrão faria toda edição morrer no preflight, e o sintoma chegaria
 * como "o botão de salvar não faz nada".
 */
const METODOS_PERMITIDOS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']

/**
 * `content-type` não está na lista segura do CORS, e sem ele nenhum corpo JSON
 * atravessa. É o único que o front precisa pedir: a sessão viaja no COOKIE, não
 * num cabeçalho, então não há `Authorization` nem cabeçalho de empresa para
 * liberar — quem quiser mandar outro tem de declarar aqui, e é essa a intenção.
 */
const CABECALHOS_PERMITIDOS = ['content-type']

/** 10 minutos de cache do preflight. Sem isto, toda escrita vira duas viagens. */
const VALIDADE_DO_PREFLIGHT_S = 600

export type OpcoesDoServidor = {
  /**
   * O ponto único que transforma organização em conexão. Substituiu o `pool`
   * solto: com um banco por organização, um pool no construtor seria o servidor
   * inteiro apontado para um cliente só.
   */
  roteador: Roteador
  /** Assina o cookie de sessão. 32 caracteres no mínimo — o plugin recusa menos. */
  segredoDeSessao: string
  producao?: boolean
  registrarLog?: boolean
  /**
   * Intervalo da varredura de sessões vencidas. Existe para o teste conseguir ver
   * a varredura acontecer sem esperar uma hora — em produção ninguém passa isto.
   */
  intervaloDaColheitaMs?: number | undefined
}

export async function construirServidor(opcoes: OpcoesDoServidor): Promise<FastifyInstance> {
  const { roteador, segredoDeSessao, producao = false, registrarLog = false } = opcoes

  const app = Fastify({ logger: registrarLog, trustProxy: producao })

  app.setErrorHandler((erro, req, reply) => {
    const httpish = erro instanceof ErroHttp ? erro : traduzir(erro)
    if (httpish.status >= 500) req.log.error({ err: erro }, 'erro não tratado')
    return reply
      .code(httpish.status)
      .type('application/problem+json')
      .send(corpoDoProblema(httpish, req.url))
  })

  app.setNotFoundHandler((req, reply) => {
    const erro = new ErroHttp(404, 'Este caminho não existe no contrato.')
    return reply.code(404).type('application/problem+json').send(corpoDoProblema(erro, req.url))
  })

  // CORS ANTES de cookie, sessão e borda, e a ordem é a regra.
  //
  // O preflight do navegador é um `OPTIONS` que NÃO carrega cookie — por
  // desenho do próprio Fetch. Se a borda rodasse primeiro, ela olharia a sessão
  // que não está lá e responderia 401; o navegador leria o 401 como "preflight
  // reprovado" e nunca chegaria a mandar o pedido de verdade, com cookie e tudo.
  // O resultado seria um front que falha em 100% das escritas e um backend cujos
  // logs mostram só 401 de anônimo. Registrado aqui, o plugin responde o
  // preflight e encerra o pedido antes que qualquer hook de autenticação exista.
  //
  // Origem FORA da lista: o plugin não escreve `Access-Control-Allow-Origin`, e
  // é esse cabeçalho — a ausência dele — que faz o navegador recusar. A resposta
  // ainda sai 204, e isso não é frouxidão: o preflight não é onde se autoriza
  // nada, é onde se ANUNCIA o que é permitido. Quem não foi anunciado não passa.
  //
  // O cookie continua `sameSite: 'lax'` (abaixo) e continua funcionando: para o
  // navegador, `app.cabinetonline.cc` e `api.cabinetonline.cc` são o MESMO site
  // (o rótulo registrável é o mesmo), e porta não conta para SameSite, então o
  // par `localhost:5173` → `localhost:3000` também é. Se o front um dia mudar
  // para um domínio de verdade diferente, esta lista não basta: o cookie passa a
  // exigir `sameSite: 'none'` + `secure`, e aí é outra decisão.
  await app.register(fastifyCors, {
    origin: [...ORIGENS_PERMITIDAS],
    credentials: true,
    methods: METODOS_PERMITIDOS,
    allowedHeaders: CABECALHOS_PERMITIDOS,
    maxAge: VALIDADE_DO_PREFLIGHT_S,
  })

  await app.register(fastifyCookie)
  await app.register(fastifySession, {
    secret: segredoDeSessao,
    // O cookie é OPACO: carrega o id da sessão e nada mais. Papel, empresa ativa
    // e validade moram no banco, onde podem ser revogados de um lado só.
    // A sessão mora no CONTROLE: ela é quem diz qual banco de produto abrir,
    // então não pode morar dentro de um deles.
    store: new ArmazemDeSessaoPostgres(roteador.controle),
    saveUninitialized: false,
    rolling: true,
    cookieName: 'cabinet_sessao',
    cookie: {
      path: '/',
      httpOnly: true,
      // `lax` e não `none`: em dev o front chega pelo proxy do Vite, mesma
      // origem. `none` exigiria `Secure` e transformaria dev em HTTPS por causa
      // de um cookie.
      sameSite: 'lax',
      secure: producao,
      maxAge: DURACAO_DA_SESSAO_MS,
    },
  })
  // A varredura de sessões vencidas nasce e morre com o servidor. Ela não é
  // request nem rota: é a única rotina do processo, e sem ela a tabela
  // `sessions` só cresce (quem fecha o navegador nunca chama `destroy`).
  const colheita = agendarColheitaDeSessoes(roteador.controle, {
    intervaloMs: opcoes.intervaloDaColheitaMs,
    aoFalhar: (erro) => app.log.error({ err: erro }, 'varredura de sessões vencidas falhou'),
  })
  app.addHook('onClose', async () => {
    colheita.parar()
    // O Chromium do motor de impressão é UM processo, reusado entre requests
    // (`src/core/impressao/motor.ts`). Sem fechá-lo aqui, o processo do Node não
    // sai — e em teste isso vira suíte que termina e não devolve o terminal.
    await pararMotor()
  })

  // A auditoria só decora o request e captura o id da resposta; quem escreve é a
  // borda, no `onSend`, dentro da transação. Registrada antes dela por leitura —
  // decoração antes de quem a usa —, e não por dependência de ordem de hook.
  await app.register(auditoria)
  await app.register(borda, { roteador })

  const manipuladores: Record<string, ReturnType<typeof rotasDeSaude>[string]> = {
    ...rotasDeSaude(roteador),
    ...rotasDePapeis(),
    ...rotasDeAutenticacao(roteador),
    ...rotasDeCatalogo(),
    ...rotasDeLookups(),
    ...rotasDeEstoque(),
    ...rotasDeDepositos(),
    ...rotasDeSaldos(),
    ...rotasDeServicos(),
    ...rotasDePrecos(),
    ...rotasDePerfisDeCusto(),
    ...rotasDeParceiros(),
    ...rotasDeObras(),
    ...rotasDePagamento(),
    ...rotasDeImpressao(),
    ...rotasDeOrcamento(),
    ...rotasDeTarefas(),
    ...rotasDeCrm(),
    ...rotasDeOportunidades(),
    ...rotasDePerdas(),
    ...rotasDePessoas(),
    ...rotasDePlanner(),
    ...rotasDeVendas(),
    ...rotasDeEntrega(),
    ...rotasDeCompras(),
    ...rotasDeComissoes(),
    ...rotasDeAtividades(),
    ...rotasDeDashboard(),
    ...rotasDeRelatorios(),
  }

  await app.register(openapiGlue, {
    specification: CONTRATO,
    // Operação sem handler vira 501, e não o 500 "not implemented" que o glue
    // dá por padrão. Quem exige o quê é decidido pela borda, a partir do caminho
    // que o próprio glue registrou — ver `classificacao.ts`.
    operationResolver: (operationId: string) =>
      manipuladores[operationId] ??
      (() => {
        throw naoImplementado(operationId)
      }),
  })

  return app
}

/** Erro que não é nosso vira 500 sem vazar mensagem interna para o cliente. */
function traduzir(erro: unknown): ErroHttp {
  const comStatus = erro as { statusCode?: number; message?: string; validation?: unknown }
  if (typeof comStatus?.statusCode === 'number' && comStatus.statusCode < 500) {
    // Erro de validação do próprio Fastify (schema do contrato): a mensagem dele
    // é útil e não expõe nada — diz qual campo está errado.
    // O título sai do status, e não mais de um `'Error'` escrito aqui — quem
    // decide o texto é a tabela do contrato. Ver `tituloDe`.
    return new ErroHttp(comStatus.statusCode, comStatus.message ?? 'Pedido inválido.')
  }
  return new ErroHttp(500, 'Erro interno.')
}
