/**
 * Postgres real, de verdade, por Testcontainers — e com as IDENTIDADES certas.
 *
 * Metade do RLS não é código: é quem conecta. Um teste de isolamento rodando como
 * superusuário, ou como dono das tabelas sem `FORCE`, passa contra um banco sem
 * trava nenhuma. Então este arquivo monta os três papéis separados:
 *
 *   superusuário do container → só o bootstrap (cria o dono, não-superusuário)
 *   `cabinet_owner`           → aplica as migrações, semeia o cenário
 *   `cabinet_runtime`         → membro de `cabinet_app`; é ele quem os testes usam
 *
 * E monta também a SABOTAGEM, que é o que torna a bateria falsificável. Ver
 * `scripts/prova-negativa.mjs`.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { Client, Pool, type PoolClient } from 'pg'
import { criarCredencial } from '../../src/core/auth/credencial.ts'
import { protegerSenha } from '../../src/core/auth/senha.ts'
import { DIRETORIO_CONTROLE, migrar } from '../../src/core/db/migrar.ts'
import { garantirUsuarioRuntime } from '../../src/core/db/runtime.ts'
import { comEmpresa } from '../../src/core/tenancy/contexto.ts'
import { criarRoteador, type Roteador } from '../../src/core/tenancy/roteador.ts'
import { TABELAS_POR_EMPRESA } from '../../src/core/tenancy/tabelas.ts'

/**
 * `postgres:17-alpine` em todo dia normal. A variável existe para UM uso:
 * `deploy/provar-restauracao-com-a-suite.sh` aponta a suíte para uma imagem cujo
 * `PGDATA` saiu de um `pg_restore` do backup, e o veredicto de que o banco
 * voltou inteiro passa a ser a bateria toda, não uma contagem de linhas.
 *
 * `migrar()` continua rodando por cima: o dump traz `schema_migrations`, então
 * ele confere os sha256 e não reaplica nada — o que também prova que o banco
 * restaurado é reconhecido como em dia pelo próximo deploy.
 */
const IMAGEM = process.env.CABINET_IMAGEM_PG ?? 'postgres:17-alpine'
const SENHA_DONO = 'cabinet_owner'
const USUARIO_RUNTIME = 'cabinet_runtime'
const SENHA_RUNTIME = 'cabinet_runtime'

/**
 * O banco de CONTROLE do cenário — credencial, sessão e o registry que diz onde
 * mora o banco de produto desta única organização.
 */
const BASE_DE_CONTROLE = 'cabinet_controle'
const USUARIO_DE_CONTROLE = 'cabinet_controle_runtime'
const SENHA_DE_CONTROLE = 'cabinet_controle_runtime'

/** Nomes das variáveis de ambiente com as senhas — o registry guarda o NOME. */
const SENHA_ENV = 'CABINET_SENHA_ORG_TESTE'
const SENHA_ENV_DONO = 'CABINET_SENHA_DONO_TESTE'

/** Login membro de `cabinet_owner`, só para o modo `sem-force`. Ver `criarSabotador`. */
const USUARIO_SABOTADOR = 'cabinet_runtime_dono'

/**
 * Cada modo desliga UMA das pernas do tripé descrito em
 * `migrations/0002_rls_multiempresa.sql`. Nenhum deles mexe nos testes — é o
 * banco que muda, e os testes têm de perceber.
 */
export type Sabotagem =
  | 'nenhuma'
  /** Perna 3: política fora. `DISABLE ROW LEVEL SECURITY` em toda tabela por empresa. */
  | 'rls-off'
  /**
   * Pernas 1 e 2 juntas, que é como a armadilha aparece na vida real: a aplicação
   * conecta como DONO do schema e as tabelas estão só com `ENABLE`, sem `FORCE`.
   * Toda política continua ali, listável no catálogo, e não recorta nada.
   */
  | 'sem-force'

export function sabotagemDoAmbiente(): Sabotagem {
  const valor = process.env.CABINET_SABOTAGEM ?? 'nenhuma'
  if (valor !== 'nenhuma' && valor !== 'rls-off' && valor !== 'sem-force') {
    throw new Error(`CABINET_SABOTAGEM desconhecida: ${valor}`)
  }
  return valor
}

export type Cenario = {
  /** Empresa A. */
  abacaxi: string
  /** Empresa B. */
  uva: string
  funcionario: string
  codigoAbacaxi: string
  codigoUva: string
  produtoAbacaxi: string
  produtoUva: string
  varianteAbacaxi: string
  varianteUva: string
  /** Cadastro de parceiro vinculado SÓ à abacaxi. */
  parceiroAbacaxi: string
  /** Cadastro de parceiro vinculado SÓ à uva. */
  parceiroUva: string
  /**
   * O depósito `PRINCIPAL` de cada empresa (`0030`).
   *
   * A migração cria um para cada empresa que JÁ existe, e as do cenário nascem
   * depois dela — então quem os cria é o seed, pelo mesmo caminho que o handler
   * usa no primeiro movimento. Semear aqui é o que permite provar o recorte do
   * depósito e do saldo sem depender de nenhuma rota.
   */
  depositoAbacaxi: string
  depositoUva: string
  /**
   * O serviço de CADA empresa (`0034`, corrigida pela `0075`).
   *
   * Eram um só, compartilhado pelo grupo, enquanto o cadastro era da organização
   * — a `0075` o pôs por empresa, com o preço dentro. Dois de propósito, e com o
   * MESMO `code`: a única é `(tenant_id, code)`, então duas empresas do grupo
   * cobrando "Instalação" com o mesmo código é caso legítimo, e é o que prova
   * que a unicidade não atravessa.
   */
  servicoAbacaxi: string
  servicoUva: string
  /** O financeiro de cada empresa (`0070`/`0071`) — apoio, título, parcelas. */
  financeiroAbacaxi: FinanceiroSemeado
  financeiroUva: FinanceiroSemeado
}

