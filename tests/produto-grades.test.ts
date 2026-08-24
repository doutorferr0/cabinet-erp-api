/**
 * As duas grades do produto — fornecedores e relacionados (`0052`, trilho G11).
 *
 * Um arquivo para as duas porque são a mesma migração e o mesmo formato: grade
 * que a tela edita inteira, substituída por PUT, com as recusas antes de
 * qualquer escrita. Dois arquivos subiriam dois containers para exercitar o
 * mesmo cerco.
 *
 * **Bate DIRETO nas funções, sem HTTP, e isso não é atalho:** não há caminho no
 * contrato (`ProductDto` não tem `suppliers[]` — é a FASE A do G11, esperando a
 * faixa do web). O que carrega risco aqui é a regra, e ela é exercitável contra
 * Postgres de verdade sem servidor. É o desenho de `lookups-escrita.test.ts`
 * blocos 1-3, pelo mesmo motivo e com a mesma dívida declarada: quando a rota
 * chegar, nasce o bloco por HTTP e estes casos não mudam de forma.
 *
 * Com a identidade de **RUNTIME**, que é a que a aplicação usa. Fora de
 * transação e sem `app.current_tenant` declarado — legítimo porque as duas
 * tabelas são da ORGANIZAÇÃO: não têm `tenant_id`, não têm política, não há
 * empresa a declarar. É a mesma situação de `catalog_lookups`.
 *
 * Nada é semeado no cenário compartilhado: produtos e parceiros nascem aqui,
 * dentro de cada caso. Semear no cenário base quebra quem CONTA — a bateria de
 * lookups espera 4 linhas e receberia 5, sem nada de errado com ela.
 */

import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ErroHttp } from '../src/core/http/problema.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import {
  definirDoProduto as definirFornecedores,
  listarDoProduto as listarFornecedores,
  padraoDoProduto,
} from '../src/modules/catalogo/fornecedores.ts'
import {
  definirDoProduto as definirRelacionados,
  ehKit,
  listarDoProduto as listarRelacionados,
} from '../src/modules/catalogo/relacionados.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

let banco: Banco
let cliente: PoolClient
let app: FastifyInstance
let pessoas: Pessoas
let cookie: string

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  cliente = await banco.runtime.connect()

  // O servidor entra a partir da web#326: as duas grades passaram a ter caminho
  // (`GET /api/products/{id}`), e o bloco 3 mede a MESMA regra pela porta que o
  // front usa. Os blocos 1 e 2 continuam batendo direto nas funções — não é
  // duplicação: eles exercitam as escritas, que seguem sem rota de propósito.
  pessoas = await semearPessoas(banco)
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar(pessoas.operador.email)
}, 120_000)

afterAll(async () => {
  await app?.close()
  cliente?.release()
  await banco?.encerrar()
})

async function entrar(email: string): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  return `${c.name}=${c.value}`
}

async function trocarPara(empresa: string): Promise<void> {
  const r = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie },
    payload: { tenantId: empresa },
  })
  expect(r.statusCode, r.body).toBe(204)
}

type DetalheComGrades = {
  id: string
  suppliers?: {
    id: string
    supplierId: string
    supplierName: string
    supplierCode: string | null
    supplierDescription: string | null
    isDefault: boolean
    active: boolean
  }[]
  relatedProducts?: {
    id: string
    relatedProductId: string
    relatedProductCode: string
    relatedProductDescription: string
    quantity: string | null
    sortOrder: number
  }[]
}

async function detalhe(id: string): Promise<DetalheComGrades> {
  const r = await app.inject({ method: 'GET', url: `/api/products/${id}`, headers: { cookie } })
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as DetalheComGrades
}

let contador = 0

async function novoProduto(descricao = 'Peça'): Promise<string> {
  contador += 1
  const { rows } = await cliente.query<{ id: string }>(
    'INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id',
    [`G11-${contador}-${randomUUID().slice(0, 6)}`, `${descricao} ${contador}`],
  )
  const linha = rows[0]
  if (!linha) throw new Error('produto não foi criado')
  return linha.id
}

