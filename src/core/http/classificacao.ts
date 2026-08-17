/**
 * Que exigência cada caminho do contrato carrega.
 *
 * A regra é por CAMINHO e não por operação, de propósito: operação nova num
 * caminho já conhecido nasce com a mesma exigência, sem ninguém lembrar de
 * cadastrá-la. E fica aqui, e não numa anotação no contrato, porque o contrato é
 * do front — política de acesso do servidor não é assunto dele.
 */

export type Exigencia = {
  /** Não precisa de sessão. Só prova de vida, entrar e sair. */
  publica: boolean
  /** Rota de domínio: precisa de empresa e é bloqueada por `mustChangePassword`. */
  dominio: boolean
}

export function classificar(caminho: string): Exigencia {
  if (caminho.startsWith('/health')) return { publica: true, dominio: false }
  // Entrar e sair não podem exigir estar dentro.
  if (caminho === '/auth/login' || caminho === '/auth/logout') {
    return { publica: true, dominio: false }
  }
  // O resto de `/auth` exige sessão mas NÃO é domínio: trocar a senha precisa
  // funcionar exatamente quando `mustChangePassword` está bloqueando o resto.
  if (caminho.startsWith('/auth')) return { publica: false, dominio: false }
  return { publica: false, dominio: true }
}