/**
 * O que cada empresa precisa ter para o financeiro existir: os cadastros de
 * apoio, uma condição 30/60/90 e um título a receber já parcelado.
 *
 * Semeado nas DUAS de propósito. O caso positivo de todo teste de isolamento é
 * "cada uma vê o que é dela" — e ele só prova alguma coisa se as duas tiverem o
 * seu. Com uma só, um recorte quebrado devolveria a lista da outra e passaria.
 */
export type FinanceiroSemeado = {
  tipoDocumento: string
  modo: string
  /** Modo de USO INTERNO — não serve para quitar (`usable_in_settlement = false`). */
  modoInterno: string
  /** Conta sintética (raiz da árvore). */
  contaPai: string
  /** Conta analítica, filha da raiz — é a que recebe lançamento. */
  conta: string
  centroDeCusto: string
  /** Condição 30/60/90, três linhas de 1/3 cada. */
  condicao: string
  /** Um título a receber de R$ 1.000,00, já com as 3 parcelas. */
  titulo: string
  parcelas: string[]
}

/**
 * A operação fiscal (`catalog_lookups`, kind `OPERACAO_FISCAL`) e a regra de
 * cada empresa (`tax_rules`, `0073`).
 *
 * **Fora do cenário base de propósito, e a razão é uma regressão medida.**
 * `tax_rules.operation_id` aponta para `catalog_lookups`, então semear a regra
 * obriga a semear um lookup — e `tests/lookups.test.ts` conta TODAS as linhas da
 * tabela (`total` de `/api/catalog-lookups` sem filtro). Com isto no cenário
 * base, dois casos de lá reprovavam esperando 4 e recebendo 5, sem nada de
 * errado com eles. Quem precisa do fiscal chama `semearFiscal` no seu próprio
 * `beforeAll`; quem não precisa não paga por ele.
 *
 * O par existe pelo mesmo motivo do preço do serviço: a operação é da
 * ORGANIZAÇÃO e é compartilhada de propósito, a regra é da EMPRESA e não pode
 * atravessar. É o que permite provar as duas metades numa consulta só.
 *
 * **As alíquotas são de MENTIRA e é importante que sejam.** Nenhuma regra fiscal
 * validada entra em lugar nenhum deste repositório enquanto não houver contador
 * (pergunta #5 do hub). Aqui os números existem para o recorte ter o que
 * recortar, e são propositalmente redondos e distintos entre as empresas —
 * 18% × 12% — para que uma linha vazando apareça pelo VALOR, e não só pela
 * contagem.
 */
export type CenarioFiscal = {
  operacaoFiscal: string
  regraAbacaxi: string
  regraUva: string
}

export type Banco = {
  container: StartedPostgreSqlContainer
  /** Pool com a identidade que a aplicação usaria. É o que os testes exercitam. */
  runtime: Pool
  /** Pool do banco de CONTROLE, com a identidade da aplicação. */
  controle: Pool
  /** Pool do dono do controle. Só para semear credencial e registry. */
  donoDoControle: Pool
  /**
   * O que `construirServidor` recebe. Roteia a única organização do cenário para
   * o banco de produto acima — pelo registry de verdade, com a senha vindo do
   * ambiente, como em produção.
   */
  roteador: Roteador
  /** A organização deste cenário, a mesma linha que existe nos dois bancos. */
  organizacaoId: string
  /** A mesma URL do pool acima — o teste do pool reciclado precisa abrir o seu. */
  urlRuntime: string
  /** Pool do dono do schema. Só para semear e para sabotar. */
  dono: Pool
  /** A URL do dono. O teste do papel de runtime precisa dela para reexecutar `garantirUsuarioRuntime`. */
  urlDono: string
  cenario: Cenario
  sabotagem: Sabotagem
  encerrar: () => Promise<void>
}

export async function subirBanco(sabotagem: Sabotagem = sabotagemDoAmbiente()): Promise<Banco> {
  return subirBancoComMigracoes(sabotagem)
}

/** Banco migrado até uma versão, para provar upgrades sobre dados preexistentes. */
export async function subirBancoAte(
  ateVersao: string,
  sabotagem: Sabotagem = 'nenhuma',
): Promise<Banco> {
  return subirBancoComMigracoes(sabotagem, ateVersao)
}