/** Um parceiro com os papéis pedidos. `is_supplier` é o que a grade cobra. */
async function novoParceiro(
  nome: string,
  papeis: { fornecedor?: boolean; cliente?: boolean } = { fornecedor: true },
): Promise<string> {
  contador += 1
  const { rows } = await cliente.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier, is_customer)
     VALUES ($1, $2, $3) RETURNING id`,
    [`${nome} ${contador}`, papeis.fornecedor === true, papeis.cliente === true],
  )
  const linha = rows[0]
  if (!linha) throw new Error('parceiro não foi criado')
  return linha.id
}

/** O `ErroHttp` que a regra lança, com os campos que a tela lê. */
async function recusa(acao: Promise<unknown>): Promise<ErroHttp> {
  try {
    await acao
  } catch (erro) {
    return erro as ErroHttp
  }
  throw new Error('esperava recusa e a escrita passou')
}

// --- 1. a grade de fornecedores ----------------------------------------------

describe('a grade multi-fornecedor do produto', () => {
  it('produto sem grade tem lista vazia e nenhum padrão — não é erro', async () => {
    const produto = await novoProduto()

    expect(await listarFornecedores(cliente, produto)).toEqual([])
    // `null` e não exceção: peça sem fornecedor cadastrado é caso normal, e é o
    // que faz o documento perguntar em vez de carimbar errado.
    expect(await padraoDoProduto(cliente, produto)).toBeNull()
  })

  it('grava a grade e devolve o PADRÃO primeiro, o resto por nome', async () => {
    const produto = await novoProduto()
    const zeta = await novoParceiro('Zeta Ferragens')
    const alfa = await novoParceiro('Alfa Distribuidora')

    const grade = await definirFornecedores(cliente, produto, [
      { supplierId: alfa, supplierCode: 'ALF-99' },
      {
        supplierId: zeta,
        supplierCode: 'ZT-1',
        supplierDescription: 'Puxador 128mm',
        isDefault: true,
      },
    ])

    expect(grade).toHaveLength(2)
    // Zeta primeiro apesar de vir depois no alfabeto: é o padrão. Ordenar só por
    // nome faria a linha que se procura pular de lugar na primeira mudança de
    // razão social do fornecedor.
    expect(grade[0]?.supplierId).toBe(zeta)
    expect(grade[0]?.isDefault).toBe(true)
    expect(grade[1]?.supplierId).toBe(alfa)
    expect(grade[1]?.isDefault).toBe(false)
    // O nome vem do JOIN com `partners`, não é carimbado na grade: aqui ele TEM
    // de acompanhar o cadastro.
    expect(grade[1]?.supplierName).toContain('Alfa Distribuidora')
  })

  it('o padrão é o que o documento carimba — os quatro campos da linha', async () => {
    const produto = await novoProduto()
    const fornecedor = await novoParceiro('Metalúrgica Padrão')

    await definirFornecedores(cliente, produto, [
      {
        supplierId: fornecedor,
        supplierCode: 'MP-4410',
        supplierDescription: 'Corrediça telescópica 450mm',
        isDefault: true,
      },
    ])

    const carimbo = await padraoDoProduto(cliente, produto)
    // São exatamente os quatro que `quote_items`/`order_items` guardam desde a
    // `0007`/`0016` e que nunca tiveram fonte.
    expect(carimbo).toMatchObject({
      supplierId: fornecedor,
      supplierCode: 'MP-4410',
      supplierDescription: 'Corrediça telescópica 450mm',
    })
    expect(carimbo?.supplierName).toContain('Metalúrgica Padrão')
  })

  it('padrão DESATIVADO não carimba — a desativação é o gesto de parar de comprar', async () => {
    const produto = await novoProduto()
    const fornecedor = await novoParceiro('Fornecedor Que Saiu')

    await definirFornecedores(cliente, produto, [
      { supplierId: fornecedor, supplierCode: 'X-1', isDefault: true, active: false },
    ])

    // A linha continua na grade — o histórico não some.
    expect(await listarFornecedores(cliente, produto)).toHaveLength(1)
    // Mas o documento novo não a carimba.
    expect(await padraoDoProduto(cliente, produto)).toBeNull()
  })

  it('SUBSTITUI a grade inteira: a linha que sumiu do corpo some do banco', async () => {
    const produto = await novoProduto()
    const um = await novoParceiro('Fornecedor Um')
    const dois = await novoParceiro('Fornecedor Dois')

    await definirFornecedores(cliente, produto, [{ supplierId: um }, { supplierId: dois }])
    const depois = await definirFornecedores(cliente, produto, [{ supplierId: dois }])

    // Mesclar faria a linha apagada sobreviver calada: sem id no envio, "não veio
    // no corpo" seria indistinguível de "não mudou".
    expect(depois).toHaveLength(1)
    expect(depois[0]?.supplierId).toBe(dois)
  })

  it('texto vazio vira NULO — dois jeitos de dizer "não tem código" seria um a mais', async () => {
    const produto = await novoProduto()
    const fornecedor = await novoParceiro('Fornecedor Vazio')

    const grade = await definirFornecedores(cliente, produto, [
      { supplierId: fornecedor, supplierCode: '   ', supplierDescription: '' },
    ])

    expect(grade[0]?.supplierCode).toBeNull()
    expect(grade[0]?.supplierDescription).toBeNull()
  })

  it('produto que não existe é 404, antes de olhar a grade', async () => {
    const erro = await recusa(definirFornecedores(cliente, randomUUID(), []))
    expect(erro.status).toBe(404)
  })

  describe('as recusas, e todas ANTES de qualquer escrita', () => {
    it('linha sem fornecedor, fornecedor repetido e dois padrões', async () => {
      const produto = await novoProduto()
      const fornecedor = await novoParceiro('Fornecedor Repetido')
      const outro = await novoParceiro('Fornecedor Outro')

      const semId = await recusa(definirFornecedores(cliente, produto, [{ supplierId: '  ' }]))
      expect(semId.status).toBe(400)
      expect(semId.extensoes.fields?.[0]?.path).toBe('suppliers[0].supplierId')

      const repetido = await recusa(
        definirFornecedores(cliente, produto, [
          { supplierId: fornecedor },
          { supplierId: fornecedor },
        ]),
      )
      expect(repetido.extensoes.fields?.[0]?.path).toBe('suppliers[1].supplierId')

      const doisPadroes = await recusa(
        definirFornecedores(cliente, produto, [
          { supplierId: fornecedor, isDefault: true },
          { supplierId: outro, isDefault: true },
        ]),
      )
      // O campo é a GRADE e não uma linha: qual das duas está errada é escolha do
      // operador, e apontar a segunda seria arbitrário.
      expect(doisPadroes.extensoes.fields?.[0]?.path).toBe('suppliers')

      // Nenhuma das três escreveu nada.
      expect(await listarFornecedores(cliente, produto)).toEqual([])
    })

    it('cadastro que não é fornecedor é recusado — vender para alguém não o torna um', async () => {
      const produto = await novoProduto()
      const soCliente = await novoParceiro('Só Cliente', { cliente: true })

      const erro = await recusa(definirFornecedores(cliente, produto, [{ supplierId: soCliente }]))
      expect(erro.status).toBe(400)
      expect(erro.extensoes.fields?.[0]?.message).toContain('não é um fornecedor')

      const inexistente = await recusa(
        definirFornecedores(cliente, produto, [{ supplierId: randomUUID() }]),
      )
      expect(inexistente.extensoes.fields?.[0]?.message).toContain('não encontrado')
    })
  })

  it('a autoridade do padrão único é o BANCO, não esta regra', async () => {
    const produto = await novoProduto()
    const um = await novoParceiro('Corrida Um')
    const dois = await novoParceiro('Corrida Dois')

    await definirFornecedores(cliente, produto, [{ supplierId: um, isDefault: true }])

    // Escrita por FORA da regra — é o que duas transações concorrentes fazem:
    // cada uma vê um padrão só e marca o seu. Sem o índice único parcial, as
    // duas passariam e o documento carimbaria conforme a ordem do `SELECT`.
    await expect(
      cliente.query(
        `INSERT INTO product_suppliers (product_id, supplier_id, is_default)
         VALUES ($1, $2, true)`,
        [produto, dois],
      ),
    ).rejects.toThrow(/uq_product_suppliers_padrao/)
  })
})

// --- 2. produtos relacionados: kit × sugestão --------------------------------

describe('produtos relacionados — a quantidade é o discriminador', () => {
  it('quantidade preenchida é KIT; vazia é SUGESTÃO', async () => {
    const produto = await novoProduto('Cozinha completa')
    const puxador = await novoProduto('Puxador')
    const iluminacao = await novoProduto('Fita LED')

    const grade = await definirRelacionados(cliente, produto, [
      { relatedProductId: puxador, quantity: '4.000', sortOrder: 0 },
      { relatedProductId: iluminacao, sortOrder: 1 },
    ])

    expect(grade).toHaveLength(2)
    expect(ehKit(grade[0] as { quantity: string | null })).toBe(true)
    // `numeric` viaja como TEXTO no driver `pg`. Converter no caminho traria o
    // float que o projeto veta — aqui não é dinheiro, o motivo é o mesmo.
    expect(grade[0]?.quantity).toBe('4.000')
    expect(ehKit(grade[1] as { quantity: string | null })).toBe(false)
    expect(grade[1]?.quantity).toBeNull()
    // O relacionado traz código e descrição: é o que a tela mostra sem uma
    // segunda ida ao banco por linha.
    expect(grade[0]?.relatedProductDescription).toContain('Puxador')
  })

  it('a ordem é `sort_order`, e sem ela seria a ordem de digitação', async () => {
    const produto = await novoProduto('Pai')
    const primeiro = await novoProduto('AAA primeiro no alfabeto')
    const segundo = await novoProduto('ZZZ último no alfabeto')

    const grade = await definirRelacionados(cliente, produto, [
      { relatedProductId: primeiro, sortOrder: 9 },
      { relatedProductId: segundo, sortOrder: 1 },
    ])

    expect(grade[0]?.relatedProductId).toBe(segundo)
  })

  it('SUBSTITUI a grade inteira, como a de fornecedores', async () => {
    const produto = await novoProduto('Pai')
    const um = await novoProduto('Filho um')
    const dois = await novoProduto('Filho dois')

    await definirRelacionados(cliente, produto, [
      { relatedProductId: um },
      { relatedProductId: dois },
    ])
    const depois = await definirRelacionados(cliente, produto, [{ relatedProductId: um }])

    expect(depois).toHaveLength(1)
    expect(await listarRelacionados(cliente, produto)).toHaveLength(1)
  })

  describe('as recusas', () => {
    it('a si mesmo, repetido, e produto que não existe', async () => {
      const produto = await novoProduto('Pai')
      const filho = await novoProduto('Filho')

      const siMesmo = await recusa(
        definirRelacionados(cliente, produto, [{ relatedProductId: produto }]),
      )
      expect(siMesmo.status).toBe(400)
      expect(siMesmo.extensoes.fields?.[0]?.message).toContain('si mesmo')

      const repetido = await recusa(
        definirRelacionados(cliente, produto, [
          { relatedProductId: filho },
          { relatedProductId: filho },
        ]),
      )
      expect(repetido.extensoes.fields?.[0]?.path).toBe('relatedProducts[1].relatedProductId')

      const inexistente = await recusa(
        definirRelacionados(cliente, produto, [{ relatedProductId: randomUUID() }]),
      )
      expect(inexistente.extensoes.fields?.[0]?.message).toContain('não encontrado')
    })

    it('**zero é a quantidade que engana** — kit de zero unidades leva nada', async () => {
      const produto = await novoProduto('Pai')
      const filho = await novoProduto('Filho')

      for (const quantidade of [0, '0', -1, 'abc']) {
        const erro = await recusa(
          definirRelacionados(cliente, produto, [
            { relatedProductId: filho, quantity: quantidade as string | number },
          ]),
        )
        expect(erro.status, `quantidade ${quantidade}`).toBe(400)
        expect(erro.extensoes.fields?.[0]?.path).toBe('relatedProducts[0].quantity')
      }

      // Vazio, nulo e AUSENTE são a mesma coisa, e são LEGÍTIMOS: sugestão. O
      // caso da chave ausente vai separado porque `exactOptionalPropertyTypes`
      // recusa `quantity: undefined` — no TypeScript deste repo, "não mandou" e
      // "mandou undefined" não são a mesma coisa, e é a primeira que a tela faz.
      for (const vazio of ['', null] as const) {
        const grade = await definirRelacionados(cliente, produto, [
          { relatedProductId: filho, quantity: vazio },
        ])
        expect(grade[0]?.quantity).toBeNull()
      }
      const semChave = await definirRelacionados(cliente, produto, [{ relatedProductId: filho }])
      expect(semChave[0]?.quantity).toBeNull()
    })

    it('o CHECK do banco recusa a quantidade zero escrita por fora', async () => {
      const produto = await novoProduto('Pai')
      const filho = await novoProduto('Filho')

      // A regra recusa o corpo; o `CHECK` recusa a gravação. Um não substitui o
      // outro — o dia em que uma rota nova esquecer a validação, o banco segura.
      await expect(
        cliente.query(
          'INSERT INTO product_related (product_id, related_product_id, quantity) VALUES ($1, $2, 0)',
          [produto, filho],
        ),
      ).rejects.toThrow(/ck_product_related_quantidade_positiva/)
    })
  })
})

// --- 3. as duas grades pela porta do front -----------------------------------

/**
 * O bloco que a web#326 destravou. Ele mede três coisas que os blocos 1 e 2 não
 * conseguem medir batendo nas funções, porque as três moram no caminho HTTP:
 *
 * 1. **o array vazio SAI.** `suppliers` e `relatedProducts` estão fora de
 *    `required` no contrato, e o motivo publicado é a distinção entre ausente
 *    ("este servidor não serve a grade") e `[]` ("o produto não tem fornecedor
 *    cadastrado"). A partir do momento em que o handler serve, ausente virou
 *    mentira — e o serializador do Fastify apaga em silêncio o que não estiver
 *    no schema, então esta é exatamente a falha que passaria despercebida;
 * 2. **só o DETALHE traz.** `ProductDto` não tem as grades, e uma linha de
 *    listagem que as trouxesse custaria dois JOINs por produto de uma página
 *    inteira para dado que a tela não mostra;
 * 3. **a escrita continua sem porta.** `ProductWriteRequest` não publica as
 *    grades, e o `PUT` substitui o registro inteiro: se um dia ele passar a
 *    aceitá-las pela metade, a primeira gravação da tela de cadastro apaga uma
 *    grade que o operador nunca viu.
 */
describe('3. as duas grades no detalhe, por HTTP', () => {
  it('a grade de fornecedores sai no detalhe, com o padrão primeiro', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const produto = await novoProduto('Luminária servida')
    const zeta = await novoParceiro('Zeta Iluminação')
    const alfa = await novoParceiro('Alfa Componentes')

    await definirFornecedores(cliente, produto, [
      { supplierId: zeta, supplierCode: 'ZT-90', supplierDescription: 'Pendente Zeta' },
      { supplierId: alfa, supplierCode: 'AL-10', isDefault: true },
    ])

    const grade = (await detalhe(produto)).suppliers
    expect(grade).toHaveLength(2)

    // O padrão vem primeiro mesmo sendo o segundo por nome — é a linha que se
    // procura, e ordenar só por razão social a faria pular de lugar no dia em
    // que o fornecedor mudasse de nome.
    expect(grade?.[0]?.supplierId).toBe(alfa)
    expect(grade?.[0]?.isDefault).toBe(true)
    expect(grade?.[0]?.supplierCode).toBe('AL-10')
    expect(grade?.[1]?.supplierId).toBe(zeta)
    expect(grade?.[1]?.isDefault).toBe(false)

    // O par código/descrição é o do FORNECEDOR, e é ele que a linha do documento
    // de compra carimba. Chegar `null` aqui deixaria quem digita sem a origem.
    expect(grade?.[1]?.supplierDescription).toBe('Pendente Zeta')
    // O nome vem do parceiro, não da grade: a tela mostra sem carregar a lista.
    expect(grade?.[1]?.supplierName).toContain('Zeta Iluminação')
  })

  it('a grade de relacionados sai no detalhe, e a quantidade continua sendo o discriminador', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const pai = await novoProduto('Kit servido')
    const doKit = await novoProduto('Peça do kit')
    const sugerido = await novoProduto('Peça sugerida')

    await definirRelacionados(cliente, pai, [
      { relatedProductId: doKit, quantity: '2.500', sortOrder: 1 },
      { relatedProductId: sugerido, sortOrder: 2 },
    ])

    const grade = (await detalhe(pai)).relatedProducts
    expect(grade).toHaveLength(2)

    // `numeric` viaja como TEXTO até a tela, pelo mesmo motivo de `unitInQty`:
    // três casas e `double` perde centésimo. Virar número aqui seria a regressão
    // que só aparece no total de um kit grande.
    expect(grade?.[0]?.quantity).toBe('2.500')
    expect(typeof grade?.[0]?.quantity).toBe('string')
    // `null` é SUGESTÃO, e não há campo de tipo ao lado de propósito.
    expect(grade?.[1]?.quantity).toBeNull()

    // Código e descrição do OUTRO produto vêm juntos: sem eles a tela teria de
    // buscar cada item para desenhar uma linha da grade.
    expect(grade?.[0]?.relatedProductId).toBe(doKit)
    expect(grade?.[0]?.relatedProductCode).toBeTruthy()
    expect(grade?.[0]?.relatedProductDescription).toContain('Peça do kit')
  })

  it('produto sem grade devolve `[]` nos dois campos, NUNCA ausente', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const produto = await novoProduto('Peça solitária')

    const corpo = await detalhe(produto)

    // O caso que guarda o contrato: `[]` e ausente significam coisas diferentes,
    // e a diferença está escrita no `ProductDetailDto`. Um campo derrubado do
    // schema do Fastify sumiria daqui em silêncio — nenhum erro, nenhum log — e
    // a tela leria "servidor não implementou" onde a verdade é "não tem nenhum".
    expect(corpo.suppliers).toEqual([])
    expect(corpo.relatedProducts).toEqual([])
    expect(Array.isArray(corpo.suppliers)).toBe(true)
    expect(Array.isArray(corpo.relatedProducts)).toBe(true)
  })

  it('a LISTAGEM não traz as grades — elas são do detalhe', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const produto = await novoProduto('Peça listada')
    const fornecedor = await novoParceiro('Ômega Peças')
    await definirFornecedores(cliente, produto, [{ supplierId: fornecedor, isDefault: true }])

    const r = await app.inject({
      method: 'GET',
      url: '/api/products?pageSize=100',
      headers: { cookie },
    })
    expect(r.statusCode, r.body).toBe(200)
    const { rows } = r.json() as { rows: Record<string, unknown>[] }
    const linha = rows.find((x) => x.id === produto)
    expect(linha, 'o produto criado tem de estar na página').toBeDefined()

    // `ProductDto` não publica as grades, e servi-las por linha custaria dois
    // JOINs por produto de uma página inteira para dado que a lista não mostra.
    expect(linha).not.toHaveProperty('suppliers')
    expect(linha).not.toHaveProperty('relatedProducts')
  })

  it('a ESCRITA das grades continua sem porta — o PUT do produto as ignora', async () => {
    await trocarPara(banco.cenario.abacaxi)
    const produto = await novoProduto('Peça só de leitura')
    const fornecedor = await novoParceiro('Delta Suprimentos')
    await definirFornecedores(cliente, produto, [{ supplierId: fornecedor, isDefault: true }])

    const antes = await detalhe(produto)
    expect(antes.suppliers).toHaveLength(1)

    // `suppliers` não existe em `ProductWriteRequest`. O `PUT` substitui o
    // registro INTEIRO, então um dia em que ele passasse a lê-las pela metade a
    // primeira gravação da tela de cadastro apagaria a grade — e o operador não
    // veria nem o campo. Mandar a chave aqui tem de ser inócuo, não destrutivo.
    const r = await app.inject({
      method: 'PUT',
      url: `/api/products/${produto}`,
      headers: { cookie },
      payload: {
        code: `G11-PUT-${produto.slice(0, 6)}`,
        description: 'Peça só de leitura, renomeada',
        active: true,
        suppliers: [],
        relatedProducts: [],
      },
    })
    expect([200, 400]).toContain(r.statusCode)

    // Passe o PUT ou o recuse, a grade tem de continuar de pé.
    const depois = await detalhe(produto)
    expect(depois.suppliers).toHaveLength(1)
    expect(depois.suppliers?.[0]?.supplierId).toBe(fornecedor)
  })
})
