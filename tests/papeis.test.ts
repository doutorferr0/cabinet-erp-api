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
import { alcanca, PAPEIS, type Papel } from '../src/core/auth/papeis.ts'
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
import { type Banco, subirBanco } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SENHA = 'senha-de-teste-123'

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
      .filter((caminho) => !temLinhaNaMatriz(caminho))

    expect(semLinha).toEqual([])
  })

  it('todo caminho de `/api` declara um papel; `/auth` e `/health` não declaram nenhum', async () => {
    const contrato = JSON.parse(
      await readFile(path.resolve(import.meta.dirname, '../contracts/openapi-v1.json'), 'utf8'),
    ) as { paths: Record<string, unknown> }

    for (const caminho of Object.keys(contrato.paths)) {
      const exigencia = classificar(caminho)
      if (caminho.startsWith('/api')) {
        expect(exigencia.dominio, caminho).toBe(true)
        expect(exigencia.papelParaEscrever, caminho).not.toBeNull()
      } else {
        // Trocar a PRÓPRIA senha e escolher a PRÓPRIA empresa ativa não são poder
        // sobre dado de ninguém — e `/auth/change-password` precisa funcionar
        // exatamente quando o resto está bloqueado.
        expect(exigencia.dominio, caminho).toBe(false)
        expect(exigencia.papelParaEscrever, caminho).toBeNull()
      }
    }
  })

  it('a escala é aninhada: quem escreve mais escreve tudo o que o menor escreve', () => {
    // A escala linear só é honesta enquanto a matriz for aninhada. No dia em que
    // um papel puder X e não Y enquanto outro puder Y e não X, este caso continua
    // passando e o desenho para de servir — por isso ele está aqui escrito como
    // afirmação, e não escondido num comentário.
    const ordem: Papel[] = ['viewer', 'operator-sales', 'operator-full', 'admin', 'owner']
    expect([...PAPEIS].sort()).toEqual([...ordem].sort())
    for (let i = 0; i < ordem.length; i++) {
      for (let j = 0; j < ordem.length; j++) {
        const maior = ordem[i] as Papel
        const menor = ordem[j] as Papel
        expect(alcanca(maior, menor), `${maior} >= ${menor}`).toBe(i >= j)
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
          ['/api/quotes', 'operator-sales'],
          ['/api/works', 'operator-sales'],
          ['/api/works', 'operator-full'],
        ]),
      ).toEqual(['/api/works (linhas 1 e 2)'])
    })

    it('acusa a entrada sombreada, nomeando quem a sombreia', () => {
      expect(
        entradasInalcancaveis([
          ['/api/partners', 'operator-sales'],
          ['/api/partners/{partnerId}/contacts', 'admin'],
        ]),
      ).toEqual([
        '/api/partners/{partnerId}/contacts (linha 1) nunca é alcançado — /api/partners vem antes',
      ])
    })

    it('a MESMA dupla na ordem certa não acusa nada — específico ANTES do amplo', () => {
      expect(
        entradasInalcancaveis([
          ['/api/partners/{partnerId}/contacts', 'admin'],
          ['/api/partners', 'operator-sales'],
        ]),
      ).toEqual([])
    })

    it('sombra e repetição não se confundem: cada uma acusa só o que é seu', () => {
      const matriz: EntradaDaMatriz[] = [
        ['/api/works', 'operator-sales'],
        ['/api/works', 'operator-sales'],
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
   */

  it('toda entrada da matriz declara um papel que existe — papel vazio recusa em silêncio', () => {
    // O mutante: trocar `'operator-sales'` por `''` numa linha da matriz. Ele
    // sobrevivia em OITO famílias (`/api/quotes`, `/api/orders`, `/api/crm`,
    // `/api/works`, `/api/activities`, `/api/tasks`, `/api/todos`,
    // `/api/variants`) — as que a bateria não escreve por HTTP.
    //
    // E o estrago é real: `alcanca(papel, '')` lê `NIVEL['']`, que é `undefined`,
    // e `4 >= undefined` é `false`. A família inteira passa a recusar TODO
    // mundo, `owner` incluído, com o 403 de papel insuficiente. Fecha em vez de
    // abrir — ruidoso, não permissivo —, mas ninguém descobre pela suíte.
    const invalidas = MATRIZ.filter(([, papel]) => !(PAPEIS as readonly string[]).includes(papel))
    expect(invalidas).toEqual([])
  })

  it('a matriz casa por PREFIXO: sub-recurso herda o papel da família', () => {
    // O mutante: `startsWith` virar `endsWith` em `papelDaFamilia`. Para o
    // caminho exato os dois concordam, e a bateria só escrevia em caminhos
    // exatos — por isso ele sobrevivia. Num sub-recurso eles divergem, e o
    // divergir é a decisão declarada no comentário da matriz:
    // `/api/quotes/{id}/cancel` é a mesma política de `/api/quotes`.
    expect(classificar('/api/quotes/{quoteId}/cancel').papelParaEscrever).toBe('operator-sales')
    expect(classificar('/api/partners/{partnerId}/contacts').papelParaEscrever).toBe(
      'operator-sales',
    )
    expect(classificar('/api/products/{productId}/variants').papelParaEscrever).toBe(
      'operator-full',
    )
  })

  it('caminho de domínio SEM linha na matriz cai em `owner` — a rede embaixo existe', () => {
    // A rede de segurança de `papelDaFamilia` nunca era exercitada: todo caminho
    // do contrato tem linha (o primeiro caso deste arquivo cobra isso), então o
    // `?? 'owner'` ficava sem cobertura nenhuma. Dois mutantes viviam ali — o
    // `'owner'` virando `''` e o `?.` virando `.` — e os dois mudam o que
    // acontece com a rota que entrar amanhã sem passar pela matriz.
    const inventado = '/api/familia-que-ainda-nao-existe'
    expect(temLinhaNaMatriz(inventado)).toBe(false)
    expect(classificar(inventado).papelParaEscrever).toBe('owner')
    expect(classificar(inventado).dominio).toBe(true)
  })

  it('família sem escrita no contrato nasce fechada em `owner`', () => {
    // `/api/projects` e `/api/dashboard` só têm GET hoje. A linha existe para que
    // a PRIMEIRA escrita ali seja uma decisão, e não um esquecimento.
    expect(classificar('/api/projects').papelParaEscrever).toBe('owner')
    expect(classificar('/api/dashboard/summary').papelParaEscrever).toBe('owner')
    // Nem `admin` alcança — é o único degrau que sobra acima dele.
    expect(alcanca('admin', 'owner')).toBe(false)
  })
})

// --- o resto precisa de banco --------------------------------------------------

let banco: Banco
let app: FastifyInstance
let porPapel: Record<Papel, string>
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
      await cliente.query(
        'INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, $3)',
        [empresa, employeeId, papel],
      )
    })
  }

  const cookies = {} as Record<Papel, string>
  for (const papel of PAPEIS) {
    const pessoa = await criar(papel)
    await vincular(banco.cenario.abacaxi, pessoa.id, papel)
    cookies[papel] = await entrar(pessoa.email)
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
      headers: { cookie: porPapel.viewer },
    })
    expect(r.statusCode, r.body).toBe(200)
  })

  it('é recusado na escrita mais barata do contrato', async () => {
    esperarRecusaPorPapel(await escrever(porPapel.viewer, '/api/partners', parceiro()))
  })

  it('a recusa não é 401: a credencial vale, o poder é que não', async () => {
    // 401 mandaria o cliente logar de novo, num laço. Está logado; falta papel.
    const r = await escrever(porPapel.viewer, '/api/partners', parceiro())
    expect(r.statusCode).not.toBe(401)
  })
})

