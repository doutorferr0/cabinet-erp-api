/**
 * Regras de estrutura que nenhuma execução pega.
 *
 * As três garantias abaixo são invariantes de DESENHO: quebrá-las não faz nada
 * falhar hoje: faz a próxima pessoa achar que pode declarar empresa noutro
 * lugar. Teste de comportamento não pega isso, revisão de código pega às vezes,
 * e "às vezes" não serve para o recorte entre clientes.
 */

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RAIZ = path.resolve(import.meta.dirname, '..')
const FONTE = path.join(RAIZ, 'src')

const PONTO_UNICO = 'src/core/tenancy/contexto.ts'
const PONTO_DE_AUDITORIA = path.join('src', 'core', 'auditoria', 'registro.ts')

/** Arquivos que uma ferramenta escreve. Ninguém os edita, ninguém pode desalinhá-los. */
const GERADOS = [path.join('api', 'contrato.ts'), path.join('core', 'db', 'schema.gerado.ts')]

async function arquivosDe(diretorio: string): Promise<string[]> {
  const entradas = await readdir(diretorio, { withFileTypes: true })
  const saida: string[] = []
  for (const entrada of entradas) {
    const completo = path.join(diretorio, entrada.name)
    if (entrada.isDirectory()) saida.push(...(await arquivosDe(completo)))
    else if (entrada.name.endsWith('.ts')) saida.push(completo)
  }
  return saida
}

/**
 * Comentário fora antes de procurar. Sem isto, o próprio arquivo que EXPLICA por
 * que não se usa `SET LOCAL` seria acusado de usar — e a regra morreria na
 * primeira vez que alguém a documentasse.
 */
function semComentarios(texto: string): string {
  return texto.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

async function fontes(): Promise<Array<{ caminho: string; texto: string }>> {
  const todos = await arquivosDe(FONTE)
  return Promise.all(
    todos
      // Artefato GERADO não é código que alguém escreve, então não é código que
      // alguém pode desalinhar: `src/api/contrato.ts` sai do codegen do contrato
      // e `src/core/db/schema.gerado.ts` sai do `pnpm db:pull`. O segundo entrou
      // nesta lista por medida, não por precaução — ele carrega o predicado das
      // políticas de RLS, `current_setting('app.current_tenant')` inclusive, e
      // sem a isenção o teste do PONTO ÚNICO acusaria a foto do próprio banco.
      .filter((c) => !GERADOS.some((g) => c.endsWith(g)))
      .map(async (caminho) => ({
        caminho: path.relative(RAIZ, caminho),
        texto: semComentarios(await readFile(caminho, 'utf8')),
      })),
  )
}

describe('a empresa entra na conexão em um lugar só', () => {
  it(`\`app.current_tenant\` só aparece em ${PONTO_UNICO}`, async () => {
    // O predicado das políticas nomeia este GUC. Emiti-lo em outro arquivo é
    // criar um segundo ponto de verdade sobre "de quem é este trabalho" — e o
    // segundo é sempre o que esquece a transação.
    const culpados = (await fontes())
      .filter((a) => a.texto.includes('app.current_tenant'))
      .map((a) => a.caminho)
    expect(culpados).toEqual([PONTO_UNICO])
  })

  it('ninguém usa `SET LOCAL` para declarar empresa', async () => {
    // `SET` não aceita parâmetro ligado. Quem escrever `SET LOCAL` vai acabar
    // interpolando o uuid na string — que é como um id vindo do cliente vira
    // injeção. A forma certa é `set_config(..., true)`, e ela mora no ponto único.
    const culpados = (await fontes())
      .filter((a) => /\bSET\s+LOCAL\b/i.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([])
  })

  it('`set_config` só existe no ponto único', async () => {
    const culpados = (await fontes())
      .filter((a) => a.texto.includes('set_config'))
      .map((a) => a.caminho)
    expect(culpados).toEqual([PONTO_UNICO])
  })
})

describe('módulo de negócio não abre conexão nem transação', () => {
  it('nada em `src/modules/` chama `pool.connect` ou emite BEGIN', async () => {
    // A transação do request é aberta pela borda, com a empresa já declarada.
    // Um módulo que abrisse a própria conexão pegaria uma SEM empresa — e leria
    // zero linhas, que é o sintoma mais caro de depurar sob RLS.
    const culpados = (await fontes())
      .filter((a) => a.caminho.startsWith(path.join('src', 'modules')))
      .filter((a) => /\.connect\(|['"`]BEGIN\b/.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([])
  })

  it('nada em `src/modules/` importa `Pool` do `pg`', async () => {
    const culpados = (await fontes())
      .filter((a) => a.caminho.startsWith(path.join('src', 'modules')))
      .filter((a) => /import\s+\{[^}]*\bPool\b[^}]*\}\s+from\s+'pg'/.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([])
  })
})

describe('o rastro de auditoria é escrito em um lugar só', () => {
  it(`\`INSERT INTO audit_log\` só aparece em ${PONTO_DE_AUDITORIA}`, async () => {
    // Mesma família da regra do GUC, e pelo mesmo motivo: 45 caminhos de mutação
    // no contrato, e rastro escrito à mão em 45 lugares é rastro que falta em
    // alguns. A falta não quebra nada — o handler responde 201 e o log fica
    // incompleto —, então ela só apareceria numa auditoria de verdade, quando já
    // não dá para refazer.
    const culpados = (await fontes())
      .filter((a) => /INSERT\s+INTO\s+audit_log/i.test(a.texto))
      .map((a) => a.caminho)
    expect(culpados).toEqual([PONTO_DE_AUDITORIA])
  })

  it('nada em `src/modules/` menciona `audit_log`', async () => {
    // O módulo declara o que escreveu (`auditar`), nunca COMO o rastro é gravado.
    // Um `audit_log` aqui seria a primeira das duas fronteiras.
    const culpados = (await fontes())
      .filter((a) => a.caminho.startsWith(path.join('src', 'modules')))
      .filter((a) => a.texto.includes('audit_log'))
      .map((a) => a.caminho)
    expect(culpados).toEqual([])
  })
})

describe('as duas URLs de banco não se misturam', () => {
  it('`DATABASE_URL` só é lida em `src/core/db/ambiente.ts`', async () => {
    // O dia em que o processo que serve request ler a URL de migração é o dia em
    // que ele passa a poder desligar o próprio RLS.
    const culpados = (await fontes())
      .filter((a) => a.texto.includes('DATABASE_URL'))
      .map((a) => a.caminho)
    expect(culpados).toEqual([path.join('src', 'core', 'db', 'ambiente.ts')])
  })
})
