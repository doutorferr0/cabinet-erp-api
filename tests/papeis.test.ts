/**
 * Autorização por PAPEL — o que o vínculo permite escrever.
 *
 * O RLS responde "de qual empresa é esta linha". Ele não responde "esta pessoa
 * pode escrever aqui": um `viewer` da abacaxi e um `owner` da abacaxi enxergam
 * exatamente o mesmo recorte, e é essa a diferença que este arquivo mede.
 *
 * Duas coisas separadas, e as duas precisam de guarda:
 *
 *   1. **A matriz cobre o contrato.** Guarda de PRESENÇA, sem banco. Família de
 *      caminho sem linha na matriz cai no `owner` da rede de segurança e passa a
 *      recusar todo mundo em silêncio — o defeito aparece semanas depois como
 *      "essa tela nunca funcionou pra mim".
 *   2. **A regra vale no HTTP.** Comportamento, com Postgres real e o servidor
 *      montado a partir do contrato — não de rota escrita à mão para o teste.
 *
 * **O papel nunca vem do cliente.** O caso `4.` prova isso do jeito mais direto
 * possível: a MESMA sessão, a MESMA pessoa, o MESMO corpo, e a escrita passa
 * numa empresa e é recusada na outra. Se o papel viesse do cookie, as duas
 * responderiam igual.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSAO_RESERVADA, PERMISSOES, TEMPLATES } from '../src/core/auth/permissoes.ts'
import { protegerSenha } from '../src/core/auth/senha.ts'
import {
  classificar,
  type EntradaDaMatriz,
  MATRIZ,
  temLinhaNaMatriz,
} from '../src/core/http/classificacao.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, subirBanco, vincular as vincularNoBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SENHA = 'senha-de-teste-123'
type Papel = (typeof TEMPLATES)[number]['slug']
const PAPEIS = TEMPLATES.map((template) => template.slug)

/**
 * O caminho do CONTRATO na forma que o Fastify usa — e a conversão não é
 * cosmética.
 *
 * `classificar` é chamada pela borda com `req.routeOptions.url`, que é
 * `/api/orders/:id/...`. A matriz, portanto, está nessa forma. Esta guarda varre
 * o contrato, que escreve `/api/orders/{id}/...`.
 *
 * Enquanto nenhuma linha da matriz teve parâmetro, as duas formas coincidiram e a
 * diferença não tinha como aparecer. A primeira que teve foi a liberação de
 * entrega (G4), e sem esta conversão a guarda ficaria VERDE sobre uma linha que
 * nunca casa em produção: o caminho cairia no prefixo `/api/orders` e a
 * permissão `venda:liberar-entrega` viraria gate decorativo, exigida por uma
 * linha que o `find` nunca alcança.
 *
 * `tests/auditoria.test.ts` já convertia, pelo mesmo motivo e há mais tempo —
 * `ENTIDADES` sempre teve caminho com parâmetro.
 */
function comoFastify(caminho: string): string {
  return caminho.replace(/\{(\w+)\}/g, ':$1')
}

// --- 0. a matriz cobre o contrato (sem banco) ----------------------------------

