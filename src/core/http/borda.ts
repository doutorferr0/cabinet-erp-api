/**
 * A BORDA. Onde a sessão vira empresa declarada, e onde o pedido é recusado.
 *
 * O RLS entrega imunidade a `WHERE` esquecido. O que ele **não** entrega é
 * imunidade a chamador malicioso: ele confia no GUC, e o GUC não pode confiar em
 * nada que venha de fora. Este arquivo é a metade que falta.
 *
 * A ordem é a regra, e ela não é estética:
 *
 *   1. **sem sessão → 401** (`onRequest`, antes até da validação de schema)
 *   2. **precisa trocar a senha → 403** em rota de domínio. 403 e nunca 401:
 *      401 diria "sua credencial não vale" e o cliente tentaria logar de novo,
 *      num laço. A credencial vale; o que falta é um passo. Está no contrato.
 *   3. **sem empresa ativa** → **lista vazia** na leitura, **409** na escrita e
 *      no detalhe por id. A leitura de lista vazia é semântica do contrato:
 *      operador recém-criado, sem vínculo nenhum, vê tela vazia — não erro.
 *      Escrever é impossível sem empresa, e 409 (não 400) é o código que o
 *      contrato reserva para isso: o pedido está bem formado, falta uma escolha.
 *   4. **empresa ativa sem vínculo → 403**, conferido DENTRO da transação já
 *      recortada pela política, antes de qualquer query de negócio.
 *   5. **papel sem a AÇÃO que o caminho exige → 403** com `type` próprio. Sai da
 *      MESMA consulta do passo 4 — o vínculo já era lido, e o poder vem junto
 *      pelo mesmo preço. Leitura não passa por aqui: quem tem vínculo lê o da
 *      empresa em que tem vínculo, e é para isso que o Visualizador existe.
 *
 *      **O passo 5 não é o último degrau de autorização, e é bom saber disso
 *      aqui:** ele decide o acesso à FAMÍLIA de caminho, sem olhar o corpo. As
 *      exceções da venda (`PERMISSOES_FINAS` — desconto acima do teto, valor
 *      diferente do de tabela) dependem do que veio no corpo e são conferidas no
 *      handler, com o `poder` que esta borda deixa em `req.poder`. Ver
 *      `src/modules/orcamento/especiais.ts`.
 *
 *      Até 2026-08-22 o passo 5 comparava DEGRAU (`alcanca(papel, minimo)`).
 *      Desde a issue #84 ele pergunta se o conjunto de ações do papel contém a
 *      ação exigida pelo caminho. O que a borda decide não mudou; o que ela
 *      compara, sim — e é por isso que o papel do vínculo continua saindo do
 *      banco, dentro da transação já recortada, e nunca do cookie.
 *
 * A transação do request abre aqui, no passo 4, e fecha no `onSend`: COMMIT se a
 * resposta é 2xx/3xx, ROLLBACK caso contrário. Handler nenhum abre conexão — o
 * teste de arquitetura reprova quem tentar.
 *
 * Entre o fim do handler e o COMMIT há um passo a mais desde a issue #102: o
 * RASTRO de auditoria (`src/core/auditoria/registro.ts`). Ele é escrito aqui, e
 * não pelos handlers, porque este é o único ponto do código que vê toda mutação
 * de domínio passar — e porque só daqui ele cabe dentro da mesma transação.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import { gravarRastros } from '../auditoria/registro.ts'
import { PERMISSAO_RESERVADA, poderPermite } from '../auth/permissoes.ts'
import { poderNoVinculo } from '../auth/repositorio.ts'
import { declararEmpresa } from '../tenancy/contexto.ts'
import type { Roteador } from '../tenancy/roteador.ts'
import { classificar, type Exigencia } from './classificacao.ts'
import { naoAutenticado, papelInsuficiente, proibido, semEmpresaAtiva, TIPO } from './problema.ts'
import './tipos.ts'

/** Métodos que só leem. Para eles, "sem empresa" é lista vazia, não erro. */
const SO_LEITURA = new Set(['GET', 'HEAD', 'OPTIONS'])