async function subirBancoComMigracoes(sabotagem: Sabotagem, ateVersao?: string): Promise<Banco> {
  // Quem pede uma versão INTERMEDIÁRIA está medindo o caminho da migração — o
  // upgrade acontecendo por cima de dados que já existiam. Esse teste não pode
  // partir de um banco restaurado do backup: lá o schema é o de HOJE, e pedir a
  // `0053` devolveria a `employee_company` com `role_id` onde o cenário daquela
  // versão escreve `role`. Medido em 25/08/2026, e o erro
  // (`column "role" does not exist`) não fala de imagem nenhuma.
  const imagem = ateVersao === undefined ? IMAGEM : 'postgres:17-alpine'
  const container = await new PostgreSqlContainer(imagem).start()
  const host = container.getHost()
  const porta = container.getMappedPort(5432)
  const base = container.getDatabase()

  await comoSuperusuario(container.getConnectionUri())

  const urlDono = `postgres://cabinet_owner:${SENHA_DONO}@${host}:${porta}/${base}`
  await migrar(urlDono, ateVersao)
  await garantirUsuarioRuntime(urlDono, USUARIO_RUNTIME, SENHA_RUNTIME)

  const dono = new Pool({ connectionString: urlDono })
  await aplicarSabotagem(dono, sabotagem)

  // Em `sem-force` a aplicação passa a conectar com a identidade do DONO — é
  // exatamente a armadilha que o modo reproduz, e nada além do usuário muda.
  if (sabotagem === 'sem-force') await criarSabotador(container.getConnectionUri())
  const usuarioDaAplicacao = sabotagem === 'sem-force' ? USUARIO_SABOTADOR : USUARIO_RUNTIME
  const senhaDaAplicacao = sabotagem === 'sem-force' ? USUARIO_SABOTADOR : SENHA_RUNTIME

  const urlRuntime = `postgres://${usuarioDaAplicacao}:${senhaDaAplicacao}@${host}:${porta}/${base}`
  const runtime = new Pool({ connectionString: urlRuntime })

  // Duas perguntas sobre a VERSÃO, e não uma: quem migra até uma versão
  // intermediária está medindo o upgrade acontecendo por cima de dados que já
  // existiam, e o schema daquele instante é diferente do de hoje em mais de um
  // lugar. `0054` trocou o texto solto do papel por `role_id`; `0088` tirou a
  // senha do banco do produto. Semear com o schema de hoje contra o banco de
  // ontem falha no INSERT, e a mensagem (`password_hash ... not-null`) não fala
  // de versão nenhuma.
  const cenario = await semear(dono, {
    usaRoleId: ateVersao === undefined || ateVersao >= '0054',
    senhaNoProduto: ateVersao !== undefined && ateVersao < '0088',
  })

  // ---------------------------------------------------- o banco de controle --
  //
  // Ele existe em TODA bateria, e não só na de isolamento entre organizações:
  // desde o roteador, `construirServidor` não recebe mais um pool, recebe o
  // ponto único que transforma organização em conexão. Um apoio de teste que
  // montasse o servidor de outro jeito mediria um caminho que a produção não tem.
  await comoSuperusuario(
    container.getConnectionUri(),
    `CREATE DATABASE ${BASE_DE_CONTROLE} OWNER cabinet_owner`,
  )
  const urlDonoControle = `postgres://cabinet_owner:${SENHA_DONO}@${host}:${porta}/${BASE_DE_CONTROLE}`
  await migrar(urlDonoControle, undefined, DIRETORIO_CONTROLE)
  await garantirUsuarioRuntime(
    urlDonoControle,
    USUARIO_DE_CONTROLE,
    SENHA_DE_CONTROLE,
    'cabinet_controle',
  )

  const donoDoControle = new Pool({ connectionString: urlDonoControle })
  const { rows } = await dono.query<{ id: string }>('SELECT id FROM organizations')
  const organizacaoId = rows[0]?.id
  if (organizacaoId === undefined) throw new Error('o banco de produto nasceu sem organização')

  // A senha vai pelo AMBIENTE, com o registry guardando só o NOME da variável —
  // o mesmo caminho da produção. Injetá-la por parâmetro mediria código que não
  // existe.
  process.env[SENHA_ENV] = senhaDaAplicacao
  process.env[SENHA_ENV_DONO] = SENHA_DONO

  await donoDoControle.query('INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3)', [
    organizacaoId,
    'TESTE',
    'Organização de teste',
  ])
  await donoDoControle.query(
    `INSERT INTO org_databases
       (organization_id, host, port, database, username, password_env,
        owner_username, owner_password_env)
     VALUES ($1, $2, $3, $4, $5, $6, 'cabinet_owner', $7)`,
    [organizacaoId, host, porta, base, usuarioDaAplicacao, SENHA_ENV, SENHA_ENV_DONO],
  )

  const controle = new Pool({
    connectionString: `postgres://${USUARIO_DE_CONTROLE}:${SENHA_DE_CONTROLE}@${host}:${porta}/${BASE_DE_CONTROLE}`,
  })
  const roteador = criarRoteador(controle)

  return {
    container,
    runtime,
    urlRuntime,
    dono,
    urlDono,
    controle,
    donoDoControle,
    roteador,
    organizacaoId,
    cenario,
    sabotagem,
    encerrar: async () => {
      await runtime.end()
      await dono.end()
      // O roteador fecha o `controle` e todo pool de organização que ele abriu.
      await roteador.encerrar()
      await donoDoControle.end()
      delete process.env[SENHA_ENV]
      delete process.env[SENHA_ENV_DONO]
      await container.stop()
    },
  }
}

/**
 * O login membro de `cabinet_owner` que o modo `sem-force` usa.
 *
 * O registry recusa o mesmo usuário nos dois papéis
 * (`ck_org_databases_papeis_distintos`), e essa recusa é garantia real, não
 * estorvo do teste. A armadilha entra então por um papel que É dono por herança:
 * para o RLS, quem tem o papel do dono é tratado como dono, e `FORCE` deixa de
 * valer igual.
 */
