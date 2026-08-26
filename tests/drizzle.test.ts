/**
 * O Drizzle entrou pela metade — e é a METADE QUE FICOU DE FORA que precisa de
 * guarda.
 *
 * A decisão (user, 2026-08-21) é `query-only`: tipo estático para consulta, e
 * nada mais. Migração continua sendo SQL cru em `migrations/`, com procedência,
 * RLS, quatro políticas e prova negativa. Transação, `app.current_tenant` e as
 * recusas de sessão/empresa/vínculo/papel continuam na borda.
 *
 * O problema de uma decisão assim é que ela não se defende sozinha. `drizzle-kit
 * push` está a um comando de distância e funciona: o schema sobe, a suíte passa,
 * e a tabela nova chega sem `FORCE ROW LEVEL SECURITY`, sem as quatro políticas,
 * sem `GRANT` ao `cabinet_app` e sem as três linhas de procedência. Idem
 * `drizzle(pool)`: compila, roda, e devolve VAZIO em produção porque a conexão
 * que ele pega não é a da transação onde o GUC foi declarado. Os dois são
 * defeitos que passam em revisão porque parecem uso normal da biblioteca.
 *
 * Daí os três blocos abaixo:
 *
 *   1. a metade proibida — nenhum `generate|migrate|push` em script, CI ou código,
 *      e nenhum arquivo de migração fora de `migrations/`;
 *   2. o embrulho — `drizzle(` só existe no helper, e o helper não conhece `Pool`;
 *   3. a fumaça — uma leitura de verdade, pelo helper, sob RLS, provando que o
 *      embrulho anda DENTRO da transação recortada e não ao lado dela.
 *
 * `tests/` fica FORA da varredura dos blocos 1 e 2 de propósito: o caso que prova
 * que `drizzle(pool)` lê vazio precisa construir um `drizzle(pool)`. Guarda que
 * proíba a própria demonstração vira guarda sem prova.
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bancoTipado, esquema } from '../src/core/db/tipado.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

const RAIZ = path.resolve(import.meta.dirname, '..')

const HELPER = path.join('src', 'core', 'db', 'tipado.ts')

/** `generate`, `migrate` e `push` — a metade do drizzle-kit que escreve no banco. */
const METADE_PROIBIDA = /drizzle-kit\s+(generate|migrate|push)\b/

/** Diretórios varridos. `tests/` fica fora — ver o cabeçalho. */
const VARRIDOS = ['src', 'scripts', '.github']

/**
 * Os `.sql` que legitimamente não são migração.
 *
 * `preparar-banco.sql` é o passo de superusuário. `consulta-clientes.sql` não roda
 * neste banco nenhuma vez: é a consulta que a pessoa abre no SQL Server Management
 * Studio para EXPORTAR o dump de clientes do Softlux, e ela é a definição do
 * formato de entrada do ETL da fase 2 (ver `scripts/etl/LEIA-ME.md`). É T-SQL
 * contra outro servidor, não DDL daqui.
 */
const SQL_PERMITIDO = new Set([
  path.join('scripts', 'preparar-banco.sql'),
  // Cria o BANCO de controle no ambiente de desenvolvimento. Não pode ser
  // migração porque migração roda dentro de um banco, e este é o passo que cria
  // o banco — o `docker-entrypoint-initdb.d` o executa uma vez, na criação do
  // volume. Em produção o equivalente é do provisionamento.
  path.join('scripts', 'criar-banco-de-controle.sql'),
  path.join('scripts', 'etl', 'amostra', 'consulta-clientes.sql'),
])

async function arquivosDe(diretorio: string): Promise<string[]> {
  const entradas = await readdir(diretorio, { withFileTypes: true }).catch(() => [])
  const saida: string[] = []
  for (const entrada of entradas) {
    const completo = path.join(diretorio, entrada.name)
    if (entrada.isDirectory()) saida.push(...(await arquivosDe(completo)))
    else saida.push(completo)
  }
  return saida
}

/**
 * Comentário fora antes de procurar — a mesma razão de `tests/arquitetura.test.ts`:
 * sem isto, o arquivo que EXPLICA por que `push` é proibido seria o primeiro
 * acusado de usá-lo, e a regra morreria na primeira vez que alguém a escrevesse.
 * Cobre bloco e linha de JS/TS e comentário `#` de YAML.
 */
