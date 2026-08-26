/**
 * A CONTA DE SONDA — o colaborador que o smoke de produção usa para entrar.
 *
 * Semeadura ADICIONAL, à parte da `semear-producao.ts`: aquela cria o começo do
 * mundo (organização, empresa, quem manda), esta cria uma conta que existe só
 * para provar que a porta abre. São dois assuntos e dois momentos — o começo do
 * mundo roda uma vez, na instalação; esta pode rodar de novo no dia em que a
 * senha da sonda for trocada.
 *
 * ## Por que não usar a conta do admin
 *
 * O smoke roda em cron, num runner do GitHub, com a senha num segredo do
 * repositório. Segredo de CI é lido por qualquer workflow que alguém consiga
 * mergear — pôr ali a credencial do administrador é entregar a instalação
 * inteira à primeira PR maliciosa. A conta de sonda é o contrário disso: só lê,
 * não tem poder nenhum, e some com um `DELETE` de uma linha.
 *
 * ## As três trancas
 *
 * 1. **O e-mail TEM de começar com `smoke@`.** Sem isso, este script seria uma
 *    forma de dar vínculo a qualquer e-mail — inclusive o do dono — e a marca no
 *    nome é o que deixa a conta reconhecível numa listagem de colaboradores.
 * 2. **O papel é `viewer`, fixo, sem variável de ambiente.** Papel que entra por
 *    `.env` é papel que sobe sem revisão. `viewer` toma 403 em toda escrita antes
 *    de encostar em tabela: é o que garante o "sem gravar dado de negócio" do
 *    smoke mesmo se o script de smoke, um dia, tentar escrever.
 * 3. **Vínculo já existente com OUTRO papel é erro, não conserto.** Se a conta de
 *    sonda apareceu como `admin`, alguém mexeu — e um script de deploy que
 *    rebaixa papel em silêncio é a mesma máquina que promoveria em silêncio.
 *    Ele para e conta.
 *
 * ## Idempotente por procura, como as outras semeaduras
 *
 * Cada passo confere antes de inserir. Rodar duas vezes não duplica. **Não troca
 * a senha de quem já existe**, de propósito: variável de ambiente que troca
 * credencial é backdoor com outro nome. Trocar a senha da sonda = apagar a linha
 * e semear de novo.
 *
 * ## Rodar (na VPS, como os outros passos de deploy)
 *
 *   export CABINET_SMOKE_SENHA="$(openssl rand -base64 24)"
 *   docker compose -f docker-compose.prod.yml run --rm \
 *     -e CABINET_SMOKE_SENHA -e CABINET_SMOKE_EMPRESA \
 *     migrate node scripts/semear-smoke.ts
 *   # guardar a senha no segredo CABINET_SMOKE_SENHA do repositório AGORA
 *
 * Conecta como DONO do schema (`DATABASE_URL_MIGRACAO`), igual à semeadura de
 * produção: `employee_company` tem `FORCE ROW LEVEL SECURITY`, então nem o dono
 * escapa da política — daí o `comEmpresa` também aqui.
 */

import { Pool } from 'pg'
import { criarCredencial } from '../src/core/auth/credencial.ts'
import { protegerSenha } from '../src/core/auth/senha.ts'
import { urlDoBanco } from '../src/core/db/ambiente.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'

/** O papel, e ele não é configurável. Ver tranca 2 no cabeçalho. */
const PAPEL = 'viewer'

/** A marca que torna a conta reconhecível na listagem de colaboradores. */
const PREFIXO_OBRIGATORIO = 'smoke@'

/** O `code` da empresa de amostra — nunca é ela que a sonda vigia. */
const EMPRESA_DE_AMOSTRA = 'ZZ-DEMO'

const MINIMO_DA_SENHA = 12

export type ConfiguracaoDaSonda = {
  email: string
  nome: string
  senha: string
  /** `code` da empresa. `undefined` = descobrir, e recusar se houver ambiguidade. */
  empresa: string | undefined
}

