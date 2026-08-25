/**
 * A FILA — o único lugar onde `pg-boss` é configurado.
 *
 * O backend tinha rota e tinha migração; não tinha onde pendurar trabalho que
 * roda FORA do request. A `api#115` §4 mediu a consequência num caso concreto: o
 * recálculo de mínimo por giro (item 8 do G12) é periódico por natureza, e sem
 * runner ele viraria uma rota que alguém precisa lembrar de chamar.
 *
 * Este módulo é a metade de aplicação da `migrations/0091_fila_de_jobs.sql`.
 *
 * ## AS TRÊS OPÇÕES QUE DECIDEM O RESTO
 *
 * - **`schema: 'pgboss'`** — a fila mora fora do `public`. Não é organização: as
 *   guardas de catálogo deste repo (varredura de RLS, `drizzle-kit pull`, o teste
 *   que exige que o papel de runtime não seja dono de tabela) filtram todas por
 *   `nspname = 'public'`. Tabela de fila no `public` apareceria em cada uma delas
 *   como tabela de domínio sem `tenant_id`, e a resposta certa para "por que esta
 *   não tem RLS?" não existiria.
 * - **`createSchema: false`** — o schema não é criado por ninguém daqui. Criar
 *   schema exige privilégio sobre o BANCO, que o papel de migração NÃO tem por
 *   decisão escrita em `scripts/preparar-banco.sql` (o mesmo motivo da extensão
 *   `unaccent`) — medido: `CREATE SCHEMA` como `cabinet_owner` responde
 *   `permission denied for database`. Então o schema nasce no passo de
 *   superusuário e a `0091` só concede o acesso a ele.
 * - **`migrate: true`** — as TABELAS da fila são da biblioteca, e ela as versiona
 *   (`pgboss.version`). Congelá-las numa migração nossa faria o banco ficar na
 *   versão de ontem com a dependência de hoje. A `0091` explica a divisão inteira.
 *
 * Juntas, as três dizem uma frase só: **o schema é nosso, o conteúdo dele é da
 * biblioteca.** É por isso que `pnpm migrate` continua sendo a única porta do
 * schema de domínio sem que a fila precise entrar por ela.
 *
 * ## A URL É A DE RUNTIME, e é isto que prova o desenho
 *
 * `DATABASE_URL`, nunca a de migração. O papel de runtime é `NOBYPASSRLS` e não é
 * dono de nada no `public` — então o job está sujeito à MESMA política que um
 * request: ele não lê nem escreve fora da empresa declarada, mesmo que a consulta
 * esteja errada. Rodar como dono do schema passaria em todo teste de comportamento
 * e não protegeria nada; é a armadilha nº1 do `CLAUDE.md`.
 *
 * O que permite isso com uma URL só é a linha `options: '-c role=cabinet_app'`: a
 * conexão da FILA entra assumindo o papel de grupo, do qual `cabinet_runtime` é
 * membro. Duas consequências, e as duas foram medidas:
 *
 * - o DDL que a fila precisa fazer em operação (partição de fila nova, reciclagem
 *   na manutenção) cabe, porque `cabinet_app` tem `CREATE` neste schema — e cabe
 *   SÓ aqui, porque é só aqui que ele tem;
 * - **todo objeto da fila nasce pertencendo a `cabinet_app`**, o papel de GRUPO, e
 *   não ao login que subiu primeiro. Sem isso, a primeira instância a rodar viraria
 *   dona das tabelas, e um segundo login (outra instância, outro ambiente) não
 *   conseguiria reciclar partição que não é dele. Posse do grupo é o que faz a
 *   fila não ter dono privilegiado.
 *
 * `role` entra pelo pacote de partida da conexão (`options`), e não por um
 * `SET ROLE` no evento `connect` do pool: o segundo dispara consulta numa conexão
 * que o `pg` ainda está entregando, e a versão 8 já avisa que vai deixar de
 * aceitar isso. Startup não tem janela de corrida.
 */

import { Pool } from 'pg'
import { PgBoss } from 'pg-boss'

/**
 * Fuso dos agendamentos. `pg-boss` assume UTC quando ninguém diz nada, e
 * "recalcular às 3 da manhã" com o operador em São Paulo viraria meia-noite —
 * dentro do expediente de quem faz inventário de madrugada.
 */
export const FUSO = 'America/Sao_Paulo'

/** O schema da fila. Uma constante porque a `0091` e o teste falam do mesmo nome. */
export const SCHEMA_DA_FILA = 'pgboss'

/**
 * O papel que a conexão da fila assume. Ver o bloco de cima: é o que dá posse de
 * grupo aos objetos e `CREATE` dentro — e só dentro — do schema da fila.
 */
const PAPEL_DA_FILA = 'cabinet_app'

export type Fila = {
  readonly boss: PgBoss
  /**
   * Para o boss e fecha o pool, nesta ordem.
   *
   * **O pool tem de ser fechado aqui porque ele é NOSSO.** `stop()` só fecha a
   * conexão quando ela foi construída por dentro da biblioteca (ela marca a
   * própria com `_pgbdb`); passando adaptador, quem abriu fecha. Sem isto o
   * processo não terminaria — sobraria socket aberto segurando o event loop.
   */
  readonly encerrar: () => Promise<void>
}