async function criarSabotador(uri: string): Promise<void> {
  const cliente = new Client({ connectionString: uri })
  await cliente.connect()
  try {
    await cliente.query(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${USUARIO_SABOTADOR}') THEN
           CREATE ROLE ${USUARIO_SABOTADOR} LOGIN PASSWORD '${USUARIO_SABOTADOR}'
             NOSUPERUSER NOBYPASSRLS;
         END IF;
       END $$`,
    )
    await cliente.query(`GRANT cabinet_owner TO ${USUARIO_SABOTADOR}`)
  } finally {
    await cliente.end()
  }
}

async function comoSuperusuario(uri: string, sql?: string): Promise<void> {
  const comando =
    sql ??
    (await readFile(path.resolve(import.meta.dirname, '../../scripts/preparar-banco.sql'), 'utf8'))
  const cliente = new Client({ connectionString: uri })
  await cliente.connect()
  try {
    await cliente.query(comando)
  } finally {
    await cliente.end()
  }
}

async function aplicarSabotagem(dono: Pool, sabotagem: Sabotagem): Promise<void> {
  if (sabotagem === 'nenhuma') return
  for (const tabela of TABELAS_POR_EMPRESA) {
    if (sabotagem === 'rls-off') {
      await dono.query(`ALTER TABLE ${tabela} DISABLE ROW LEVEL SECURITY`)
    } else {
      await dono.query(`ALTER TABLE ${tabela} NO FORCE ROW LEVEL SECURITY`)
    }
  }
}

/**
 * Duas empresas, um funcionário nas duas, e o catálogo do GRUPO.
 *
 * Desde a migração `0005` produto e variante são da ORGANIZAÇÃO: os dois
 * produtos existem uma vez só e as duas empresas os enxergam. O que separa as
 * empresas é `product_tenant` — **preço diferente para a MESMA variante**, que é
 * o que a bateria usa para provar o recorte.
 *
 * A parte por empresa é semeada pelo DONO e ainda assim via `comEmpresa`: com
 * `FORCE` valendo, nem o dono escapa da política — o próprio seed é a primeira
 * prova de que `WITH CHECK` está no lugar.
 */
type VersaoDoSchema = {
  /** A `0054` trocou `employee_company.role` (texto) por `role_id` (FK). */
  usaRoleId: boolean
  /** Antes da `0088`, `employees.password_hash` existe e é `NOT NULL`. */
  senhaNoProduto: boolean
}

async function semear(
  dono: Pool,
  versao: VersaoDoSchema = { usaRoleId: true, senhaNoProduto: false },
): Promise<Cenario> {
  const sufixo = randomUUID().slice(0, 8)
  const { rows: orgs } = await dono.query<{ id: string }>('SELECT id FROM organizations')
  const organizacao = obrigatorio(orgs[0]?.id, 'organization')

  // `features` são os recursos CONTRATADOS pela empresa (não permissão de
  // usuário). Diferentes de propósito nas duas: é o que prova que o vínculo
  // devolve o conjunto da empresa certa, e que empresa sem nada devolve `[]`.
  const empresas = await dono.query<{ id: string }>(
    `INSERT INTO tenants (organization_id, code, name, cnpj, features) VALUES
       ($1, $2, 'Abacaxi Iluminação', '11111111000191', ARRAY['suppliers','professionals']),
       ($1, $3, 'Uva Iluminação',     '22222222000191', ARRAY[]::text[])
     RETURNING id`,
    [organizacao, `ABA-${sufixo}`, `UVA-${sufixo}`],
  )
  const abacaxi = obrigatorio(empresas.rows[0]?.id, 'tenant abacaxi')
  const uva = obrigatorio(empresas.rows[1]?.id, 'tenant uva')

  // Sem senha: a credencial mora no controle desde a `0088`, e esta pessoa nunca
  // entra — a bateria de isolamento não faz login. Quem precisa entrar nasce por
  // `semearPessoas`, que escreve nos dois bancos. A coluna só reaparece quando o
  // banco foi migrado até ANTES da `0088`, onde ela ainda é `NOT NULL`.
  const pessoa = versao.senhaNoProduto
    ? await dono.query<{ id: string }>(
        `INSERT INTO employees (email, name, password_hash)
         VALUES ($1, 'Operador de Teste', 'nao-e-hash-de-verdade') RETURNING id`,
        [`operador-${sufixo}@cabinet.test`],
      )
    : await dono.query<{ id: string }>(
        `INSERT INTO employees (email, name) VALUES ($1, 'Operador de Teste') RETURNING id`,
        [`operador-${sufixo}@cabinet.test`],
      )
  const funcionario = obrigatorio(pessoa.rows[0]?.id, 'employee')

  const codigoAbacaxi = `ABA-${sufixo}`
  const codigoUva = `UVA-${sufixo}`
  const [produtoAbacaxi, varianteAbacaxi] = await semearCatalogo(dono, codigoAbacaxi)
  const [produtoUva, varianteUva] = await semearCatalogo(dono, codigoUva)

  await vincularFuncionario(dono, abacaxi, funcionario, versao.usaRoleId)
  await vincularFuncionario(dono, uva, funcionario, versao.usaRoleId)

  // A MESMA variante precificada nas DUAS empresas, com valores diferentes — é o
  // par que prova o recorte agora que o catálogo deixou de ser separado. E a
  // `varianteAbacaxi`, precificada só numa: catálogo compartilhado não obriga
  // toda empresa a trabalhar com todo item.
  await precificar(dono, abacaxi, varianteAbacaxi, 49_900)
  await precificar(dono, abacaxi, varianteUva, 51_900)
  await precificar(dono, uva, varianteUva, 39_900)

  // Parceiro tem DOIS níveis: o cadastro é do grupo (sem RLS) e o vínculo é da
  // empresa (com RLS). Semear um de cada lado é o que permite provar as duas
  // metades: o cadastro é compartilhado de propósito, o vínculo não atravessa.
  const parceiroAbacaxi = await semearParceiro(dono, abacaxi, `Parceiro ABA ${sufixo}`)
  const parceiroUva = await semearParceiro(dono, uva, `Parceiro UVA ${sufixo}`)

  // O depósito e o saldo por depósito (`0030`). Nascem DEPOIS de `precificar`
  // de propósito: `stock_balances` espelha o `stock_qty` que a empresa já tem,
  // que é exatamente o que o backfill da migração faz para as empresas antigas.
  const depositoAbacaxi = await semearDeposito(dono, abacaxi)
  const depositoUva = await semearDeposito(dono, uva)

  // Serviço é POR EMPRESA desde a `0075`, com o preço dentro: a mesma instalação
  // sai por R$ 300 numa e R$ 450 na outra, e o código é o MESMO nas duas — é o
  // par que o recorte precisa, e ele só existe se a unicidade for por empresa.
  //
  // **A forma da tabela é DESCOBERTA, e não presumida**, porque `subirBancoAte`
  // existe: `migracao-papel-do-vinculo.test.ts` para na `0035` para provar a
  // `0054` sobre dados antigos, e ali `services` ainda é a da `0034` — do grupo,
  // com `name`/`unit` e sem `tenant_id`. Semear na forma nova naquele corte
  // derruba o banco no `beforeAll`, e o erro aponta o helper, nunca a migração.
  const porEmpresa = await servicoTemEmpresa(dono)
  const servicoAbacaxi = await semearServico(dono, abacaxi, `SRV-${sufixo}`, 30_000, porEmpresa)
  const servicoUva = porEmpresa
    ? await semearServico(dono, uva, `SRV-${sufixo}`, 45_000, porEmpresa)
    : servicoAbacaxi

  // O financeiro de cada empresa. Depois dos parceiros, porque o título aponta
  // para um deles — e cada empresa cobra o SEU parceiro, que é o par que permite
  // provar que o título não atravessa nem pela FK.
  //
  // **O FISCAL não entra aqui**, e a diferença entre os dois é o que este
  // arquivo ensina: semear a regra fiscal no cenário BASE acrescentava um
  // `catalog_lookups` que `lookups.test.ts` não pediu, e ele contava 5 onde
  // esperava 4 — a falha apontava o teste inocente. Quem precisa do fiscal chama
  // `semearFiscal` no próprio `beforeAll`; ver `CenarioFiscal`.
  const financeiroAbacaxi = await semearFinanceiro(dono, abacaxi, parceiroAbacaxi, sufixo)
  const financeiroUva = await semearFinanceiro(dono, uva, parceiroUva, sufixo)

  return {
    parceiroAbacaxi,
    parceiroUva,
    depositoAbacaxi,
    depositoUva,
    servicoAbacaxi,
    servicoUva,
    financeiroAbacaxi,
    financeiroUva,
    abacaxi,
    uva,
    funcionario,
    codigoAbacaxi,
    codigoUva,
    produtoAbacaxi,
    produtoUva,
    varianteAbacaxi,
    varianteUva,
  }
}

/**
 * O `PRINCIPAL` da empresa, mais o saldo por depósito das variantes que ela já
 * precificou.
 *
 * Dentro de `comEmpresa` porque `FORCE` vale para o dono também: sem o GUC
 * declarado, o `WITH CHECK` recusaria o INSERT — e é essa recusa que a migração
 * contorna com `NO FORCE` explícito, por rodar sem empresa nenhuma.
 */
async function semearDeposito(dono: Pool, empresa: string): Promise<string> {
  return comEmpresa(dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO stock_locations (tenant_id, code, name, is_default)
       VALUES ($1, 'PRINCIPAL', 'Depósito Principal', true) RETURNING id`,
      [empresa],
    )
    const id = obrigatorio(rows[0]?.id, 'stock_location')
    // **`WHERE tenant_id` EXPLÍCITO, e é o único lugar do repositório onde ele
    // é obrigatório.** Em todo o resto quem recorta é a política — mas este
    // código roda TAMBÉM sob sabotagem, e lá não há política nenhuma. Sem o
    // filtro, o `SELECT` enxerga o `product_tenant` das duas empresas e tenta
    // pendurar o saldo de uma no depósito da outra: a FK composta recusa (que é
    // ela funcionando), o `beforeAll` estoura, e a bateria inteira fica SKIPPED.
    //
    // O estrago não é o seed quebrado: é a prova negativa passar a contar ZERO
    // asserção derrubada e o script culpar a cobertura por um defeito de
    // semeadura. MEDIDO em 2026-08-22 — `rls-off` e `sem-force` reportaram 0 de
    // 46 casos até esta linha entrar.
    await cliente.query(
      `INSERT INTO stock_balances (tenant_id, location_id, variant_id, qty)
       SELECT tenant_id, $1, variant_id, stock_qty FROM product_tenant
        WHERE tenant_id = $2`,
      [id, empresa],
    )
    return id
  })
}