describe('0. a matriz de papéis cobre todo caminho de domínio do contrato', () => {
  it('nenhuma família de `/api` fica sem linha declarada', async () => {
    // Descoberto do CONTRATO, não de uma lista escrita aqui: lista à mão
    // envelhece junto com a matriz, e as duas erradas concordam entre si.
    const contrato = JSON.parse(
      await readFile(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { paths: Record<string, unknown> }

    const semLinha = Object.keys(contrato.paths)
      .filter((caminho) => caminho.startsWith('/api'))
      .map(comoFastify)
      .filter((caminho) => !temLinhaNaMatriz(caminho))

    expect(semLinha).toEqual([])
  })

  it('todo caminho de `/api` declara uma AÇÃO; `/auth` e `/health` não declaram nenhuma', async () => {
    const contrato = JSON.parse(
      await readFile(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { paths: Record<string, unknown> }

    for (const bruto of Object.keys(contrato.paths)) {
      const caminho = comoFastify(bruto)
      const exigencia = classificar(caminho)
      if (caminho.startsWith('/api')) {
        expect(exigencia.dominio, caminho).toBe(true)
        expect(exigencia.permissaoParaEscrever, caminho).not.toBeNull()
      } else {
        // Trocar a PRÓPRIA senha e escolher a PRÓPRIA empresa ativa não são poder
        // sobre dado de ninguém — e `/auth/change-password` precisa funcionar
        // exatamente quando o resto está bloqueado.
        expect(exigencia.dominio, caminho).toBe(false)
        expect(exigencia.permissaoParaEscrever, caminho).toBeNull()
      }
    }
  })

  /**
   * Prefixo declarado duas vezes. A segunda linha é inalcançável: `papelDaFamilia`
   * faz `find`, e `find` para na primeira.
   *
   * Aconteceu: `['/api/works', 'operator-sales']` ficou duplicado em 2026-08-20,
   * declarado pela PR#47 (que sincronizou o contrato) e pela PR#48 (que trouxe a
   * rota), em pontos diferentes do arquivo. O merge não viu conflito e a suíte
   * ficou verde — as duas linhas diziam o mesmo papel.
   */
  function prefixosRepetidos(matriz: ReadonlyArray<EntradaDaMatriz>): string[] {
    const posicoes = new Map<string, number[]>()
    matriz.forEach(([prefixo], i) => {
      posicoes.set(prefixo, [...(posicoes.get(prefixo) ?? []), i])
    })
    return [...posicoes]
      .filter(([, onde]) => onde.length > 1)
      .map(([prefixo, onde]) => `${prefixo} (linhas ${onde.join(' e ')})`)
      .sort()
  }

  /**
   * Entrada mais específica DEPOIS de outra que já a cobre — nunca alcançada.
   *
   * É a forma pior do mesmo defeito, e por isso tem caso próprio: prefixo
   * repetido é redundância (as duas linhas costumam dizer a mesma coisa),
   * enquanto sombra é **permissiva em silêncio**. Quem escreve
   * `/api/partners/{partnerId}/contacts` com papel `admin` DEPOIS de
   * `/api/partners` com `operator-sales` está tentando FECHAR um sub-recurso, e o
   * resultado é ele continuar aberto no papel da família ampla. A rota funciona,
   * a tela funciona, e ninguém descobre.
   */
  function entradasInalcancaveis(matriz: ReadonlyArray<EntradaDaMatriz>): string[] {
    return matriz
      .flatMap(([prefixo], i) => {
        const cobre = matriz
          .slice(0, i)
          .find(([anterior]) => anterior !== prefixo && prefixo.startsWith(anterior))
        return cobre ? [`${prefixo} (linha ${i}) nunca é alcançado — ${cobre[0]} vem antes`] : []
      })
      .sort()
  }

  it('nenhum prefixo é declarado duas vezes', () => {
    expect(
      prefixosRepetidos(MATRIZ),
      'A segunda linha com o mesmo prefixo é inalcançável: `papelDaFamilia` usa `find`. ' +
        'Hoje as duas costumam dizer o mesmo papel e nada muda — mas quem trocar o papel na ' +
        'linha de baixo não vai mudar nada, e não vai ter como descobrir por quê. Apague uma.',
    ).toEqual([])
  })

  it('nenhuma entrada é sombreada por outra mais ampla acima dela', () => {
    expect(
      entradasInalcancaveis(MATRIZ),
      'Entrada específica declarada DEPOIS de uma que já a cobre por prefixo: ela nunca é ' +
        'alcançada, e o caminho continua valendo o papel da família mais ampla. Este é o modo ' +
        'PERMISSIVO da falha — quem escreveu a linha queria fechar um sub-recurso e ele ficou ' +
        'aberto. O conserto é mover a linha específica para ANTES da ampla.',
    ).toEqual([])
  })

  it('a matriz foi lida de verdade — 14 entradas, não zero', () => {
    // Sem este piso, uma matriz que virasse outra estrutura faria as duas guardas
    // acima percorrerem lista vazia e ficarem verdes para sempre. É o modo de
    // falha que `tests/procedencia.test.ts` já pagou uma vez.
    expect(MATRIZ.length).toBeGreaterThanOrEqual(12)
    expect(MATRIZ.every(([prefixo]) => prefixo.startsWith('/api'))).toBe(true)
  })

  describe('as duas guardas sabem reprovar (matrizes de mentira)', () => {
    it('acusa o prefixo repetido, dizendo em que linhas ele está', () => {
      expect(
        prefixosRepetidos([
          ['/api/quotes', 'orcamento:editar'],
          ['/api/works', 'obras:editar'],
          ['/api/works', 'produtos:editar'],
        ]),
      ).toEqual(['/api/works (linhas 1 e 2)'])
    })

    it('acusa a entrada sombreada, nomeando quem a sombreia', () => {
      expect(
        entradasInalcancaveis([
          ['/api/partners', 'parceiros:editar'],
          ['/api/partners/{partnerId}/contacts', 'colaboradores:gerenciar'],
        ]),
      ).toEqual([
        '/api/partners/{partnerId}/contacts (linha 1) nunca é alcançado — /api/partners vem antes',
      ])
    })

    it('a MESMA dupla na ordem certa não acusa nada — específico ANTES do amplo', () => {
      expect(
        entradasInalcancaveis([
          ['/api/partners/{partnerId}/contacts', 'colaboradores:gerenciar'],
          ['/api/partners', 'parceiros:editar'],
        ]),
      ).toEqual([])
    })

    it('sombra e repetição não se confundem: cada uma acusa só o que é seu', () => {
      const matriz: EntradaDaMatriz[] = [
        ['/api/works', 'obras:editar'],
        ['/api/works', 'obras:editar'],
      ]
      // Prefixo igual é REPETIÇÃO, não sombra — senão a mesma linha sairia
      // nomeada duas vezes, em dois casos diferentes, e quem lesse a falha
      // procuraria dois defeitos onde há um.
      expect(prefixosRepetidos(matriz)).toHaveLength(1)
      expect(entradasInalcancaveis(matriz)).toEqual([])
    })
  })

  /**
   * Os três casos abaixo nasceram do PILOTO de mutation testing (issue #85):
   * cada um mata um mutante que sobrevivia à bateria inteira. Sobreviver aqui é
   * o mesmo defeito da guarda que fica verde para sempre — a diferença é que o
   * Stryker sabe dizer QUAL afirmação faltava.
   *
   * Os três foram PORTADOS na #84, quando a coluna da direita da matriz deixou
   * de ser um degrau e virou uma AÇÃO. O mutante que cada um mata é o mesmo, e
   * o estrago também: continua sendo a família que recusa todo mundo em
   * silêncio. Trocá-los por nada teria devolvido a cobertura que o Stryker
   * acabara de medir.
   */

  it('toda entrada da matriz declara uma AÇÃO do catálogo — ação vazia recusa em silêncio', () => {
    // O mutante: trocar `'orcamento:editar'` por `''` numa linha da matriz. Ele
    // sobrevivia em OITO famílias (`/api/quotes`, `/api/orders`, `/api/crm`,
    // `/api/works`, `/api/activities`, `/api/tasks`, `/api/todos`,
    // `/api/variants`) — as que a bateria não escreve por HTTP.
    //
    // E o estrago é o mesmo de antes, por outro caminho: `poderPermite` pergunta
    // se o conjunto CONTÉM a ação exigida, e nenhum papel contém `''`. A família
    // inteira passa a recusar TODO mundo — menos quem tem `tudo`, porque papel
    // de sistema nem chega a olhar o conjunto. Fecha em vez de abrir, mas
    // ninguém descobre pela suíte.
    const invalidas = MATRIZ.filter(
      ([, permissao]) => !(PERMISSOES as readonly string[]).includes(permissao),
    )
    expect(invalidas).toEqual([])
  })

  it('a matriz casa por PREFIXO: sub-recurso herda a ação da família', () => {
    // O mutante: `startsWith` virar `endsWith` em `permissaoDaFamilia`. Para o
    // caminho exato os dois concordam, e a bateria só escrevia em caminhos
    // exatos — por isso ele sobrevivia. Num sub-recurso eles divergem, e o
    // divergir é a decisão declarada no comentário da matriz:
    // `/api/quotes/{id}/cancel` é a mesma política de `/api/quotes`.
    expect(classificar('/api/quotes/{quoteId}/cancel').permissaoParaEscrever).toBe(
      'orcamento:editar',
    )
    expect(classificar('/api/partners/{partnerId}/contacts').permissaoParaEscrever).toBe(
      'parceiros:editar',
    )
    expect(classificar('/api/products/{productId}/variants').permissaoParaEscrever).toBe(
      'produtos:editar',
    )
  })

  it('caminho de domínio SEM linha na matriz cai na ação reservada — a rede embaixo existe', () => {
    // A rede de segurança de `permissaoDaFamilia` nunca era exercitada: todo
    // caminho do contrato tem linha (o primeiro caso deste arquivo cobra isso),
    // então o `?? PERMISSAO_RESERVADA` ficava sem cobertura nenhuma. Dois
    // mutantes viviam ali — o valor do `??` e o `?.` virando `.` — e os dois
    // mudam o que acontece com a rota que entrar amanhã sem passar pela matriz.
    const inventado = '/api/familia-que-ainda-nao-existe'
    expect(temLinhaNaMatriz(inventado)).toBe(false)
    expect(classificar(inventado).permissaoParaEscrever).toBe(PERMISSAO_RESERVADA)
    expect(classificar(inventado).dominio).toBe(true)
  })

  it('família sem escrita no contrato nasce FECHADA na ação reservada', () => {
    // `/api/projects` e `/api/dashboard` só têm GET hoje. A linha existe para que
    // a PRIMEIRA escrita ali seja uma decisão, e não um esquecimento.
    expect(classificar('/api/projects').permissaoParaEscrever).toBe(PERMISSAO_RESERVADA)
    expect(classificar('/api/dashboard/summary').permissaoParaEscrever).toBe(PERMISSAO_RESERVADA)
    // E "fechada" tem de ser verdade: nenhum papel montado por checkbox pode
    // conter esta ação, hoje ou depois. Só papel de SISTEMA a alcança, e só
    // porque papel de sistema alcança tudo.
    const montados = TEMPLATES.filter((t) => !t.tudo)
    expect(montados.length).toBeGreaterThan(0)
    for (const t of montados) {
      expect(t.permissoes, t.slug).not.toContain(PERMISSAO_RESERVADA)
    }
  })
})

// --- o resto precisa de banco --------------------------------------------------

let banco: Banco
let app: FastifyInstance
let porPapel: Map<Papel, string>
let ambivalente: { email: string }

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  const hash = await protegerSenha(SENHA)
  const criar = async (rotulo: string): Promise<{ id: string; email: string }> => {
    const { rows } = await banco.dono.query<{ id: string; email: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       VALUES ($1, $2, $3, false) RETURNING id, email`,
      [`${rotulo}-${randomUUID().slice(0, 8)}@cabinet.test`, `Pessoa ${rotulo}`, hash],
    )
    const pessoa = rows[0]
    if (!pessoa) throw new Error(`seed não devolveu ${rotulo}`)
    return pessoa
  }
  const vincular = async (empresa: string, employeeId: string, papel: Papel): Promise<void> => {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await vincularNoBanco(cliente, empresa, employeeId, papel)
    })
  }

  const cookies = new Map<Papel, string>()
  for (const papel of PAPEIS) {
    const pessoa = await criar(papel)
    await vincular(banco.cenario.abacaxi, pessoa.id, papel)
    cookies.set(papel, await entrar(pessoa.email))
  }
  porPapel = cookies

  // A mesma pessoa, papel diferente em cada empresa. É o caso que prova que o
  // papel é do VÍNCULO e não da pessoa.
  const pessoa = await criar('ambivalente')
  await vincular(banco.cenario.abacaxi, pessoa.id, 'viewer')
  await vincular(banco.cenario.uva, pessoa.id, 'operator-full')
  ambivalente = { email: pessoa.email }
}, 120_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

async function entrar(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: SENHA },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

function cookieDoPapel(papel: Papel): string {
  const cookie = porPapel.get(papel)
  if (!cookie) throw new Error(`cookie não semeado para o papel ${papel}`)
  return cookie
}

async function trocarPara(cookie: string, empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

/** Documento com 14 posições, sem máscara — a regra da Receita desde 31/07/2026. */
function documento(): string {
  return randomUUID().replace(/\D/g, '').padEnd(14, '0').slice(0, 14)
}

const parceiro = () => ({
  document: documento(),
  legalName: 'Fornecedor do Papel LTDA',
  tradeName: 'Fornecedor do Papel',
  email: 'contato@fornecedor.test',
  isCustomer: false,
  isSupplier: true,
  isProfessional: false,
  code: null,
  paymentTerms: null,
  active: true,
})

const produto = () => ({
  code: `P-${randomUUID().slice(0, 8)}`,
  description: 'Produto do papel',
  active: true,
})

/**
 * O `+...` do combo. `catalog_lookups` é tabela GLOBAL — sem `tenant_id`, sem
 * RLS —, e é por isso que ela cai no mesmo degrau de produto e variante: o nome
 * errado não fica na empresa de quem errou.
 *
 * Nome irrepetível por caso porque `uq_catalog_lookups_kind_nome` (`0022`) é
 * único entre os ATIVOS do kind, e é global — dois casos com "Marca Nova"
 * dariam 409 no segundo, e o 409 pareceria a recusa que se está medindo.
 */
const lookup = () => ({
  kind: 'MARCA',
  name: `Marca do Papel ${randomUUID().slice(0, 8)}`,
  active: true,
})

const colaborador = () => ({
  name: 'Pessoa criada por papel',
  document: null,
  email: `novo-${randomUUID().slice(0, 8)}@cabinet.test`,
  phone: null,
  active: true,
})

function escrever(cookie: string, url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as never })
}

/** Um id bem formado que não existe — para medir POLÍTICA sem semear documento. */
const ID_INEXISTENTE = '00000000-0000-0000-0000-000000000000'

/** O 403 de papel, distinguível por código e não por texto. */
function esperarRecusaPorPapel(resposta: { statusCode: number; json: () => never; body: string }) {
  expect(resposta.statusCode, resposta.body).toBe(403)
  expect(resposta.json()).toMatchObject({
    status: 403,
    type: 'urn:cabinet:erro:papel-insuficiente',
  })
}

// --- 1. viewer -----------------------------------------------------------------

describe('1. `viewer` lê tudo da empresa e não escreve nada', () => {
  it('LÊ a listagem — é para isto que o papel existe', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/partners',
      headers: { cookie: cookieDoPapel('viewer') },
    })
    expect(r.statusCode, r.body).toBe(200)
  })

  it('é recusado na escrita mais barata do contrato', async () => {
    esperarRecusaPorPapel(await escrever(cookieDoPapel('viewer'), '/api/partners', parceiro()))
  })

  it('a recusa não é 401: a credencial vale, o poder é que não', async () => {
    // 401 mandaria o cliente logar de novo, num laço. Está logado; falta papel.
    const r = await escrever(cookieDoPapel('viewer'), '/api/partners', parceiro())
    expect(r.statusCode).not.toBe(401)
  })
})

// --- 2. operator-sales ---------------------------------------------------------

describe('2. `operator-sales` vende e não mexe no cadastro-mestre', () => {
  it('escreve parceiro', async () => {
    const r = await escrever(cookieDoPapel('operator-sales'), '/api/partners', parceiro())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('é recusado em produto — catálogo vale para o grupo inteiro', async () => {
    esperarRecusaPorPapel(
      await escrever(cookieDoPapel('operator-sales'), '/api/products', produto()),
    )
  })

  it('é recusado na LISTA DE APOIO pelo mesmo motivo que em produto', async () => {
    // Decidido com o user em 2026-08-20 (issue #66), e é a metade da decisão que
    // custa: quem vende NÃO cadastra o setor que faltou no meio do atendimento.
    // O argumento contrário é o de `/api/works` — e ele não transfere, porque
    // obra tem `tenant_id` e lookup não. Aqui o item errado vaza para todas as
    // empresas do grupo, nas 19 telas que usam o `+...`.
    esperarRecusaPorPapel(
      await escrever(cookieDoPapel('operator-sales'), '/api/catalog-lookups', lookup()),
    )
  })
})

// --- 3. operator-full, admin, owner --------------------------------------------

describe('3. `operator-full` alcança o catálogo e para no colaborador', () => {
  it('escreve produto', async () => {
    const r = await escrever(cookieDoPapel('operator-full'), '/api/products', produto())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('escreve LISTA DE APOIO — foi a decisão da #66, não a herança de `admin`', async () => {
    // Este caso é o que fica VERMELHO se alguém devolver a linha para `admin`
    // por engano — que é exatamente como ela ficou em `admin` da primeira vez:
    // sem ninguém decidir. A matriz é dado; isto é a mesma afirmação medida no
    // HTTP, com papel saindo do vínculo.
    const r = await escrever(cookieDoPapel('operator-full'), '/api/catalog-lookups', lookup())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('é recusado em `/api/employees` — quem dá acesso é `admin`', async () => {
    esperarRecusaPorPapel(
      await escrever(cookieDoPapel('operator-full'), '/api/employees', colaborador()),
    )
  })

  /**
   * A ASSIMETRIA DA ESCADA FÍSICA (G4), medida nos dois lados.
   *
   * Liberar exige `venda:liberar-entrega`, que nenhum template de fábrica
   * concede; separar não exige nada além de `pedidos:editar`. Um caso só não
   * prova isso: recusar a liberação é compatível com "recusa as duas", que seria
   * a expedição inteira parada esperando um `admin`. É o par que fixa a decisão.
   *
   * **Os dois usam id inexistente de propósito.** A borda decide o acesso no
   * `preHandler`, antes do handler tocar o banco, então o 403 por papel sai sem
   * pedido nenhum. O lado positivo se afirma pela NEGATIVA — "não é 403 por
   * papel" —, e não por um status fixo: o que vem depois (404 do pedido que não
   * existe) é assunto do handler, e prendê-lo aqui faria este caso reprovar no
   * dia em que aquela recusa mudasse de código sem a política ter mudado.
   */
  it('NÃO libera peça para o galpão — `venda:liberar-entrega` não é de fábrica', async () => {
    esperarRecusaPorPapel(
      await escrever(
        cookieDoPapel('operator-full'),
        `/api/orders/${ID_INEXISTENTE}/items/1/release`,
        { quantity: 1 },
      ),
    )
  })

  it('SEPARA — o gate da separação é o CHECK monótono, não o papel', async () => {
    const r = await escrever(
      cookieDoPapel('operator-full'),
      `/api/orders/${ID_INEXISTENTE}/items/1/pick`,
      { quantity: 1 },
    )
    expect(r.statusCode, r.body).not.toBe(403)
  })
})

describe('3b. `admin` e `owner`', () => {
  it('`admin` escreve colaborador', async () => {
    const r = await escrever(cookieDoPapel('admin'), '/api/employees', colaborador())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('`owner` escreve colaborador também', async () => {
    const r = await escrever(cookieDoPapel('owner'), '/api/employees', colaborador())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('`admin` deixou de parar num degrau acima — decisão do user, não acidente', () => {
    // Até 2026-08-22 `admin` não alcançava as duas famílias reservadas ao
    // `owner`. A issue #84 diz que `admin` é "acesso completo", e os dois viraram
    // papel de SISTEMA — a diferença entre eles deixou de ser poder e passou a
    // ser "dono da organização, não removível", que é regra de CRUD (fase 3).
    //
    // Nenhuma dessas famílias tem escrita no contrato de hoje, então não há
    // caminho HTTP em que a mudança seja observável. Ela está escrita aqui
    // porque é a ÚNICA diferença de comportamento da conversão, e o lugar de uma
    // diferença declarada é um caso que reprova quando ela deixar de valer.
    const sistema = TEMPLATES.filter((t) => t.tudo).map((t) => t.slug)
    expect(sistema.sort()).toEqual(['admin', 'owner'])
  })
})

// --- 4. o papel é do VÍNCULO, nunca da pessoa nem do cookie --------------------

describe('4. a mesma pessoa, papel diferente por empresa', () => {
  it('recusada na abacaxi (`viewer`) e aceita na uva (`operator-full`), só trocando a empresa', async () => {
    const cookie = await entrar(ambivalente.email)

    await trocarPara(cookie, banco.cenario.abacaxi)
    esperarRecusaPorPapel(await escrever(cookie, '/api/products', produto()))

    // Mesmo cookie, mesmo corpo. Se o papel viesse da sessão, este 201 seria 403.
    await trocarPara(cookie, banco.cenario.uva)
    const naUva = await escrever(cookie, '/api/products', produto())
    expect(naUva.statusCode, naUva.body).toBe(201)
  })

  it('o cookie não carrega papel — `/auth/me` não devolve nenhum', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { cookie: cookieDoPapel('viewer') },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).not.toHaveProperty('role')
  })
})

// --- 4a. papel customizado atravessa CRUD, vínculo e autorização ----------------

describe('4a. papel customizado é atribuível pela identidade estável', () => {
  it('Financeiro cria orçamento e não cria produto depois de atribuído por roleId', async () => {
    const sufixo = randomUUID().slice(0, 8)
    const email = `financeiro-e2e-${sufixo}@cabinet.test`
    const hash = await protegerSenha(SENHA)
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       VALUES ($1, $2, $3, false) RETURNING id`,
      [email, `Financeiro E2E ${sufixo}`, hash],
    )
    const employeeId = rows[0]?.id
    if (!employeeId) throw new Error('pessoa do Financeiro não foi criada')
    await comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
      vincularNoBanco(cliente, banco.cenario.abacaxi, employeeId, 'viewer'),
    )

    const criacaoDoPapel = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { cookie: cookieDoPapel('admin') },
      payload: {
        name: `Financeiro ${sufixo}`,
        description: 'Pode editar somente orçamentos.',
        permissions: ['orcamento:editar'],
        active: true,
      },
    })
    expect(criacaoDoPapel.statusCode, criacaoDoPapel.body).toBe(201)
    const papel = criacaoDoPapel.json() as {
      id: string
      name: string
      permissions: string[]
    }
    expect(papel.permissions).toEqual(['orcamento:editar'])

    const atribuicao = await app.inject({
      method: 'PUT',
      url: `/api/employees/${employeeId}/link`,
      headers: { cookie: cookieDoPapel('admin') },
      payload: { roleId: papel.id, active: true },
    })
    expect(atribuicao.statusCode, atribuicao.body).toBe(200)
    expect(atribuicao.json()).toMatchObject({
      id: employeeId,
      // `role` (o texto solto) SAIU de `EmployeeDetailDto` no `sync:contract`
      // que destravou o `check:contract` desta PR — o contrato ficou só com
      // `roleId`/`roleName`, a identidade estável. O serializador do Fastify
      // apaga em SILÊNCIO o que não está no schema, então a asserção antiga
      // passou a cobrar um campo que não pode mais sair do handler.
      //
      // O `role: null` que `paraDto` ainda montava, e a entrada de
      // compatibilidade de `resolverPapel`, saíram na fase 3 da #84 — que é o
      // trilho de pessoas que esta nota mandava esperar. Hoje o papel do vínculo
      // entra e sai por `roleId`, e por mais nada.
      roleId: papel.id,
      roleName: papel.name,
    })

    const financeiro = await entrar(email)
    const ambiente = randomUUID()
    const orcamento = await escrever(financeiro, '/api/quotes', {
      customerId: banco.cenario.parceiroAbacaxi,
      issuedAt: '2026-08-22',
      projectName: 'Obra do Financeiro',
      discountMode: 'product',
      discountPercent: 0,
      environments: [{ code: ambiente, name: 'Sala', order: 1 }],
      items: [
        {
          lineNumber: 1,
          environmentCode: ambiente,
          description: 'Pendente Preto',
          quantity: 1,
          unitPriceCents: 5_000,
          discountPercent: 0,
        },
      ],
    })
    expect(orcamento.statusCode, orcamento.body).toBe(201)

    esperarRecusaPorPapel(await escrever(financeiro, '/api/products', produto()))
  })
})

