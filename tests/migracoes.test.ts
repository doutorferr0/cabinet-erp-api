/**
 * DUAS MIGRAÇÕES NÃO PODEM NASCER COM O MESMO NÚMERO.
 *
 * `src/core/db/migrar.ts` guarda em `schema_migrations` o NOME COMPLETO do
 * arquivo como chave, e aplica os arquivos na ordem de `sort()` do nome. A
 * consequência é que `0026_obra.sql` e `0026_enderecos.sql` são duas linhas
 * distintas: as duas aplicam, `pnpm migrate` sai verde, `/health/db` responde
 * `pendingMigrations: 0` e o CI passa. Não há erro em lugar nenhum.
 *
 * O dano não é no dia da colisão — é no dia em que a ordem relativa passar a
 * depender do NOME em vez do número. Um `0026_a_qualquer_coisa.sql` entra ANTES
 * dos dois num banco novo e DEPOIS deles num banco que já migrou, e aí os dois
 * bancos deixam de ser o mesmo banco. É exatamente o que o cabeçalho do
 * `migrar.ts` declara existir para impedir — o sha256 por arquivo já impede a
 * EDIÇÃO do passado, mas ninguém estava olhando a NUMERAÇÃO do futuro.
 *
 * Medido em 2026-08-20: duas branches vivas na mesma janela, `feat/obra-do-cliente`
 * e `feat/parceiro-enderecos`, escolheram `0026` sem que nada reclamasse.
 *
 * ## Buraco de numeração NÃO é defeito
 *
 * `0006`, `0008`, `0011`-`0013` e `0024` estão vagos de propósito — reserva
 * consumida ou reservada, documentado no CLAUDE.md. Reprovar buraco obrigaria a
 * renumerar migração já aplicada, que é o pecado que o sha256 pega. O que se
 * exige aqui é UNICIDADE, não densidade.
 *
 * ## A guarda é guardada (lição da #28)
 *
 * Guarda de presença falha em SILÊNCIO: se a expressão parar de casar `.sql`,
 * ela não acha arquivo nenhum e "nenhum número repetido" fica verde para sempre.
 * Por isso os modos de reprovar são exercidos contra listas de mentira, e o caso
 * verde cobra que o diretório de verdade tenha sido de fato lido.
 */

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RAIZ = path.resolve(import.meta.dirname, '..')
const DIRETORIO = path.join(RAIZ, 'migrations')

/**
 * `NNNN_nome_em_snake_case.sql`.
 *
 * O número tem largura FIXA de 4: é o que faz a ordem alfabética do `sort()` do
 * migrador coincidir com a ordem numérica. `0009` e `10` ordenariam ao contrário
 * do que qualquer pessoa espera, e o migrador não tem outra fonte de ordem.
 */
const PADRAO = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/

type Problema =
  | { tipo: 'numero-repetido'; numero: string; arquivos: string[] }
  | { tipo: 'nome-fora-do-padrao'; arquivos: string[] }

/**
 * A regra, sobre uma lista de nomes — e não sobre o disco, para que os modos de
 * reprovar possam ser exercidos sem criar migration de mentira em `migrations/`.
 */
function conferir(nomes: readonly string[]): Problema[] {
  const problemas: Problema[] = []

  const foraDoPadrao = nomes.filter((n) => !PADRAO.test(n)).sort()
  if (foraDoPadrao.length > 0)
    problemas.push({ tipo: 'nome-fora-do-padrao', arquivos: foraDoPadrao })

  const porNumero = new Map<string, string[]>()
  for (const nome of nomes) {
    const casou = PADRAO.exec(nome)
    if (casou === null) continue
    const numero = casou[1] as string
    porNumero.set(numero, [...(porNumero.get(numero) ?? []), nome])
  }
  for (const [numero, arquivos] of [...porNumero].sort(([a], [b]) => a.localeCompare(b))) {
    // Nomear os DOIS arquivos, não só o número: quem lê a falha precisa saber
    // qual renumerar, e o dono de cada um é uma branch diferente.
    if (arquivos.length > 1)
      problemas.push({ tipo: 'numero-repetido', numero, arquivos: arquivos.sort() })
  }

  return problemas
}