export function abrirFila(url: string): Fila {
  const pool = new Pool({
    connectionString: url,
    options: `-c role=${PAPEL_DA_FILA}`,
    // Pool pequeno de propósito: este processo faz UMA coisa por vez, e as
    // conexões que importam são as do trabalho de domínio, que vêm de outro pool.
    max: 4,
  })

  const boss = new PgBoss({
    // O adaptador existe por causa do `options` acima: passando
    // `connectionString` direto, o pool é construído por dentro da biblioteca e
    // não há onde pendurar o papel. `IDatabase` pede um método só.
    db: { executeSql: (texto, valores) => pool.query(texto, valores) },
    schema: SCHEMA_DA_FILA,
    // Ver o bloco de cima: o schema vem do passo de superusuário, as tabelas são
    // da biblioteca.
    createSchema: false,
    migrate: true,
    // A manutenção (arquivar job concluído, reciclar partição) roda no próprio
    // processo. Desligá-la exigiria um segundo processo que ninguém agendaria, e
    // `pgboss.job` cresceria para sempre — dívida que só aparece quando o disco
    // acaba.
    supervise: true,
    // O agendador que transforma `schedule()` em job. Sem ele o catálogo seria
    // uma lista de intenções.
    schedule: true,
  })

  return {
    boss,
    encerrar: async () => {
      await boss.stop({ graceful: true })
      await pool.end()
    },
  }
}

/**
 * O que o job devolve — uma linha por empresa, para o log do runner.
 *
 * Devolver TEXTO e não número é decisão: o runner não sabe o que cada job faz, e
 * um `{ processados: 12 }` genérico obrigaria cada job a caber num vocabulário
 * comum que não existe. Quem sabe descrever a própria rodada é o job.
 */
export type ResumoDaRodada = {
  /** Uma linha por unidade de trabalho — no giro, uma por empresa. */
  readonly linhas: readonly string[]
  /** O resumo de uma linha só, que vai para o `console` e para o resultado do job. */
  readonly veredicto: string
}

/**
 * Um job agendado. É a entrada do catálogo — ver `src/jobs/catalogo.ts`.
 *
 * `executar` recebe o POOL, não um cliente: quem abre transação por empresa é o
 * próprio job, porque uma transação para o grupo inteiro exigiria redeclarar o
 * GUC no meio de uma escrita — e o ponto único (`comEmpresa`) declara UMA empresa
 * por transação, de propósito.
 */
export type JobAgendado = {
  /** Nome da fila. Prefixo por assunto (`estoque:`) para a lista continuar legível. */
  readonly fila: string
  /** Periodicidade, em cron de 5 campos. Lida no fuso de `FUSO`. */
  readonly cron: string
  /** Uma frase dizendo o que ele faz — vai para o log de partida do runner. */
  readonly descricao: string
  readonly executar: (pool: Pool) => Promise<ResumoDaRodada>
}

/**
 * Cria as filas do catálogo, registra os trabalhadores e agenda o cron.
 *
 * **`policy: 'singleton'`** é a opção que importa, e ela não é preferência: o
 * índice `job_i2` do `pg-boss` é `UNIQUE (name, singleton_key) WHERE state =
 * 'active'` para essa política, ou seja, **no máximo um job ATIVO por fila**. Sem
 * ela, um recálculo que demorasse mais que o intervalo do cron acumularia rodadas
 * concorrentes sobre as mesmas linhas — todas gravando o mesmo número, mas
 * disputando lock e alongando umas às outras até a fila nunca esvaziar.
 *
 * **Retry com backoff, e ele é seguro porque a conta é IDEMPOTENTE:** o recálculo
 * do giro é uma função do estado do banco, não um incremento. Rodar duas vezes
 * grava o mesmo mínimo. Job cuja repetição não fosse inócua não poderia entrar
 * neste catálogo sem dizer como se protege — e é por isso que a nota está aqui, e
 * não escondida na opção.
 */
export async function registrarJobs(
  boss: PgBoss,
  pool: Pool,
  catalogo: readonly JobAgendado[],
): Promise<void> {
  for (const job of catalogo) {
    await boss.createQueue(job.fila, {
      policy: 'singleton',
      // Duas tentativas depois da primeira, com espera crescente. Queda de
      // conexão no meio da madrugada não deveria custar um dia de mínimo velho.
      retryLimit: 2,
      retryDelay: 60,
      retryBackoff: true,
      // Teto de duração. Job pendurado além disto é considerado morto e volta
      // para a fila — sem ele, um processo que morra sem soltar a linha deixaria
      // a fila `singleton` travada para sempre.
      expireInSeconds: 30 * 60,
      // O histórico de rodadas é o que responde "quando isto rodou pela última
      // vez, e deu o quê". Uma semana cobre a pergunta sem virar tabela grande.
      retentionSeconds: 7 * 24 * 60 * 60,
    })

    await boss.work(job.fila, async () => {
      const resumo = await job.executar(pool)
      for (const linha of resumo.linhas) console.log(`  · ${linha}`)
      console.log(`✓ ${job.fila}: ${resumo.veredicto}`)
      // O retorno vira o `output` do job no banco: a pergunta "o que a rodada de
      // terça fez?" se responde por `SELECT`, não por log que já rolou da tela.
      return { veredicto: resumo.veredicto, linhas: resumo.linhas }
    })

    // `key` fixa a identidade do agendamento: reagendar com o mesmo nome
    // SUBSTITUI, em vez de criar um segundo cron para a mesma fila. Sem ela, cada
    // partida do runner poderia empilhar mais um.
    await boss.schedule(job.fila, job.cron, null, { tz: FUSO, key: job.fila })
  }
}