export function lerConfiguracao(env: NodeJS.ProcessEnv = process.env): ConfiguracaoDaSonda {
  const senha = env.CABINET_SMOKE_SENHA?.trim()
  if (!senha) {
    throw new Error(
      'CABINET_SMOKE_SENHA não está definida — este script não tem senha padrão. Gere na VM: `openssl rand -base64 24`.',
    )
  }
  if (senha.length < MINIMO_DA_SENHA) {
    throw new Error(
      `CABINET_SMOKE_SENHA tem ${senha.length} caractere(s); o mínimo é ${MINIMO_DA_SENHA}.`,
    )
  }

  const email = (env.CABINET_SMOKE_EMAIL?.trim() || 'smoke@cabinetonline.cc').toLowerCase()
  if (!email.startsWith(PREFIXO_OBRIGATORIO)) {
    throw new Error(
      `CABINET_SMOKE_EMAIL é "${email}" e não começa com "${PREFIXO_OBRIGATORIO}". ` +
        'Esta semeadura só cria conta de sonda — dar vínculo a um e-mail qualquer é trabalho da tela de colaboradores, com gente olhando.',
    )
  }

  return {
    email,
    nome: env.CABINET_SMOKE_NOME?.trim() || 'Sonda de smoke (não é gente)',
    senha,
    empresa: env.CABINET_SMOKE_EMPRESA?.trim().toUpperCase() || undefined,
  }
}

/**
 * A empresa que a sonda vigia.
 *
 * Descobrir é conveniência para a instalação de UMA empresa, que é a de hoje.
 * Duas empresas reais e nenhuma escolha declarada = para: vigiar a errada é pior
 * que não vigiar, porque sai verde enquanto a que interessa está no chão.
 *
 * A empresa de amostra nunca é candidata. Ela existe para as telas terem o que
 * mostrar e some no dia em que o dado real chegar — sonda apontada para ela
 * ficaria vermelha por causa de uma limpeza planejada.
 */
export async function empresaVigiada(
  pool: Pool,
  code: string | undefined,
): Promise<{ id: string; code: string; name: string }> {
  const { rows } = await pool.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM tenants WHERE code <> $1 ORDER BY code',
    [EMPRESA_DE_AMOSTRA],
  )

  if (code !== undefined) {
    const achada = rows.find((t) => t.code === code)
    if (!achada) {
      throw new Error(
        `Empresa "${code}" não existe (ou é a de amostra). Empresas reais no banco: ${rows.map((t) => t.code).join(', ') || 'nenhuma'}.`,
      )
    }
    return achada
  }

  const unica = rows[0]
  if (rows.length !== 1 || unica === undefined) {
    throw new Error(
      rows.length === 0
        ? 'Não há empresa real no banco — rode `semear-producao.ts` antes: a sonda precisa de empresa para ter vínculo.'
        : `Há ${rows.length} empresas reais (${rows.map((t) => t.code).join(', ')}). Declare qual a sonda vigia em CABINET_SMOKE_EMPRESA.`,
    )
  }
  return unica
}

/** Quem já existe sai daqui intocado — nem senha, nem nome. Ver o cabeçalho. */
export async function colaboradorDaSonda(
  pool: Pool,
  controle: Pool,
  organizacaoId: string,
  config: ConfiguracaoDaSonda,
): Promise<{ id: string; criado: boolean }> {
  const achado = await pool.query<{ id: string; active: boolean }>(
    'SELECT id, active FROM employees WHERE lower(email) = lower($1)',
    [config.email],
  )
  const existente = achado.rows[0]
  if (existente !== undefined) {
    if (!existente.active) {
      throw new Error(
        `O colaborador ${config.email} existe mas está inativo — o login vai recusar. Reative pela tela, ou apague a linha e semeie de novo.`,
      )
    }
    return { id: existente.id, criado: false }
  }

  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO employees (email, name) VALUES ($1, $2) RETURNING id',
    [config.email, config.nome],
  )
  const id = rows[0]?.id
  if (id === undefined) throw new Error('o INSERT do colaborador de sonda não devolveu id')

  // A credencial, no CONTROLE — sem ela a sonda cadastra a pessoa e o login dela
  // recusa, que é o defeito mais confuso possível numa sonda de smoke.
  const { criada } = await criarCredencial(controle, {
    employeeId: id,
    organizationId: organizacaoId,
    email: config.email,
    passwordHash: await protegerSenha(config.senha),
    mustChangePassword: false,
    active: true,
  })
  if (!criada) {
    throw new Error(
      `O e-mail ${config.email} já tem credencial no controle apontando para outra ` +
        'pessoa — o e-mail é único na instalação inteira.',
    )
  }
  return { id, criado: true }
}