async function migracoesDoDisco(): Promise<string[]> {
  return (await readdir(DIRETORIO)).filter((n) => n.endsWith('.sql')).sort()
}

describe('numeração das migrações', () => {
  it('o diretório de verdade não tem número repetido nem nome fora do padrão', async () => {
    const nomes = await migracoesDoDisco()
    // Sem esta linha o caso acima é vácuo: lista vazia não tem repetido. É a
    // diferença entre "medi e está limpo" e "não achei nada para medir".
    expect(nomes.length).toBeGreaterThan(15)
    expect(conferir(nomes)).toEqual([])
  })

  it('a ordem do migrador (`sort()` do nome) é a ordem numérica', async () => {
    // O migrador não tem outra fonte de ordem. Se um dia a largura do número
    // variar, este caso cai antes de o banco de alguém aplicar fora de ordem.
    const numeros = (await migracoesDoDisco()).map(
      (n) => (PADRAO.exec(n) as RegExpExecArray)[1] as string,
    )
    expect(numeros).toEqual([...numeros].sort())
    expect(numeros.map(Number)).toEqual([...numeros.map(Number)].sort((a, b) => a - b))
  })

  it('reprova duas migrações com o mesmo número, nomeando as duas', () => {
    // A colisão de 2026-08-20, tal como ela apareceu nas duas árvores.
    const problemas = conferir([
      '0025_parceiro_contatos.sql',
      '0026_obra_do_cliente.sql',
      '0026_parceiro_enderecos.sql',
    ])
    expect(problemas).toEqual([
      {
        tipo: 'numero-repetido',
        numero: '0026',
        arquivos: ['0026_obra_do_cliente.sql', '0026_parceiro_enderecos.sql'],
      },
    ])
  })

  it('reprova três no mesmo número sem esconder a terceira', () => {
    const problemas = conferir(['0030_a.sql', '0030_b.sql', '0030_c.sql'])
    expect(problemas).toHaveLength(1)
    expect(problemas[0]).toMatchObject({ arquivos: ['0030_a.sql', '0030_b.sql', '0030_c.sql'] })
  })

  it('BURACO de numeração continua legítimo — reserva não é defeito', () => {
    // 0006, 0008, 0011-0013 e 0024 estão vagos na main de hoje.
    expect(conferir(['0005_um.sql', '0007_dois.sql', '0025_tres.sql'])).toEqual([])
  })

  it('reprova nome fora do padrão — ele ordena onde ninguém espera', () => {
    const problemas = conferir([
      '0026_obra.sql',
      '026_obra.sql', // 3 dígitos: ordena depois de 0026, não antes
      '0027-obra.sql', // hífen no lugar do `_`
      '0028_Obra.sql', // maiúscula
      'obra.sql', // sem número nenhum
    ])
    expect(problemas).toEqual([
      {
        tipo: 'nome-fora-do-padrao',
        arquivos: ['0027-obra.sql', '0028_Obra.sql', '026_obra.sql', 'obra.sql'],
      },
    ])
  })

  it('nome fora do padrão e número repetido são reportados JUNTOS', () => {
    // Reportar só o primeiro faria a segunda rodada descobrir a segunda falha —
    // e a segunda rodada é depois do merge.
    const problemas = conferir(['0031_a.sql', '0031_b.sql', 'solto.sql'])
    expect(problemas.map((p) => p.tipo)).toEqual(['nome-fora-do-padrao', 'numero-repetido'])
  })

  it('a guarda não fica verde por não achar nada', () => {
    // O modo de falha da própria guarda: se o filtro de `.sql` parar de casar, a
    // lista chega vazia aqui e tudo passa. O caso verde lá em cima cobra o
    // tamanho do diretório justamente para que isto não passe despercebido.
    expect(conferir([])).toEqual([])
    expect(conferir(['0026_a.sql', '0026_b.sql'])).not.toEqual([])
  })
})
