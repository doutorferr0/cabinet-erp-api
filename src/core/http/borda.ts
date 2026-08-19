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
 *   5. **papel que não alcança a escrita → 403** com `type` próprio. Sai da
 *      MESMA linha do passo 4 — o vínculo já era lido, o papel vinha junto e era
 *      descartado. Leitura não passa por aqui: quem tem vínculo lê o da empresa
 *      em que tem vínculo, e é para isso que `viewer` existe.
 *
 * A transação do request abre aqui, no passo 4, e fecha no `onSend`: COMMIT se a
 * resposta é 2xx/3xx, ROLLBACK caso contrário. Handler nenhum abre conexão — o
 * teste de arquitetura reprova quem tentar.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify'
import fp from 'fastify-plugin'
import type { Pool } from 'pg'
import { alcanca } from '../auth/papeis.ts'
import { papelNoVinculo } from '../auth/repositorio.ts'
import { declararEmpresa } from '../tenancy/contexto.ts'
import { classificar, type Exigencia } from './classificacao.ts'
import { naoAutenticado, papelInsuficiente, proibido, semEmpresaAtiva, TIPO } from './problema.ts'
import './tipos.ts'

/** Métodos que só leem. Para eles, "sem empresa" é lista vazia, não erro. */
const SO_LEITURA = new Set(['GET', 'HEAD', 'OPTIONS'])

async function plugin(app: FastifyInstance, opcoes: { pool: Pool }): Promise<void> {
  const { pool } = opcoes

  app.decorateRequest('db', undefined)
  app.decorateRequest('empresaAtiva', null)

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

    const cliente = await pool.connect()
    try {
      await cliente.query('BEGIN')
      await declararEmpresa(cliente, empresa)
      const papel = await papelNoVinculo(cliente, req.session.employeeId)
      if (papel === null) {
        throw proibido('Usuário não tem vínculo com a empresa ativa.', TIPO.semVinculoComEmpresa)
      }
      // O papel exigido é do CAMINHO, e a leitura não o consulta. Note que isto
      // roda depois do BEGIN e antes do handler: a recusa não deixa meia escrita
      // atrás de si porque nada foi escrito ainda — e o `onSend` faz ROLLBACK de
      // qualquer forma, porque 403 não é 2xx.
      if (!SO_LEITURA.has(req.method) && !alcanca(papel, exigencia.papelParaEscrever ?? 'owner')) {
        throw papelInsuficiente(papel)
      }
    } catch (erro) {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
      throw erro
    }
    req.db = cliente
  })

  app.addHook('onSend', async (req, reply, payload) => {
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
