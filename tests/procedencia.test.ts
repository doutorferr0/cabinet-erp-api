/**
 * A GUARDA DE PROCEDÊNCIA TEM DE SABER REPROVAR.
 *
 * `scripts/verificar-procedencia.mjs` é o que faz "modelar a partir de
 * OFBiz/Saleor/Medusa/InvenTree" ser mecânica em vez de intenção: sem o
 * cabeçalho colado no `CREATE TABLE`, o job `qualidade` reprova. O problema é
 * que uma guarda de PRESENÇA falha em silêncio quando para de funcionar — se a
 * expressão deixar de casar `CREATE TABLE`, ela passa a não achar tabela
 * nenhuma, e "nenhuma tabela sem cabeçalho" sai VERDE para sempre.
 *
 * É a mesma família do `pnpm test:prova-negativa`, que desliga o RLS e exige
 * reprovação: guarda que só foi vista passando não foi medida. Aqui os três
 * modos de reprovar são exercidos contra migrations de mentira, num diretório
 * temporário — o script lê `migrations/` e `NOTICE` do diretório CORRENTE, então
 * trocar o `cwd` é o bastante para ele revisar outro repositório.
 *
 * O caso verde roda contra o repositório de verdade: é a mesma chamada que o CI
 * faz, e ela também tem de continuar valendo.
 */

import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'

const executar = promisify(execFile)

const RAIZ = path.resolve(import.meta.dirname, '..')
const SCRIPT = path.join(RAIZ, 'scripts', 'verificar-procedencia.mjs')

const temporarios: string[] = []

afterAll(async () => {
  await Promise.all(temporarios.map((d) => rm(d, { recursive: true, force: true })))
})

/** Um repositório de mentira: uma migration, um NOTICE, nada mais. */
async function repositorioFalso(sql: string, notice = 'OFBiz — Apache-2.0'): Promise<string> {
  const raiz = await mkdtemp(path.join(tmpdir(), 'procedencia-'))
  temporarios.push(raiz)
  mkdirSync(path.join(raiz, 'migrations'))
  await writeFile(path.join(raiz, 'migrations', '0001_teste.sql'), sql)
  await writeFile(path.join(raiz, 'NOTICE'), notice)
  return raiz
}

/** Roda a guarda no diretório pedido e devolve o que o CI veria. */
async function rodar(cwd: string): Promise<{ codigo: number; saida: string }> {
  try {
    const { stdout, stderr } = await executar(process.execPath, [SCRIPT], { cwd })
    return { codigo: 0, saida: stdout + stderr }
  } catch (erro) {
    const e = erro as { code?: number; stdout?: string; stderr?: string }
    return { codigo: e.code ?? -1, saida: (e.stdout ?? '') + (e.stderr ?? '') }
  }
}

describe('guarda de procedência', () => {
  it('passa no repositório de verdade — é a chamada que o CI faz', async () => {
    const { codigo, saida } = await rodar(RAIZ)
    expect(saida).toContain('todas as tabelas declaram')
    expect(codigo).toBe(0)
  })

  it('reprova tabela sem cabeçalho nenhum', async () => {
    const raiz = await repositorioFalso('CREATE TABLE sem_procedencia (\n  id uuid\n);\n')
    const { codigo, saida } = await rodar(raiz)
    expect(codigo).toBe(1)
    expect(saida).toContain('sem_procedencia')
    expect(saida).toContain('`fonte:`')
  })

  it('reprova cabeçalho INCOMPLETO — os três campos são obrigatórios', async () => {
    // `tomado` e `divergido` são onde a dívida fica visível. Aceitar só a
    // `fonte:` deixaria passar a citação sem a decisão, que é a metade que
    // interessa em revisão.
    const raiz = await repositorioFalso(
      '-- fonte: propria — teste\nCREATE TABLE meio_cabecalho (\n  id uuid\n);\n',
    )
    const { codigo, saida } = await rodar(raiz)
    expect(codigo).toBe(1)
    expect(saida).toContain('`tomado:`')
    expect(saida).toContain('`divergido:`')
  })

  it('reprova fonte externa que não está no NOTICE — atribuição é licença', async () => {
    const raiz = await repositorioFalso(
      [
        '-- fonte: Saleor saleor/warehouse/models.py — Stock (BSD-3)',
        '-- tomado: allocation separado de stock',
        '-- divergido: sem reserva por canal',
        'CREATE TABLE estoque (',
        '  id uuid',
        ');',
        '',
      ].join('\n'),
      'OFBiz — Apache-2.0',
    )
    const { codigo, saida } = await rodar(raiz)
    expect(codigo).toBe(1)
    expect(saida).toContain('não está no NOTICE')
  })

  it('linha em branco CORTA o bloco — cabeçalho solto não é procedência', async () => {
    // Sem esta regra, um cabeçalho três parágrafos acima cobriria uma tabela que
    // ele não descreve, e a tabela nova entraria de carona na procedência da
    // vizinha.
    const raiz = await repositorioFalso(
      [
        '-- fonte: propria — teste',
        '-- tomado: nenhum',
        '-- divergido: nenhum',
        '',
        'CREATE TABLE bloco_solto (',
        '  id uuid',
        ');',
        '',
      ].join('\n'),
    )
    const { codigo, saida } = await rodar(raiz)
    expect(codigo).toBe(1)
    expect(saida).toContain('bloco_solto')
  })

  it('aceita `fonte: propria` sem cobrar NOTICE — nem toda tabela vem de fora', async () => {
    const raiz = await repositorioFalso(
      [
        '-- fonte: propria — recorte do contrato, sem equivalente nas fontes lidas',
        '-- tomado: nenhum',
        '-- divergido: nenhum',
        'CREATE TABLE so_nossa (',
        '  id uuid',
        ');',
        '',
      ].join('\n'),
      'NOTICE sem nenhuma fonte listada',
    )
    const { codigo, saida } = await rodar(raiz)
    expect(saida).toContain('todas as tabelas declaram')
    expect(codigo).toBe(0)
  })
})
