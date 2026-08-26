/**
 * A CREDENCIAL — a metade de "pessoa" que decide quem entra, e que mora no banco
 * de CONTROLE.
 *
 * A divisão foi decidida em 2026-08-17/18 e tem um motivo estreito: o login não
 * escolhe organização. Quem digita e-mail e senha ainda não tem banco nenhum
 * aberto — é a credencial que DIZ qual banco abrir. Guardá-la no banco do
 * produto exigiria saber o banco antes de saber quem é a pessoa, que é a ordem
 * inversa da que existe.
 *
 * ## O que ficou de cada lado, e por quê
 *
 *   controle  → e-mail, hash da senha, `must_change_password`, organização.
 *               É o mínimo para autenticar e rotear, e nada mais.
 *   produto   → nome, documento, telefone, foto, vínculo, papel, comissão,
 *               auditoria. É a FICHA, e ela pendura em `employees` com FK de
 *               meia dúzia de tabelas.
 *
 * Mover `employees` inteiro quebraria `employee_company`, `activities`,
 * `order_participants`, `commission_*` e `audit_log` — todas com FK para a
 * pessoa. Foi a alternativa medida e rejeitada.
 *
 * ## O id é o MESMO dos dois lados, e não é FK
 *
 * `credentials.employee_id` e `employees.id` são o mesmo uuid. O Postgres não
 * valida referência entre bancos, então isso é contrato de aplicação, sustentado
 * por onde o id NASCE: ele é gerado ao criar a credencial e replicado para a
 * ficha. Sem essa igualdade, `sessions.dados->>'employeeId'` não casaria com
 * pessoa nenhuma do produto e a sessão apontaria para o vazio.
 *
 * ## Duas escritas, dois bancos, nenhuma transação comum
 *
 * Criar pessoa escreve nos dois lados e não há transação que os abrace. A ordem
 * é deliberada: **produto primeiro, credencial depois, as duas ANTES do commit
 * do produto** (ver `src/modules/pessoas/rotas.ts`). Assim a falha comum — o
 * e-mail já existir no grupo — derruba a transação do produto e não deixa nada.
 * O resíduo possível é o inverso e é estreito: credencial gravada e commit do
 * produto falhando depois, deixando credencial sem ficha. Ela não vira acesso:
 * `pessoaPorId` não acha a pessoa e o login recusa com a mesma mensagem de
 * sempre.
 */

import type { Pool } from 'pg'

export type Credencial = {
  employee_id: string
  organization_id: string
  email: string
  password_hash: string
  must_change_password: boolean
  active: boolean
}

/**
 * Busca por e-mail, normalizando a caixa — casa com `uq_credentials_email_lower`.
 *
 * O e-mail é único na INSTALAÇÃO inteira, não na organização: ele é a única
 * coisa que o anônimo digita, e é por ele que se descobre para qual banco ir.
 * Único por organização deixaria o mesmo e-mail em duas, e o login teria de
 * perguntar "qual delas?" a quem ainda não provou ser ninguém.
 */
export async function credencialPorEmail(
  controle: Pool,
  email: string,
): Promise<Credencial | null> {
  const { rows } = await controle.query<Credencial>(
    `SELECT employee_id, organization_id, email, password_hash, must_change_password, active
       FROM credentials WHERE lower(email) = lower($1)`,
    [email],
  )
  return rows[0] ?? null
}

export async function credencialPorId(
  controle: Pool,
  employeeId: string,
): Promise<Credencial | null> {
  const { rows } = await controle.query<Credencial>(
    `SELECT employee_id, organization_id, email, password_hash, must_change_password, active
       FROM credentials WHERE employee_id = $1`,
    [employeeId],
  )
  return rows[0] ?? null
}

/** Grava a senha nova e apaga a pendência de troca. Só `/auth/change-password`. */
export async function gravarSenha(
  controle: Pool,
  employeeId: string,
  hash: string,
): Promise<void> {
  await controle.query(
    `UPDATE credentials
        SET password_hash = $2, must_change_password = false, updated_at = now()
      WHERE employee_id = $1`,
    [employeeId, hash],
  )
}

/**
 * Cria a credencial da pessoa que a ficha acabou de criar.
 *
 * Devolve `null` quando o e-mail já existe no grupo — o `INSERT` esbarra em
 * `uq_credentials_email_lower`, e é essa a checagem que vale. Consultar antes e
 * inserir depois teria uma janela entre as duas; aqui a resposta é o próprio
 * índice, que não tem janela.
 */
export async function criarCredencial(
  controle: Pool,
  entrada: {
    employeeId: string
    organizationId: string
    email: string
    passwordHash: string
    mustChangePassword: boolean
    active: boolean
  },
): Promise<{ criada: boolean }> {
  const { rowCount } = await controle.query(
    `INSERT INTO credentials
       (employee_id, organization_id, email, password_hash, must_change_password, active)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [
      entrada.employeeId,
      entrada.organizationId,
      entrada.email,
      entrada.passwordHash,
      entrada.mustChangePassword,
      entrada.active,
    ],
  )
  return { criada: rowCount === 1 }
}

/**
 * Espelha na credencial o que a ficha mudou: e-mail e situação.
 *
 * Nome, telefone e foto não vêm — o controle não os conhece e não deve. O que
 * chega aqui é o que muda ACESSO: trocar o e-mail troca o login, desativar a
 * pessoa fecha a porta. Devolve `false` quando o e-mail novo já é de outra
 * pessoa, e quem chama transforma isso no mesmo 409 de sempre.
 */
export async function atualizarCredencial(
  controle: Pool,
  employeeId: string,
  entrada: { email: string; active: boolean },
): Promise<boolean> {
  const { rowCount } = await controle.query(
    `UPDATE credentials
        SET email = $2, active = $3, updated_at = now()
      WHERE employee_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM credentials outra
           WHERE lower(outra.email) = lower($2) AND outra.employee_id <> $1
        )`,
    [employeeId, entrada.email, entrada.active],
  )
  return rowCount === 1
}
