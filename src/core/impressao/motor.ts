/**
 * O MOTOR de render: HTML entra, PDF sai.
 *
 * Decisão do user em 2026-08-24 (gate D2 da issue #163, ADR-014 §5): opção **B**,
 * Chromium headless no servidor. As três razões, em ordem de peso:
 *
 * 1. **O layout do legado pede conteúdo em MARGEM DE PÁGINA.** O `§E` de
 *    `achados-exe-2026-08-11` descreve cabeçalho repetido em toda página e
 *    rodapé com `Página :N` — e é justamente isso que o CSS de impressão do
 *    browser não sabe posicionar. `headerTemplate`/`footerTemplate` do
 *    `printToPDF` resolvem, com `pageNumber`/`totalPages` prontos.
 * 2. **O PDF precisa ser ARQUIVO.** `window.print()` não produz arquivo sem
 *    alguém salvar um, e o DoD do trilho é um PDF anexado.
 * 3. **`Imprimir` é ação de primeira classe no RBAC do legado.** Permissão só
 *    existe atrás de um caminho, e caminho que devolve PDF é este.
 *
 * ## O que este módulo NÃO faz, de propósito
 *
 * **Não abre conexão com o banco, e não recebe uma.** É a armadilha nº1 do
 * `CLAUDE.md` com roupa nova: o dado sai da transação que já tem o GUC
 * `app.current_tenant` (`src/core/tenancy/contexto.ts`), e o renderizador recebe
 * dado PRONTO. Uma conexão aqui dentro leria sem recorte, e o RLS não teria como
 * saber. A assinatura de `gerarPdf` é a garantia: ela aceita `string`.
 *
 * **Não busca URL nenhuma.** `setContent` com `waitUntil: 'load'` sobre HTML que
 * NÓS montamos, e a página não tem `<img src>` remoto — o logo do timbre é
 * caminho no banco (`tenants.logo_url`), e a ADR §4-B avisa que um Chromium
 * buscando URL do cliente transforma a rota de impressão em SSRF. Enquanto não
 * houver decisão de armazenamento de imagem (ADR §6.3), a página é auto-contida.
 *
 * ## O browser é UM, e o teto de concorrência é requisito de operação
 *
 * O alvo é um VPS único, com o Postgres ao lado (`deploy/README.md`). Um browser
 * por request derrubaria a API no primeiro lote; por isso há **uma** instância,
 * criada na primeira chamada e reusada, e um semáforo de `TETO` páginas
 * simultâneas. Cada request ganha um `context` próprio e o fecha — contexto é
 * barato, processo de browser não é.
 *
 * ## Onde o executável mora, e por que não baixamos nenhum
 *
 * `playwright-core` não traz browser (é o ponto dele). O executável é procurado,
 * nesta ordem: `CHROMIUM_PATH` do ambiente · o `chrome-headless-shell` do cache
 * `~/.cache/ms-playwright` desta máquina · `chromium`/`google-chrome` do PATH.
 *
 * Isso faz o mesmo código servir aos três lugares sem passo de download: dev
 * usa o cache que já existe (262 MB, medido), o CI usa o Chrome do runner
 * `ubuntu-latest`, e produção usa o pacote que o `Dockerfile` instala.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { type Browser, chromium } from 'playwright-core'

/**
 * Páginas simultâneas. Cinco é escolha de OPERAÇÃO, não medição: cada página é
 * um processo de renderização ao lado do Postgres, e o número existe para que um
 * lote não vire indisponibilidade. Sobe quando houver medição de RAM por página
 * — que a ADR §1 registra como dívida de medição, e continua sendo.
 */
const TETO = 5

/** Tempo máximo por documento. Documento que não fecha em 30s não vai fechar. */
const LIMITE_MS = 30_000

let browser: Browser | null = null
let fila: Promise<unknown> = Promise.resolve()
let emVoo = 0

/** Margem física do papel, em milímetros. O `§E` imprime em A4 retrato. */
export type Margem = { topo: string; base: string; esquerda: string; direita: string }

export type PedidoDeRender = {
  html: string
  /** Vai no `headerTemplate` do Chromium — é o único jeito de repetir por página. */
  cabecalho?: string
  /** `footerTemplate`. Use `.pageNumber` e `.totalPages`, que o Chromium injeta. */
  rodape?: string
  margem?: Margem
  /** `A4` por padrão. A etiqueta passa medida própria. */
  formato?: 'A4' | 'custom'
  larguraMm?: number
  alturaMm?: number
}

const MARGEM_PADRAO: Margem = { topo: '10mm', base: '14mm', esquerda: '8mm', direita: '8mm' }

