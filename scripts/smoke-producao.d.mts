/**
 * Os tipos das asserções do smoke, para `tests/smoke-producao.test.ts` conseguir
 * importá-las sob `strict`.
 *
 * Por que o smoke é `.mjs` e não `.ts`: ele roda no runner do GitHub SEM
 * `pnpm install` — Node puro, `fetch` e nada mais. Guarda que depende do install
 * fica vermelha por lockfile quebrado, e alarme que grita por motivo alheio ao
 * que vigia é alarme que se aprende a ignorar. O preço é esta declaração escrita
 * à mão.
 *
 * Ela pode divergir do arquivo, e o `tsc` não avisaria — mas o TESTE avisa, na
 * hora: nome que sumiu do `.mjs` chega ao teste como `undefined` e estoura na
 * primeira chamada. É a mesma troca do resto do repositório, onde a guarda é
 * exercida em vez de confiada.
 */

export function exigir(condicao: unknown, mensagem: string): void

export function conferirPreflightPermitido(cabecalhos: Headers, origem?: string): void

export function conferirCorsDaResposta(cabecalhos: Headers, origem?: string): void

export function conferirPreflightRecusado(cabecalhos: Headers, origem?: string): void

export function conferirCookieDeSessao(cookies: readonly string[]): string

export function conferirSessao(sessao: unknown): void

export function conferirPagina(pagina: unknown): void

export const SAIDA_SEM_CONFIGURACAO: 2

export function correrSmoke(saida?: Pick<Console, 'log'>): Promise<number>