/**
 * O serviço de UMA empresa, com o preço e o percentual do eletricista dentro.
 *
 * Roda DENTRO de `comEmpresa` desde a `0075`: a tabela ganhou `tenant_id`, `FORCE
 * ROW LEVEL SECURITY` vale para o dono, e sem o GUC declarado o `WITH CHECK`
 * recusaria o `INSERT`. Enquanto o cadastro era da organização, este mesmo insert
 * rodava fora — a troca é o aviso de que a tabela mudou de natureza.
 */
async function semearServico(
  dono: Pool,
  empresa: string,
  codigo: string,
  centavos: number,
  porEmpresa: boolean,
): Promise<string> {
  // A forma da `0034`: cadastro do GRUPO, sem `tenant_id` e sem RLS, com o preço
  // na extinta `service_tenant`. Só alcançável por `subirBancoAte` — ver o
  // comentário na chamada. Roda FORA de `comEmpresa` porque não há empresa a
  // declarar, e o preço nem é semeado: nenhum teste de corte parcial o lê.
  if (!porEmpresa) {
    const { rows } = await dono.query<{ id: string }>(
      `INSERT INTO services (code, name, unit) VALUES ($1, 'Instalação', 'HORA') RETURNING id`,
      [codigo],
    )
    return obrigatorio(rows[0]?.id, 'service')
  }
  return await comEmpresa(dono, empresa, async (cliente) => {
    const { rows } = await cliente.query<{ id: string }>(
      `INSERT INTO services (tenant_id, code, description, price_cents, electrician_percent)
       VALUES ($1, $2, 'Instalação', $3, 100000) RETURNING id`,
      [empresa, codigo, centavos],
    )
    return obrigatorio(rows[0]?.id, 'service')
  })
}

