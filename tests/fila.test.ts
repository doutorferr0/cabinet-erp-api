/**
 * A FILA — o runner de verdade, com um job de verdade (`0091`).
 *
 * A `api#115` §4 mediu duas faltas travando o item 8 do G12: config por empresa e
 * runner. Esta bateria é a prova da segunda, e ela não se contenta com "o
 * `pg-boss` subiu": o caso central ENFILEIRA o job do giro e espera o mínimo de
 * `product_tenant` mudar. Um runner que registra fila e nunca executa nada passaria
 * em toda asserção de configuração e falharia só em produção.
 *
 * Quatro perguntas, nesta ordem — cada uma é a pré-condição da seguinte:
 *
 * 1. o schema da fila existe e o papel da aplicação tem acesso a ele?
 * 2. o `pg-boss` se instala ali CONECTADO COMO RUNTIME, sem privilégio de dono?
 * 3. a posse dos objetos ficou no papel de GRUPO, e não no login que subiu?
 * 4. um job enfileirado atravessa até a escrita de domínio, sob RLS?
 *
 * **E uma quinta, que é o contrapeso:** a permissão de DDL que a `0091` abriu vale
 * dentro do schema da fila e em lugar nenhum além dele.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { abrirFila, type Fila, FUSO, registrarJobs, SCHEMA_DA_FILA } from '../src/core/fila/fila.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { CATALOGO } from '../src/jobs/catalogo.ts'
import { type Banco, subirBanco } from './apoio/banco.ts'

let banco: Banco
let fila: Fila

const JOB_DO_GIRO = 'estoque/recalcular-giro'

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  fila = abrirFila(banco.urlRuntime)
  fila.boss.on('error', () => {
    // O `EventEmitter` derruba o processo se `error` não tiver ouvinte. Aqui o
    // silêncio é proposital: a manutenção emitindo erro não é o que se mede.
  })
  await fila.boss.start()
}, 240_000)

afterAll(async () => {
  await fila?.encerrar()
  await banco?.encerrar()
})

/** Espera até `condicao` responder, ou desiste — o job roda noutro relógio. */
async function ate<T>(condicao: () => Promise<T | null>, limiteMs = 30_000): Promise<T | null> {
  const fim = Date.now() + limiteMs
  while (Date.now() < fim) {
    const valor = await condicao()
    if (valor !== null) return valor
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

describe('1. o schema da fila, e quem pode entrar nele', () => {
  it('existe, e não veio de migração nenhuma', async () => {
    // Ele nasce em `scripts/preparar-banco.sql`, o passo de superusuário: schema
    // é objeto do BANCO, e o papel de migração é dono do SCHEMA. Ver a `0091`.
    const { rows } = await banco.dono.query<{ nspname: string }>(
      'SELECT nspname FROM pg_namespace WHERE nspname = $1',
      [SCHEMA_DA_FILA],
    )
    expect(rows[0]?.nspname).toBe(SCHEMA_DA_FILA)
  })

  it('o dono do schema NÃO consegue criar schema — é por isso que a `0091` só concede', async () => {
    // A medida que decidiu o desenho. Se um dia isto passar a funcionar, a `0091`
    // pode voltar a ser dona do continente — e este caso é quem avisa.
    const cliente = await banco.dono.connect()
    try {
      const erro = await cliente.query('CREATE SCHEMA prova_de_privilegio').catch((e: Error) => e)
      expect(String((erro as Error).message)).toMatch(/permission denied for database/i)
    } finally {
      await cliente.query('ROLLBACK').catch(() => {})
      cliente.release()
    }
  })

  it('os DOIS passos de superusuário criam o schema — dev e produção', async () => {
    // `scripts/preparar-banco.sql` é o de desenvolvimento e dos testes;
    // `deploy/preparar-banco.sh` é o de produção. Eles não compartilham arquivo,
    // e nada além deste caso os mantém juntos: um schema que só nascesse no
    // primeiro deixaria a `0091` reprovar no DEPLOY — o lugar mais caro para
    // descobrir, e depois de todo o CI verde.
    const raiz = path.resolve(import.meta.dirname, '..')
    for (const arquivo of ['scripts/preparar-banco.sql', 'deploy/preparar-banco.sh']) {
      const texto = await readFile(path.join(raiz, arquivo), 'utf8')
      expect(texto).toContain(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA_DA_FILA}`)
      expect(texto).toContain(`GRANT ALL ON SCHEMA ${SCHEMA_DA_FILA} TO cabinet_owner`)
    }
  })

  it('`cabinet_app` tem USAGE e CREATE ali dentro', async () => {
    const { rows } = await banco.dono.query<{ usar: boolean; criar: boolean }>(
      `SELECT has_schema_privilege('cabinet_app', $1, 'USAGE')  AS usar,
              has_schema_privilege('cabinet_app', $1, 'CREATE') AS criar`,
      [SCHEMA_DA_FILA],
    )
    // `CREATE` não é fartura: `pgboss.create_queue` executa `CREATE TABLE …
    // PARTITION OF` e não é `SECURITY DEFINER`, então quem trabalha a fila
    // precisa poder criar tabela — aqui dentro.
    expect(rows[0]).toEqual({ usar: true, criar: true })
  })
})

describe('2. o `pg-boss` se instala conectado como a APLICAÇÃO', () => {
  it('a instalação aconteceu, e sem a URL de migração', async () => {
    // `beforeAll` subiu a fila com `banco.urlRuntime`. Instalar exigiria dono se
    // o schema tivesse de ser criado — e é justamente por isso que ele não é.
    expect(await fila.boss.schemaVersion()).toBeGreaterThan(0)
    expect(await fila.boss.isInstalled()).toBe(true)
  })

  it('toda tabela da fila pertence ao papel de GRUPO, não ao login', async () => {
    const { rows } = await banco.dono.query<{ relname: string; rolname: string }>(
      `SELECT c.relname, r.rolname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_roles r     ON r.oid = c.relowner
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')`,
      [SCHEMA_DA_FILA],
    )

    expect(rows.length).toBeGreaterThan(0)
    // A primeira instância a subir seria a dona se a conexão não assumisse
    // `cabinet_app` (`options: '-c role=…'`). Um segundo login não conseguiria
    // reciclar partição que não é dele, e a manutenção passaria a falhar num
    // ambiente e não no outro.
    expect([...new Set(rows.map((l) => l.rolname))]).toEqual(['cabinet_app'])
  })
})

describe('3. o catálogo vira fila, trabalhador e agendamento', () => {
  it('cria a fila de cada job, com política `singleton`', async () => {
    await registrarJobs(fila.boss, banco.runtime, CATALOGO)

    for (const job of CATALOGO) {
      const criada = await fila.boss.getQueue(job.fila)
      expect(criada?.name).toBe(job.fila)
      // `singleton` = índice único sobre `state = 'active'`: no máximo um job
      // ativo por fila. Sem ela, um recálculo mais longo que o intervalo do cron
      // acumularia rodadas concorrentes sobre as mesmas linhas.
      expect(criada?.policy).toBe('singleton')
    }
  })

  it('agenda o cron do catálogo, no fuso da casa', async () => {
    const agendas = await fila.boss.getSchedules()

    for (const job of CATALOGO) {
      const agenda = agendas.find((a) => a.name === job.fila)
      expect(agenda?.cron).toBe(job.cron)
      // UTC faria "3 da manhã" cair à meia-noite de quem opera em São Paulo —
      // dentro do expediente de quem faz inventário de madrugada.
      expect(agenda?.timezone).toBe(FUSO)
    }
  })

  it('reagendar não empilha um segundo cron para a mesma fila', async () => {
    // `key` fixa a identidade do agendamento. Sem ela, cada partida do runner
    // deixaria mais um cron para trás e o job passaria a rodar N vezes.
    await registrarJobs(fila.boss, banco.runtime, CATALOGO)

    const agendas = await fila.boss.getSchedules()
    const doGiro = agendas.filter((a) => a.name === JOB_DO_GIRO)
    expect(doGiro).toHaveLength(1)
  })
})

describe('4. o job atravessa da fila até a escrita de domínio', () => {
  it('enfileirado, ele recalcula o mínimo da empresa que tem política', async () => {
    const { abacaxi, uva, varianteUva, depositoAbacaxi } = banco.cenario

    await comEmpresa(banco.dono, abacaxi, async (cliente) => {
      await cliente.query('DELETE FROM inventory_turnover_policy')
      await cliente.query(`DELETE FROM stock_movements WHERE source_type = 'sale'`)
      await cliente.query('UPDATE product_tenant SET min_stock = 0')
      await cliente.query(
        `INSERT INTO inventory_turnover_policy (tenant_id, lookback_days, coverage_days)
         VALUES ($1, 30, 30)`,
        [abacaxi],
      )
      // 30 peças em 30 dias = 1/dia; 30 dias de cobertura = mínimo 30.
      await cliente.query(
        `INSERT INTO stock_movements
           (tenant_id, variant_id, location_id, delta, balance_after, reason,
            source_type, source_id, occurred_at)
         VALUES ($1, $2, $3, -30, 0, 'venda semeada', 'sale', gen_random_uuid(),
                 now() - make_interval(days => 5))`,
        [abacaxi, varianteUva, depositoAbacaxi],
      )
    })
    // A uva NÃO tem política, e tem mínimo escolhido por gente.
    await comEmpresa(banco.dono, uva, (cliente) =>
      cliente.query('UPDATE product_tenant SET min_stock = 7 WHERE variant_id = $1', [varianteUva]),
    )

    const id = await fila.boss.send(JOB_DO_GIRO)
    expect(id).not.toBeNull()

    const minimo = await ate(async () => {
      const valor = await lerMinimo(banco.runtime, abacaxi, varianteUva)
      return valor === '30.000' ? valor : null
    })

    // Isto é o item 8 inteiro, do agendador até a linha: nada aqui chamou a
    // função de domínio — quem a chamou foi o trabalhador registrado pelo
    // catálogo, com o pool de runtime, dentro de `comEmpresa`.
    expect(minimo).toBe('30.000')
    // E a empresa sem política sai da rodada intocada. Se este número virar 300,
    // o job apagou o trabalho de quem não pediu.
    expect(await lerMinimo(banco.runtime, uva, varianteUva)).toBe('7.000')
  }, 60_000)

  it('o resultado da rodada fica GRAVADO no job, não só no log', async () => {
    // "O que a rodada de terça fez?" tem de se responder por `SELECT`. Log já
    // rolou da tela quando a pergunta aparece.
    const id = await fila.boss.send(JOB_DO_GIRO)
    if (id === null) throw new Error('a fila recusou o job')

    const concluido = await ate(async () => {
      const [job] = await fila.boss.findJobs<unknown>(JOB_DO_GIRO, { id })
      return job?.state === 'completed' ? job : null
    })

    const saida = concluido?.output as { veredicto?: string } | undefined
    expect(saida?.veredicto).toMatch(/giro recalculado em \d+ de \d+ empresas/)
  }, 60_000)
})

describe('5. a permissão de DDL é DELIMITADA pelo schema da fila', () => {
  it('a conexão da fila cria tabela em `pgboss`…', async () => {
    await fila.boss.getDb().executeSql('CREATE TABLE pgboss.prova_de_fronteira (i int)')
    const { rows } = await banco.dono.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = 'prova_de_fronteira'`,
      [SCHEMA_DA_FILA],
    )
    expect(rows[0]?.n).toBe(1)
    await fila.boss.getDb().executeSql('DROP TABLE pgboss.prova_de_fronteira')
  })

  it('…e NÃO cria tabela em `public`', async () => {
    // O contrapeso do caso acima, e a razão de a fila ter schema próprio: se
    // isto passar, a `0091` deixou de delimitar e passou a alargar.
    const erro = await fila.boss
      .getDb()
      .executeSql('CREATE TABLE public.prova_de_fronteira (i int)')
      .catch((e: Error) => e)
    expect(String((erro as Error).message)).toMatch(/permission denied/i)
  })
})

async function lerMinimo(pool: Pool, empresa: string, variante: string): Promise<string> {
  return await comEmpresa(pool, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ min_stock: string }>(
      'SELECT min_stock FROM product_tenant WHERE variant_id = $1',
      [variante],
    )
    return rows[0]?.min_stock ?? 'sem linha'
  })
}