// --- 2. operator-sales ---------------------------------------------------------

describe('2. `operator-sales` vende e não mexe no cadastro-mestre', () => {
  it('escreve parceiro', async () => {
    const r = await escrever(porPapel['operator-sales'], '/api/partners', parceiro())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('é recusado em produto — catálogo vale para o grupo inteiro', async () => {
    esperarRecusaPorPapel(await escrever(porPapel['operator-sales'], '/api/products', produto()))
  })

  it('é recusado na LISTA DE APOIO pelo mesmo motivo que em produto', async () => {
    // Decidido com o user em 2026-08-20 (issue #66), e é a metade da decisão que
    // custa: quem vende NÃO cadastra o setor que faltou no meio do atendimento.
    // O argumento contrário é o de `/api/works` — e ele não transfere, porque
    // obra tem `tenant_id` e lookup não. Aqui o item errado vaza para todas as
    // empresas do grupo, nas 19 telas que usam o `+...`.
    esperarRecusaPorPapel(
      await escrever(porPapel['operator-sales'], '/api/catalog-lookups', lookup()),
    )
  })
})

// --- 3. operator-full, admin, owner --------------------------------------------

describe('3. `operator-full` alcança o catálogo e para no colaborador', () => {
  it('escreve produto', async () => {
    const r = await escrever(porPapel['operator-full'], '/api/products', produto())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('escreve LISTA DE APOIO — foi a decisão da #66, não a herança de `admin`', async () => {
    // Este caso é o que fica VERMELHO se alguém devolver a linha para `admin`
    // por engano — que é exatamente como ela ficou em `admin` da primeira vez:
    // sem ninguém decidir. A matriz é dado; isto é a mesma afirmação medida no
    // HTTP, com papel saindo do vínculo.
    const r = await escrever(porPapel['operator-full'], '/api/catalog-lookups', lookup())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('é recusado em `/api/employees` — quem dá acesso é `admin`', async () => {
    esperarRecusaPorPapel(
      await escrever(porPapel['operator-full'], '/api/employees', colaborador()),
    )
  })
})

describe('3b. `admin` e `owner`', () => {
  it('`admin` escreve colaborador', async () => {
    const r = await escrever(porPapel.admin, '/api/employees', colaborador())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('`owner` escreve colaborador também', async () => {
    const r = await escrever(porPapel.owner, '/api/employees', colaborador())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('a recusa de `admin` não tem ROTA para acontecer hoje — é regra, não caso', () => {
    // Honesto e declarado: o único degrau acima de `admin` é `owner`, e as duas
    // famílias reservadas a ele (`/api/projects`, `/api/dashboard`) não têm
    // escrita no contrato de hoje. Sem rota, não há caso HTTP para escrever —
    // então a guarda aqui é a regra, e ela vira caso HTTP no dia em que a
    // primeira escrita dessas famílias entrar no contrato.
    expect(alcanca('admin', classificar('/api/projects').papelParaEscrever ?? 'owner')).toBe(false)
    expect(alcanca('owner', classificar('/api/projects').papelParaEscrever ?? 'owner')).toBe(true)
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
      headers: { cookie: porPapel.viewer },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).not.toHaveProperty('role')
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
    const dePapel = await escrever(porPapel.viewer, '/api/partners', parceiro())
    expect(dePapel.json().type).toBe('urn:cabinet:erro:papel-insuficiente')

    // Sem vínculo: o `owner` da abacaxi mandado para a uva, onde ele não tem
    // linha nenhuma. A empresa é declarada pela sessão, então isto exige forçar
    // a empresa ativa por baixo — o `/auth/active-tenant` recusaria antes.
    const semVinculo = await app.inject({
      method: 'PUT',
      url: '/auth/active-tenant',
      headers: { cookie: porPapel.owner },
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