/**
 * O vínculo, que é onde mora o papel — por empresa.
 *
 * Vínculo existente com papel diferente NÃO é corrigido: é denunciado. Ver
 * tranca 3 no cabeçalho.
 */
export async function vincularComoViewer(
  pool: Pool,
  empresaId: string,
  colaboradorId: string,
): Promise<boolean> {
  const papeis = await pool.query<{ id: string; slug: string }>(
    'SELECT id, slug FROM org_roles WHERE active ORDER BY slug',
  )
  const viewer = papeis.rows.find((p) => p.slug === PAPEL)
  if (viewer === undefined) {
    throw new Error(
      `O papel "${PAPEL}" não existe ou está inativo neste banco. Papéis ativos: ${papeis.rows.map((p) => p.slug).join(', ')}.`,
    )
  }

  return await comEmpresa(pool, empresaId, async (cliente) => {
    const { rows } = await cliente.query<{ role_id: string; active: boolean }>(
      'SELECT role_id, active FROM employee_company WHERE tenant_id = $1 AND employee_id = $2',
      [empresaId, colaboradorId],
    )
    const vinculo = rows[0]
    if (vinculo !== undefined) {
      if (vinculo.role_id !== viewer.id) {
        const papelAtual =
          papeis.rows.find((p) => p.id === vinculo.role_id)?.slug ?? vinculo.role_id
        throw new Error(
          `A conta de sonda está vinculada como "${papelAtual}", não "${PAPEL}". ` +
            'Alguém mudou o papel dela — este script não rebaixa nem promove ninguém em silêncio. Confira antes de seguir.',
        )
      }
      if (!vinculo.active) {
        throw new Error(
          'O vínculo da conta de sonda está inativo — o login entra e não enxerga empresa nenhuma.',
        )
      }
      return false
    }

    const inserido = await cliente.query(
      'INSERT INTO employee_company (tenant_id, employee_id, role_id) VALUES ($1, $2, $3)',
      [empresaId, colaboradorId, viewer.id],
    )
    if (inserido.rowCount !== 1) throw new Error('o INSERT do vínculo da sonda não gravou linha')
    return true
  })
}

export async function semearSonda(pool: Pool, controle: Pool, config: ConfiguracaoDaSonda) {
  const empresa = await empresaVigiada(pool, config.empresa)
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM organizations')
  const organizacaoId = rows[0]?.id
  if (organizacaoId === undefined) throw new Error('este banco de produto não tem organização')
  const colaborador = await colaboradorDaSonda(pool, controle, organizacaoId, config)
  const vinculoCriado = await vincularComoViewer(pool, empresa.id, colaborador.id)
  return { empresa, colaborador, vinculoCriado }
}

if (import.meta.filename === process.argv[1]) {
  const config = lerConfiguracao()
  const pool = new Pool({ connectionString: urlDoBanco('migracao') })
  const controle = new Pool({ connectionString: urlDoBanco('controle-migracao') })
  try {
    const resumo = await semearSonda(pool, controle, config)
    console.log(`empresa vigiada: ${resumo.empresa.code} — ${resumo.empresa.name}`)
    console.log(
      `colaborador ${config.email}: ${resumo.colaborador.criado ? 'criado' : 'já existia (senha intocada)'}`,
    )
    console.log(`vínculo ${PAPEL}: ${resumo.vinculoCriado ? 'criado' : 'já existia'}`)
    console.log('')
    console.log('A senha NÃO é impressa. Se esta rodada criou a conta, guarde agora o valor de')
    console.log('CABINET_SMOKE_SENHA no segredo do repositório — o script não a mostra depois.')
  } finally {
    await pool.end()
    await controle.end()
  }
}