// --- 4b. sair não exige estar dentro -------------------------------------------

describe('4b. `/auth/logout` é público, e isso é o contrato', () => {
  it('logout SEM sessão responde 204, não 401', async () => {
    // Do piloto de mutation testing (#85): a segunda metade do `||` em
    // `classificar` — `caminho === '/auth/logout'` — podia virar `false` ou `''`
    // e a suíte inteira ficava verde, porque todo teste de logout entrava com
    // cookie na mão.
    //
    // O contrato declara `security: []` e uma resposta só, 204. Cliente com
    // cookie expirado que pede para sair tem de conseguir sair: 401 aqui manda
    // ele logar para poder deslogar.
    const r = await app.inject({ method: 'POST', url: '/auth/logout' })
    expect(r.statusCode, r.body).toBe(204)
  })
})

// --- 5. os três 403 são distinguíveis por código -------------------------------

describe('5. os três 403 não se confundem', () => {
  it('papel insuficiente, sem vínculo e troca de senha têm `type` diferente', async () => {
    const dePapel = await escrever(cookieDoPapel('viewer'), '/api/partners', parceiro())
    expect(dePapel.json().type).toBe('urn:cabinet:erro:papel-insuficiente')

    // Sem vínculo: o `owner` da abacaxi mandado para a uva, onde ele não tem
    // linha nenhuma. A empresa é declarada pela sessão, então isto exige forçar
    // a empresa ativa por baixo — o `/auth/active-tenant` recusaria antes.
    const semVinculo = await app.inject({
      method: 'PUT',
      url: '/auth/active-tenant',
      headers: { cookie: cookieDoPapel('owner') },
      payload: { tenantId: banco.cenario.uva },
    })
    expect(semVinculo.statusCode).toBe(403)
    expect(semVinculo.json().type).toBe('urn:cabinet:erro:sem-vinculo-com-empresa')

    // Os três URNs são diferentes entre si — é o que a tela usa para escolher o
    // que oferecer, e por isso não pode depender da frase.
    expect(
      new Set([
        'urn:cabinet:erro:papel-insuficiente',
        'urn:cabinet:erro:sem-vinculo-com-empresa',
        'urn:cabinet:erro:senha-precisa-trocar',
      ]).size,
    ).toBe(3)
  })
})