/** A `services` deste banco já é a da `0075` (por empresa) ou ainda a da `0034`? */
async function servicoTemEmpresa(dono: Pool): Promise<boolean> {
  const { rowCount } = await dono.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'services' AND column_name = 'tenant_id'`,
  )
  return rowCount === 1
}

/**
/**
 * O cenário do financeiro — e a razão de ele saber NÃO existir.
 *
 * `subirBancoAte` aplica um PREFIXO das migrações: `migracao-papel-do-vinculo`
 * sobe até a `0035` para provar que a `0054` converte o vínculo antigo. Nesse
 * banco `financial_titles` não existe, e semear aqui derrubaria o `beforeAll`
 * daquele teste com `42P01` — o `semear` é um só para toda a bateria.
 *
 * A guarda é por CATÁLOGO (`to_regclass`) e não por comparação de número de
 * versão de propósito: o número muda a cada rebase que renumera a migração (esta
 * já foi `0037`, `0048`, `0063` e agora `0070`), e um gate escrito como `>= '0070'` fica
 * calado e errado no dia seguinte. A pergunta que interessa é "a tabela está
 * aí?", e é essa que o Postgres responde.
 *
 * Sem financeiro, os campos voltam VAZIOS em vez de o tipo virar opcional: os
 * 56 usos em `financeiro.test.ts` e `isolamento.test.ts` sobem o banco COMPLETO,
 * e torná-los anuláveis pagaria em toda a bateria por um caso que nenhum deles
 * alcança.
 */
const SEM_FINANCEIRO: FinanceiroSemeado = {
  tipoDocumento: '',
  modo: '',
  modoInterno: '',
  contaPai: '',
  conta: '',
  centroDeCusto: '',
  condicao: '',
  titulo: '',
  parcelas: [],
}

async function semearFinanceiro(
  dono: Pool,
  empresa: string,
  parceiro: string,
  sufixo: string,
): Promise<FinanceiroSemeado> {
  const { rows } = await dono.query<{ existe: string | null }>(
    `SELECT to_regclass('public.financial_titles')::text AS existe`,
  )
  if (rows[0]?.existe == null) return SEM_FINANCEIRO

  return comEmpresa(dono, empresa, async (cliente) => {
    const um = async (sql: string, valores: unknown[], nome: string): Promise<string> => {
      const { rows } = await cliente.query<{ id: string }>(sql, valores)
      return obrigatorio(rows[0]?.id, nome)
    }

    const tipoDocumento = await um(
      `INSERT INTO document_types (tenant_id, code, name)
       VALUES ($1, $2, 'Duplicata') RETURNING id`,
      [empresa, `DUP-${sufixo}`],
      'document_type',
    )

    const modo = await um(
      `INSERT INTO payment_modes (tenant_id, code, name, term_days)
       VALUES ($1, $2, 'Boleto', 1) RETURNING id`,
      [empresa, `BOL-${sufixo}`],
      'payment_mode',
    )

    // O pseudo-modo do legado (códigos 1000/1001), aqui como COLUNA: existe, está
    // ativo, e mesmo assim não quita.
    const modoInterno = await um(
      `INSERT INTO payment_modes (tenant_id, code, name, usable_in_settlement)
       VALUES ($1, $2, 'Acerto interno', false) RETURNING id`,
      [empresa, `INT-${sufixo}`],
      'payment_mode interno',
    )

    // Dois degraus da árvore: a sintética que só totaliza e a analítica que
    // recebe lançamento.
    const contaPai = await um(
      `INSERT INTO chart_of_accounts (tenant_id, code, name, kind, nature)
       VALUES ($1, $2, 'Receitas', 'synthetic', 'credit') RETURNING id`,
      [empresa, `1-${sufixo}`],
      'chart_of_accounts pai',
    )
    const conta = await um(
      `INSERT INTO chart_of_accounts (tenant_id, parent_id, code, name, nature, in_dre)
       VALUES ($1, $2, $3, 'Venda de mercadoria', 'credit', true) RETURNING id`,
      [empresa, contaPai, `1.1-${sufixo}`],
      'chart_of_accounts filha',
    )

    // `cost_centers` é da `0058` e não tem `code`: a identidade visível dela é o
    // `name`, e é ele que leva o sufixo que separa uma empresa da outra.
    const centroDeCusto = await um(
      `INSERT INTO cost_centers (tenant_id, name)
       VALUES ($1, $2) RETURNING id`,
      [empresa, `Loja ${sufixo}`],
      'cost_center',
    )

    // 30/60/90 em três terços. Os percentuais somam exatamente 1000000 — e a
    // soma dos valores NÃO fecha por divisão, que é o caso interessante: o resto
    // vai na última parcela.
    const condicao = await um(
      `INSERT INTO payment_terms (tenant_id, name)
       VALUES ($1, $2) RETURNING id`,
      [empresa, `30/60/90 ${sufixo}`],
      'payment_term',
    )
    // As colunas são as da `0048` (`payment_term_id`, `number`,
    // `days_after_issue`) — a tabela é dela, não deste trilho. Ver a nota na
    // `0070`.
    await cliente.query(
      `INSERT INTO payment_term_installments
         (tenant_id, payment_term_id, number, days_after_issue, percent)
       VALUES ($1, $2, 1, 30, 333333), ($1, $2, 2, 60, 333333), ($1, $2, 3, 90, 333334)`,
      [empresa, condicao],
    )

    const titulo = await um(
      `INSERT INTO financial_titles
         (tenant_id, direction, number, partner_id, partner_name, document_type_id,
          chart_account_id, cost_center_id, payment_term_id, issued_at, total_cents)
       VALUES ($1, 'receivable', nextval('financial_receivable_number_seq'), $2,
               'Cliente de Teste', $3, $4, $5, $6, DATE '2026-08-01', 100000)
       RETURNING id`,
      [empresa, parceiro, tipoDocumento, conta, centroDeCusto, condicao],
      'financial_title',
    )

    const { rows: parcelas } = await cliente.query<{ id: string }>(
      `INSERT INTO financial_installments
         (tenant_id, title_id, sequence, due_date, amount_cents, payment_mode_id)
       VALUES ($1, $2, 1, DATE '2026-08-31', 33333, $3),
              ($1, $2, 2, DATE '2026-09-30', 33333, $3),
              ($1, $2, 3, DATE '2026-10-30', 33334, $3)
       RETURNING id`,
      [empresa, titulo, modo],
    )

    // Uma baixa PARCIAL na primeira parcela. Existe para o recorte de
    // `financial_settlements` ter caso positivo — e parcial porque uma baixa
    // integral deixaria `settled_cents == amount_cents` e o `status` gerado
    // esconderia a diferença entre "quitada" e "sem baixa nenhuma".
    const primeira = obrigatorio(parcelas[0]?.id, 'parcela 1')
    await cliente.query(`UPDATE financial_installments SET settled_cents = 10000 WHERE id = $1`, [
      primeira,
    ])
    await cliente.query(
      `INSERT INTO financial_settlements
         (tenant_id, installment_id, settled_on, amount_cents, payment_mode_id)
       VALUES ($1, $2, DATE '2026-08-20', 10000, $3)`,
      [empresa, primeira, modo],
    )

    return {
      tipoDocumento,
      modo,
      modoInterno,
      contaPai,
      conta,
      centroDeCusto,
      condicao,
      titulo,
      parcelas: parcelas.map((linha) => linha.id),
    }
  })
}

/**
 * O CFOP, a operação e uma regra fiscal por empresa. Chamado pelo teste que
 * precisa, nunca pelo cenário base — ver `CenarioFiscal` para a regressão que
 * essa separação evita.
 *
 * O CFOP entra com `ON CONFLICT DO NOTHING` porque é tabela NACIONAL sem
 * `tenant_id`: dois cenários no mesmo container disputariam a mesma chave, e
 * "5102" já existir não é erro — é o ponto da tabela.
 *
 * **As alíquotas são de MENTIRA e é importante que sejam.** Nenhuma regra fiscal
 * validada entra em lugar nenhum deste repositório enquanto não houver contador
 * (pergunta #5 do hub). Aqui os números existem para o recorte ter o que
 * recortar, e são propositalmente redondos e distintos entre as empresas — 18% ×
 * 12% — para que uma linha vazando apareça pelo VALOR, e não só pela contagem.
 */
export async function semearFiscal(
  dono: Pool,
  abacaxi: string,
  uva: string,
): Promise<CenarioFiscal> {
  await dono.query(
    `INSERT INTO cfop (code, description, direction, scope)
     VALUES ('5102', 'Venda de mercadoria adquirida de terceiros', 'out', 'internal')
     ON CONFLICT (code) DO NOTHING`,
  )

  const { rows: operacoes } = await dono.query<{ id: string }>(
    `INSERT INTO catalog_lookups (kind, code, name)
     VALUES ('OPERACAO_FISCAL', $1, 'Venda')
     RETURNING id`,
    [`VENDA-${abacaxi.slice(0, 8)}`],
  )
  const operacaoFiscal = obrigatorio(operacoes[0]?.id, 'operacao fiscal')

  // 18% para a abacaxi, 12% para a uva — na escala de 4 casas da casa.
  const semear = async (empresa: string, icmsRate: number) =>
    comEmpresa(dono, empresa, async (cliente) => {
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO tax_rules
           (tenant_id, ncm, operation_id, cfop, final_consumer, uf, icms_rate, valid_from)
         VALUES ($1, '94051000', $2, '5102', true, 'SP', $3, DATE '2026-01-01')
         RETURNING id`,
        [empresa, operacaoFiscal, icmsRate],
      )
      return obrigatorio(rows[0]?.id, 'tax_rule')
    })

  return {
    operacaoFiscal,
    regraAbacaxi: await semear(abacaxi, 180_000),
    regraUva: await semear(uva, 120_000),
  }
}