function semComentarios(texto: string, caminho: string): string {
  const semBloco = texto.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1')
  return caminho.endsWith('.yml') || caminho.endsWith('.yaml')
    ? semBloco.replace(/(^|\s)#.*$/gm, '$1')
    : semBloco
}

async function varridos(): Promise<Array<{ caminho: string; texto: string }>> {
  const todos = (await Promise.all(VARRIDOS.map((d) => arquivosDe(path.join(RAIZ, d))))).flat()
  return Promise.all(
    todos
      .filter((c) => /\.(ts|mjs|js|yml|yaml)$/.test(c))
      // O schema é gerado: não é código que alguém escreve, então não é código
      // que alguém pode desalinhar.
      .filter((c) => !c.endsWith('schema.gerado.ts'))
      .map(async (caminho) => ({
        caminho: path.relative(RAIZ, caminho),
        texto: semComentarios(await readFile(caminho, 'utf8'), caminho),
      })),
  )
}

// --- 1. a metade proibida do drizzle-kit --------------------------------------

describe('1. o drizzle-kit só puxa; nunca escreve no banco', () => {
  it('nenhum script do `package.json` chama generate, migrate ou push', async () => {
    // O caminho mais provável do defeito não é alguém digitar o comando no
    // terminal: é ele virar script, e a partir daí ser "o jeito de fazer".
    const pacote = JSON.parse(await readFile(path.join(RAIZ, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    const culpados = Object.entries(pacote.scripts)
      .filter(([, comando]) => METADE_PROIBIDA.test(comando))
      .map(([nome]) => nome)
    expect(culpados).toEqual([])
  })

  it('nenhum arquivo de `src/`, `scripts/` ou `.github/` chama generate, migrate ou push', async () => {
    const culpados = (await varridos())
      .filter((a) => METADE_PROIBIDA.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([])
  })

  it('não existe arquivo de migração fora dos dois diretórios sancionados', async () => {
    // `drizzle-kit pull` escreve um `NNNN_*.sql` e um `meta/` junto do schema.
    // Se um dia esses artefatos forem commitados, o repositório passa a ter mais
    // um diretório de migração — e a próxima pessoa tem mais uma resposta para
    // "de onde vem o schema". O puxador manda tudo isso para um diretório
    // temporário justamente para que este caso continue verde.
    //
    // **São DOIS os sancionados, e não um.** `migrations/` é o banco de produto,
    // um por organização; `migrations-controle/` é o banco de controle, um só na
    // instalação. A separação não é organização de arquivo: cada banco tem a SUA
    // `schema_migrations`, e um diretório único faria o controle contar como
    // pendentes as migrações do produto — `/health/db` de um acusaria o atraso do
    // outro. O que continua proibido é um TERCEIRO, nascido de ferramenta.
    const raiz = await readdir(RAIZ, { withFileTypes: true })
    const diretorios = raiz
      .filter(
        (e) =>
          e.isDirectory() &&
          !['node_modules', '.git', 'migrations', 'migrations-controle'].includes(e.name),
      )
      .map((e) => path.join(RAIZ, e.name))
    const culpados = (await Promise.all(diretorios.map(arquivosDe)))
      .flat()
      .map((c) => path.relative(RAIZ, c))
      .filter((c) => c.endsWith('.sql') || c.endsWith(path.join('meta', '_journal.json')))
      .filter((c) => !SQL_PERMITIDO.has(c))
    expect(culpados).toEqual([])
  })
})

// --- 2. o embrulho: cliente da transação, nunca um Pool ------------------------

describe('2. o Drizzle embrulha o cliente da borda, e só ele', () => {
  it(`\`drizzle(\` só é chamado em ${HELPER}`, async () => {
    // Um `drizzle(` em módulo de negócio seria a porta para `drizzle(pool)`, que
    // é o defeito silencioso: a consulta pega uma conexão FORA da transação da
    // borda, o GUC não está declarado, e a política devolve zero linhas. O
    // sintoma em produção é "sumiu tudo" num caminho que passou em todo teste.
    const culpados = (await varridos())
      .filter((a) => /\bdrizzle\s*\(/.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([HELPER])
  })

  it(`\`drizzle-orm/node-postgres\` só é importado em ${HELPER}`, async () => {
    const culpados = (await varridos())
      .filter((a) => a.texto.includes('drizzle-orm/node-postgres'))
      .map((a) => a.caminho)
    expect(culpados).toEqual([HELPER])
  })

  it('o helper não conhece `Pool`', async () => {
    // A assinatura é a guarda de verdade: recebendo `PoolClient`, passar um
    // `Pool` nem compila. Este caso existe para que a assinatura não seja
    // afrouxada "só para um caso" sem que ninguém perceba.
    const texto = semComentarios(await readFile(path.join(RAIZ, HELPER), 'utf8'), HELPER)
    expect(texto).not.toMatch(/\bPool\b(?!Client)/)
    expect(texto).toMatch(/PoolClient/)
  })
})

// --- 3. a fumaça: leitura de verdade, pelo helper, sob RLS ---------------------

let banco: Banco

beforeAll(async () => {
  banco = await subirBanco()
})

afterAll(async () => {
  await banco?.encerrar()
})

describe('3. a consulta tipada anda dentro da transação recortada', () => {
  /** Preços da empresa, lidos pelo helper. Sem `WHERE tenant_id` — quem recorta é a política. */
  const precosTipados = (empresa: string) =>
    comEmpresa(banco.runtime, empresa, async (cliente) =>
      bancoTipado(cliente)
        .select({
          variante: esquema.product_tenant.variant_id,
          preco: esquema.product_tenant.price_cents,
        })
        .from(esquema.product_tenant),
    )

  it('cada empresa lê só o preço dela', async () => {
    const { abacaxi, uva, varianteAbacaxi, varianteUva } = banco.cenario

    const daAbacaxi = await precosTipados(abacaxi)
    const daUva = await precosTipados(uva)

    // Positivo antes do negativo: cenário vazio tem de reprovar, não passar.
    expect(daAbacaxi).toContainEqual({ variante: varianteAbacaxi, preco: 49_900 })
    expect(daAbacaxi).toContainEqual({ variante: varianteUva, preco: 51_900 })
    expect(daUva).toContainEqual({ variante: varianteUva, preco: 39_900 })
    // E só isso: a MESMA variante custa outra coisa na outra empresa, e nenhuma
    // enxerga o preço da vizinha.
    expect(daUva).not.toContainEqual({ variante: varianteUva, preco: 51_900 })
    expect(daUva.map((p) => p.variante)).not.toContain(varianteAbacaxi)
  })

  it('lê exatamente o que o `pg` cru lê no MESMO cliente', async () => {
    // É esta igualdade que prova o embrulho: as duas consultas correm na mesma
    // transação, com o mesmo GUC. Se o helper abrisse conexão própria, o Drizzle
    // voltaria vazio e o `pg` não.
    const { abacaxi } = banco.cenario
    const [tipado, cru] = await comEmpresa(banco.runtime, abacaxi, async (cliente) => {
      const t = await bancoTipado(cliente)
        .select({ preco: esquema.product_tenant.price_cents })
        .from(esquema.product_tenant)
      const c = await cliente.query<{ price_cents: string }>(
        'SELECT price_cents FROM product_tenant',
      )
      return [t.map((l) => String(l.preco)).sort(), c.rows.map((l) => l.price_cents).sort()]
    })
    expect(tipado).toEqual(cru)
    expect(tipado.length).toBeGreaterThan(0)
  })

  it('o mesmo Drizzle montado sobre o POOL não enxerga nada', async () => {
    // O motivo da assinatura ser `PoolClient`, medido em vez de afirmado.
    // `set_config(..., is_local = true)` vale até o fim da TRANSAÇÃO; fora dela
    // `current_setting('app.current_tenant', true)` é vazio, a política não casa,
    // e a leitura volta com zero linhas — sem erro nenhum, que é o problema.
    const solto = drizzle(banco.runtime, { schema: esquema })
    const linhas = await solto.select().from(esquema.product_tenant)
    expect(linhas).toEqual([])
  })
})
