/**
 * Senha: argon2id, com parâmetros explícitos.
 *
 * Explícitos e não "o padrão da biblioteca" porque o padrão muda entre versões,
 * e um hash guardado é contrato com o futuro: ele carrega os próprios parâmetros
 * no prefixo, então subir o custo depois é seguro — o que não pode é o custo
 * CAIR sem ninguém reparar.
 *
 * Referência dos números: recomendação OWASP para argon2id (19 MiB, 2 iterações,
 * paralelismo 1).
 */

import argon2 from 'argon2'

const PARAMETROS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

export function protegerSenha(senha: string): Promise<string> {
  return argon2.hash(senha, PARAMETROS)
}

/**
 * Confere a senha. Hash corrompido ou de algoritmo desconhecido devolve `false`,
 * não exceção: um registro estragado no banco não pode virar 500 numa rota de
 * login — viraria oráculo de "esta conta existe e está quebrada".
 */
export async function conferirSenha(hash: string, senha: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, senha)
  } catch {
    return false
  }
}

/**
 * Trabalho equivalente ao de conferir, para quando o e-mail NÃO existe.
 *
 * Sem isto, login de conta inexistente responde na hora e login de conta real
 * demora o tempo do argon2 — a diferença é medível de fora e enumera usuários,
 * ainda que a mensagem seja a mesma para os dois casos.
 */
export async function gastarTempoDeConferencia(): Promise<void> {
  await argon2.hash('senha-que-nao-existe', PARAMETROS)
}