async function semearParceiro(dono: Pool, empresa: string, nome: string): Promise<string> {
  const { rows } = await dono.query<{ id: string }>(
    `INSERT INTO partners (legal_name, is_supplier) VALUES ($1, true) RETURNING id`,
    [nome],
  )
  const id = obrigatorio(rows[0]?.id, 'partner')
  await comEmpresa(dono, empresa, async (cliente) => {
    await cliente.query(
      'INSERT INTO partner_tenant (tenant_id, partner_id, code) VALUES ($1, $2, $3)',
      [empresa, id, nome.slice(0, 20)],
    )
  })
  return id
}

/**
 * Produto e variante no nível da ORGANIZAÇÃO — fora de qualquer `comEmpresa`,
 * porque não há empresa a declarar. Se um dia voltarem a ter `tenant_id`, este
 * INSERT quebra na hora, que é o aviso certo.
 */
async function semearCatalogo(
  dono: Pool,
  codigo: string,
): Promise<[produto: string, variante: string]> {
  const produto = await dono.query<{ id: string }>(
    'INSERT INTO products (code, description) VALUES ($1, $2) RETURNING id',
    [codigo, `Pendente ${codigo}`],
  )
  const produtoId = obrigatorio(produto.rows[0]?.id, 'product')
  const variante = await dono.query<{ id: string }>(
    `INSERT INTO product_variants (product_id, finish, size)
     VALUES ($1, 'Preto Fosco', 'M') RETURNING id`,
    [produtoId],
  )
  return [produtoId, obrigatorio(variante.rows[0]?.id, 'product_variant')]
}

async function vincularFuncionario(
  dono: Pool,
  empresa: string,
  funcionario: string,
  usaRoleId: boolean,
): Promise<void> {
  await comEmpresa(dono, empresa, async (cliente) => {
    if (usaRoleId) {
      await vincular(cliente, empresa, funcionario, 'operator-full')
      return
    }
    await cliente.query(
      'INSERT INTO employee_company (tenant_id, employee_id, role) VALUES ($1, $2, $3)',
      [empresa, funcionario, 'operator-full'],
    )
  })
}