async function plugin(app: FastifyInstance, opcoes: { roteador: Roteador }): Promise<void> {
  const { roteador } = opcoes

  app.decorateRequest('db', undefined)
  // Por GETTER, e não por valor: o Fastify 5 recusa decorator de request com
  // tipo de referência (`FST_ERR_DEC_REFERENCE_TYPE`), justamente para que
  // ninguém compartilhe estado mutável entre requests sem perceber. Aqui o
  // compartilhamento é o ponto — o pool do controle é um só na instalação —, e o
  // getter é como se declara isso de propósito.
  app.decorateRequest('controle', { getter: () => roteador.controle })
  app.decorateRequest('empresaAtiva', null)
  app.decorateRequest('poder', null)

  /**
   * Caminho que não casou com rota nenhuma não passa pela borda: quem responde é
   * o 404. Sem esta saída, `GET /api/inventado` sem cookie sairia 401 e diria a
   * um anônimo que existe alguma coisa em `/api` — informação que o 404 não dá.
   */
  const exigenciaDe = (rota: string | undefined): Exigencia | null =>
    rota === undefined ? null : classificar(rota)

  // `onRequest`: antes da validação de schema. Pedido sem sessão tem de sair com
  // 401 mesmo que o corpo também esteja errado — 400 primeiro contaria ao
  // anônimo qual é o formato aceito.
  app.addHook('onRequest', async (req) => {
    const exigencia = exigenciaDe(req.routeOptions.url)
    if (exigencia === null || exigencia.publica) return

    if (!req.session?.employeeId) {
      throw naoAutenticado()
    }
    if (exigencia.dominio && req.session.mustChangePassword) {
      // O front distingue este 403 do 403 de vínculo pelo `type`, e não pelo
      // texto: código é para código, mensagem é para gente.
      throw proibido('É preciso trocar a senha antes de usar o sistema.', TIPO.senhaPrecisaTrocar)
    }
  })

  app.addHook('preHandler', async (req) => {
    const exigencia = exigenciaDe(req.routeOptions.url)
    if (exigencia === null || !exigencia.dominio) return

    const empresa = req.session.activeTenantId ?? null
    req.empresaAtiva = empresa

    if (empresa === null) {
      // LEITURA segue e o handler decide: listagem devolve vazio (semântica do
      // contrato), detalhe por id recusa com 409. ESCRITA para aqui — e para com
      // **409**, não 400: é o código que o contrato reserva para "o recurso exige
      // empresa", e o front o trata como pendência de AÇÃO da pessoa (escolher
      // empresa), não como pedido malformado que ela deveria corrigir no corpo.
      if (SO_LEITURA.has(req.method)) return
      throw semEmpresaAtiva()
    }

    // O BANCO vem da organização da SESSÃO, e de nenhum outro lugar. Não há
    // caminho por onde o cliente informe organização — nem cabeçalho, nem
    // parâmetro, nem corpo —, porque um id de organização que o pedido escolhe é
    // o pedido escolhendo o banco de quem ele quiser ler. O roteador é o único
    // ponto que abre pool, e ele confere que o banco aberto é mesmo o dessa
    // organização antes de devolvê-lo.
    const pool = await roteador.daOrganizacao(req.session.organizationId)

    const cliente = await pool.connect()
    try {
      await cliente.query('BEGIN')
      await declararEmpresa(cliente, empresa)
      const poder = await poderNoVinculo(cliente, req.session.employeeId)
      if (poder === null) {
        throw proibido('Usuário não tem vínculo com a empresa ativa.', TIPO.semVinculoComEmpresa)
      }
      // A ação exigida é do CAMINHO, e a leitura não a consulta. Note que isto
      // roda depois do BEGIN e antes do handler: a recusa não deixa meia escrita
      // atrás de si porque nada foi escrito ainda — e o `onSend` faz ROLLBACK de
      // qualquer forma, porque 403 não é 2xx.
      //
      // O `??` é a mesma rede de `permissaoDaFamilia`, um degrau acima: se a
      // classificação chegar aqui sem ação declarada num caminho de domínio, o
      // pedido morre fechado em vez de passar sem exigência nenhuma.
      const exigida = exigencia.permissaoParaEscrever ?? PERMISSAO_RESERVADA
      if (!SO_LEITURA.has(req.method) && !poderPermite(poder, exigida)) {
        throw papelInsuficiente(poder.papel)
      }
      // O poder segue para o handler porque a borda decidiu só metade da
      // pergunta: ela sabe se esta pessoa escreve nesta FAMÍLIA, e não sabe se o
      // que ela mandou no corpo pede exceção (`PERMISSOES_FINAS`). Entregue
      // depois da recusa acima, e não antes, para que ninguém leia `req.poder`
      // como "passou pela borda" — quem não passa não chega ao handler.
      req.poder = poder
    } catch (erro) {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
      throw erro
    }
    req.db = cliente
  })

  app.addHook('onSend', async (req, reply, payload) => {
    // O rastro entra ANTES do COMMIT e no MESMO cliente: a mutação e o registro
    // dela são uma escrita só. `gravarRastros` pode lançar, e lançar aqui é o
    // comportamento pedido — o `catch` desfaz a transação inteira e o pedido sai
    // 500. Uma escrita que o servidor não consegue registrar não pode persistir
    // como se nada tivesse acontecido.
    //
    // O erro volta para o `setErrorHandler`, que responde e faz este mesmo hook
    // rodar de novo. Na segunda passada o status já é 500, `gravarRastros`
    // devolve 0 sem tocar no banco, e `fechar` acha o cliente já devolvido: não
    // há laço.
    if (req.db !== undefined && reply.statusCode < 400) {
      try {
        await gravarRastros(req, req.db, reply.statusCode)
      } catch (erro) {
        req.log.error({ err: erro }, 'falha ao gravar o rastro de auditoria')
        await fechar(req, false)
        throw erro
      }
    }
    await fechar(req, reply.statusCode < 400)
    return payload
  })

  // Rede de segurança: se o `onSend` não chegou a rodar (conexão abortada pelo
  // cliente, por exemplo), a conexão volta para o pool aqui em vez de vazar.
  app.addHook('onResponse', async (req) => {
    await fechar(req, false)
  })
}

async function fechar(req: FastifyRequest, confirmar: boolean): Promise<void> {
  const cliente = req.db
  if (!cliente) return
  req.db = undefined
  try {
    await cliente.query(confirmar ? 'COMMIT' : 'ROLLBACK')
  } catch (erro) {
    req.log.error({ err: erro }, 'falha ao fechar a transação do request')
  } finally {
    cliente.release()
  }
}

export const borda = fp(plugin, { name: 'cabinet-borda', dependencies: ['@fastify/session'] })