/**
 * Onde procurar o executável, em ordem. A primeira que existir ganha.
 *
 * O cache do Playwright versiona por build (`chromium_headless_shell-1234`), e
 * por isso a busca é por PADRÃO de diretório e não por caminho fixo: fixar o
 * número faria a atualização do cache quebrar o render com "não achei", sem
 * dizer que o motivo é o nome da pasta.
 */
function acharExecutavel(): string {
  const doAmbiente = process.env.CHROMIUM_PATH
  if (doAmbiente !== undefined && doAmbiente !== '' && existsSync(doAmbiente)) return doAmbiente

  const cache = path.join(homedir(), '.cache', 'ms-playwright')
  if (existsSync(cache)) {
    const candidatos: string[] = []
    for (const pasta of readdirSync(cache)) {
      if (pasta.startsWith('chromium_headless_shell-')) {
        candidatos.push(
          path.join(cache, pasta, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        )
      }
      if (pasta.startsWith('chromium-')) {
        candidatos.push(path.join(cache, pasta, 'chrome-linux64', 'chrome'))
      }
    }
    // `headless_shell` antes do Chromium completo: 262 MB contra 389 MB, e o que
    // sobra no completo é interface que um PDF não usa.
    candidatos.sort((a, b) => (a.includes('headless') ? -1 : b.includes('headless') ? 1 : 0))
    const achado = candidatos.find((c) => existsSync(c))
    if (achado !== undefined) return achado
  }

  for (const nome of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try {
      const caminho = execFileSync('which', [nome], { encoding: 'utf8' }).trim()
      if (caminho !== '' && existsSync(caminho)) return caminho
    } catch {
      // `which` sai diferente de zero quando não acha — é resposta, não erro.
    }
  }

  throw new Error(
    'Nenhum Chromium encontrado. Defina CHROMIUM_PATH, ou instale o pacote `chromium` ' +
      '(produção), ou rode `pnpm exec playwright install chromium-headless-shell` (dev).',
  )
}

async function browserVivo(): Promise<Browser> {
  if (browser !== null && browser.isConnected()) return browser
  browser = await chromium.launch({
    executablePath: acharExecutavel(),
    // `--no-sandbox` é necessário em container sem privilégios, que é o caso do
    // `node:24-slim` do `deploy/Dockerfile`. O conteúdo renderizado é HTML que
    // ESTE servidor monta, nunca página de terceiro — o sandbox aqui protegeria
    // contra um invasor que já teria de estar dentro do processo.
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  return browser
}

/** Fecha o browser. O servidor chama no `onClose`; sem isso o processo não sai. */
export async function pararMotor(): Promise<void> {
  const atual = browser
  browser = null
  if (atual !== null && atual.isConnected()) await atual.close()
}

/**
 * Semáforo de `TETO` páginas. Sem ele, um lote de etiquetas abriria uma página
 * por item e o VPS pararia — e o sintoma seria a API inteira sem responder, não
 * "a impressão está lenta".
 */
async function comVaga<T>(trabalho: () => Promise<T>): Promise<T> {
  while (emVoo >= TETO) await fila
  emVoo += 1
  const executando = trabalho()
  fila = executando.catch(() => undefined)
  try {
    return await executando
  } finally {
    emVoo -= 1
  }
}

/** HTML → PDF. O chamador entrega dado pronto; este módulo não consulta nada. */
export async function gerarPdf(pedido: PedidoDeRender): Promise<Buffer> {
  return comVaga(async () => {
    const contexto = await (await browserVivo()).newContext()
    try {
      const pagina = await contexto.newPage()
      await pagina.setContent(pedido.html, { waitUntil: 'load', timeout: LIMITE_MS })
      const margem = pedido.margem ?? MARGEM_PADRAO
      const temMargemDeBanda = pedido.cabecalho !== undefined || pedido.rodape !== undefined
      return await pagina.pdf({
        ...(pedido.formato === 'custom'
          ? { width: `${pedido.larguraMm ?? 210}mm`, height: `${pedido.alturaMm ?? 297}mm` }
          : { format: 'A4' }),
        margin: {
          top: margem.topo,
          bottom: margem.base,
          left: margem.esquerda,
          right: margem.direita,
        },
        printBackground: true,
        // Sem isto o Chromium ignora `headerTemplate`/`footerTemplate` e imprime
        // o cabeçalho DELE (URL e data do sistema) — que é o defeito clássico do
        // "salvar como PDF" e uma das razões de não ter ficado no cliente.
        displayHeaderFooter: temMargemDeBanda,
        headerTemplate: pedido.cabecalho ?? '<span></span>',
        footerTemplate: pedido.rodape ?? '<span></span>',
      })
    } finally {
      await contexto.close()
    }
  })
}