/** Cria o vínculo usando a identidade estável do papel, resolvida pelo seu slug. */
export async function vincular(
  cliente: PoolClient,
  empresa: string,
  employeeId: string,
  slug: string,
): Promise<void> {
  const resultado = await cliente.query(
    `INSERT INTO employee_company (tenant_id, employee_id, role_id)
     SELECT $1, $2, id FROM org_roles WHERE slug = $3`,
    [empresa, employeeId, slug],
  )
  if (resultado.rowCount !== 1) throw new Error(`papel não encontrado para vínculo: ${slug}`)
}

/** Preço, estoque e mínimo — o que de fato varia entre empresas do mesmo grupo. */
async function precificar(
  dono: Pool,
  empresa: string,
  variante: string,
  precoCents: number,
): Promise<void> {
  await comEmpresa(dono, empresa, async (cliente) => {
    await cliente.query(
      `INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock)
       VALUES ($1, $2, $3, 10, 2)`,
      [empresa, variante, precoCents],
    )
  })
}

function obrigatorio<T>(valor: T | undefined, nome: string): T {
  if (valor === undefined) throw new Error(`seed não devolveu ${nome}`)
  return valor
}

// --- pessoas com senha de verdade, só para os testes de HTTP ------------------

export type Pessoas = {
  senha: string
  /**
   * Vinculada às DUAS empresas, papel `admin`. É o operador do caminho feliz.
   *
   * `admin` e não `operator-full` porque as baterias de comportamento escrevem em
   * TODA família do contrato, `/api/employees` inclusive, e desde a autorização
   * por papel isso exige `admin`. Um caminho feliz que esbarra na política
   * mediria a política, não o comportamento — e é `tests/papeis.test.ts` que mede
   * a política, com uma pessoa por papel.
   */
  operador: { id: string; email: string }
  /** Cadastrada e sem vínculo nenhum — estado legítimo, não erro. */
  semVinculo: { id: string; email: string }
  /** `must_change_password`, para provar o 403 que não pode ser 401. */
  trocaSenha: { id: string; email: string }
}

/**
 * Hash argon2 custa ~50ms por senha, de propósito. Por isso isto não vive no
 * `semear` geral: a bateria de isolamento não precisa de senha nenhuma e não tem
 * por que pagar por ela.
 */
export async function semearPessoas(banco: Banco): Promise<Pessoas> {
  const senha = 'senha-de-teste-123'
  const hash = await protegerSenha(senha)
  const sufixo = randomUUID().slice(0, 8)

  // **Duas escritas, dois bancos** — é o que o cadastro de colaborador faz em
  // produção desde a `0088`, e semear diferente mediria um estado que a
  // aplicação não sabe produzir. A ficha aqui, sem senha; a credencial no
  // controle, com o MESMO id.
  const criar = async (rotulo: string, trocaSenha: boolean) => {
    const { rows } = await banco.dono.query<{ id: string; email: string }>(
      `INSERT INTO employees (email, name) VALUES ($1, $2) RETURNING id, email`,
      [`${rotulo}-${sufixo}@cabinet.test`, `Pessoa ${rotulo}`],
    )
    const pessoa = obrigatorio(rows[0], `employee ${rotulo}`)
    const { criada } = await criarCredencial(banco.donoDoControle, {
      employeeId: pessoa.id,
      organizationId: banco.organizacaoId,
      email: pessoa.email,
      passwordHash: hash,
      mustChangePassword: trocaSenha,
      active: true,
    })
    if (!criada) throw new Error(`credencial de ${rotulo} não nasceu`)
    return pessoa
  }

  const operador = await criar('operador', false)
  const semVinculo = await criar('sem-vinculo', false)
  const trocaSenha = await criar('troca-senha', true)

  for (const empresa of [banco.cenario.abacaxi, banco.cenario.uva]) {
    await comEmpresa(banco.dono, empresa, async (cliente) => {
      await vincular(cliente, empresa, operador.id, 'admin')
    })
  }
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await vincular(cliente, banco.cenario.abacaxi, trocaSenha.id, 'viewer')
  })

  return { senha, operador, semVinculo, trocaSenha }
}

/**
 * Pessoa que CONSEGUE entrar — ficha aqui, credencial no controle, mesmo id.
 *
 * As baterias que exercitam papel, permissão e vínculo criam gente a toda hora, e
 * desde a `0088` criar gente é escrever nos DOIS bancos. Este helper existe para
 * que nenhuma delas precise lembrar disso: um `INSERT INTO employees` solto
 * produziria pessoa sem credencial, o login recusaria com a mensagem genérica de
 * sempre, e o caso falharia acusando permissão onde o defeito é semeadura.
 */
export async function semearPessoaComSenha(
  banco: Banco,
  entrada: { email: string; nome: string; hash: string; trocaSenha?: boolean },
): Promise<{ id: string; email: string }> {
  const { rows } = await banco.dono.query<{ id: string; email: string }>(
    'INSERT INTO employees (email, name) VALUES ($1, $2) RETURNING id, email',
    [entrada.email, entrada.nome],
  )
  const pessoa = obrigatorio(rows[0], `employee ${entrada.email}`)
  const { criada } = await criarCredencial(banco.donoDoControle, {
    employeeId: pessoa.id,
    organizationId: banco.organizacaoId,
    email: pessoa.email,
    passwordHash: entrada.hash,
    mustChangePassword: entrada.trocaSenha ?? false,
    active: true,
  })
  if (!criada) throw new Error(`credencial de ${entrada.email} não nasceu`)
  return pessoa
}

/** O hash da credencial de uma pessoa já semeada — para clonar a mesma senha. */
export async function hashDaCredencial(banco: Banco, employeeId: string): Promise<string> {
  const { rows } = await banco.donoDoControle.query<{ password_hash: string }>(
    'SELECT password_hash FROM credentials WHERE employee_id = $1',
    [employeeId],
  )
  return obrigatorio(rows[0]?.password_hash, `credencial de ${employeeId}`)
}
