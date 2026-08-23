/**
 * O CATÁLOGO de permissões — a lista fechada de AÇÕES que um papel pode conter.
 *
 * Decisão do user em 2026-08-22 (issue #84), que **supersede a escala linear**
 * de `papeis.ts`: o poder deixa de ser um número comparável (`viewer` < `admin`)
 * e passa a ser um CONJUNTO de ações. O papel deixa de ser um dos cinco valores
 * fixos e passa a ser algo que o admin da organização monta por checkbox.
 *
 * ## Quem é dono de quê
 *
 *   **O catálogo é do CÓDIGO.** Esta lista é fixa e versionada aqui; só dev
 *   acrescenta permissão, e ela nasce junto do caminho que a exige. É o conjunto
 *   de checkboxes que a tela da fase 2 vai desenhar.
 *
 *   **O papel é do BANCO.** `org_roles` + `org_role_permissions` (migração
 *   `0031`) guardam quais permissões cada papel tem. Quem cria papel é o admin,
 *   não a migração.
 *
 *   **A atribuição é do VÍNCULO.** `employee_company.role` continua sendo o
 *   lugar onde a pessoa recebe o papel, e continua sendo POR EMPRESA — a mesma
 *   pessoa é `viewer` numa e `admin` em outra. Nada disso muda aqui.
 *
 * ## Por que não existe permissão de LEITURA nesta lista
 *
 * A issue ilustra o desenho com `produtos:ver`. Ela não entra na fase 1, e a
 * ausência é decisão declarada, não esquecimento: o CLAUDE.md fixa que **leitura
 * não é filtrada por papel** — quem tem vínculo lê tudo da empresa em que tem
 * vínculo, e é para isso que `viewer` existe. Uma permissão `produtos:ver` no
 * catálogo de hoje seria um checkbox que ninguém confere: desmarcá-lo não
 * esconderia nada, e a tela mentiria para quem o desmarcou.
 *
 * Ela entra no dia em que a decisão de produto "esconder leitura por papel" for
 * tomada — junto do código que a exige, como toda permissão daqui.
 *
 * ## Por que `orcamento:imprimir` não está aqui
 *
 * Mesma regra: não existe caminho no contrato que a exija — ela depende de uma
 * rota de impressão que o contrato ainda não tem. Permissão sem caminho que a
 * exija é fantasia de catálogo, e `tests/permissoes.test.ts` reprova quem
 * acrescentar uma.
 *
 * **`depositos:gerenciar` estava nesta lista e saiu dela**: a api#79 fase 2
 * trouxe `/api/stock-locations`, e com o caminho a permissão deixou de ser
 * fantasia. É o ciclo que este arquivo descreve funcionando — a permissão entra
 * junto do código que a exige, nunca antes.
 *
 * ## O vocabulário é PT-BR, e o dono final dele é o contrato
 *
 * Os nomes seguem literalmente os do desenho aprovado (`produtos:editar`,
 * `estoque:movimentar`). Quando a tela de checkboxes entrar (web#292), o
 * contrato passa a publicá-los e o front vira o dono do vocabulário, como é de
 * regra neste repo. Divergência ali se conserta com migração de renomeação, não
 * editando esta lista sozinha.
 */

/**
 * Conjunto FECHADO, na ordem em que a tela deve agrupá-los: primeiro o
 * operacional de venda, depois o cadastro-mestre, depois quem dá acesso.
 *
 * Toda permissão daqui é exigida por pelo menos uma família de caminho em
 * `src/core/http/classificacao.ts`. Não é convenção: é caso de teste.
 */
export const PERMISSOES = [
  // --- operacional de venda: o dia a dia de quem atende ---
  'parceiros:editar',
  'obras:editar',
  'orcamento:editar',
  'pedidos:editar',
  'crm:editar',
  'tarefas:editar',
  'atividades:editar',
  // --- cadastro-mestre: vale para o grupo inteiro, o erro de um vaza para todos ---
  'produtos:editar',
  'estoque:movimentar',
  // Nasceu na api#79 fase 2, com o caminho que a exige (`/api/stock-locations`)
  // — exatamente como o cabeçalho deste arquivo previu. Separada de
  // `estoque:movimentar` porque são poderes diferentes: movimentar é o dia a dia
  // de quem opera, e criar ou desativar depósito muda a leitura de saldo de todo
  // mundo. Nenhum template de fábrica a concede.
  'depositos:gerenciar',
  'lookups:gerenciar',
  // O PAGAMENTO da empresa: condições e os três limites de parcelamento
  // (`/api/payment-terms`, `/api/installment-policy`). Separada de
  // `orcamento:editar` porque são poderes diferentes — escolher a condição num
  // documento é o dia a dia de quem vende; MUDAR o teto de parcelas, o mínimo da
  // parcela ou o piso para parcelar muda o que todo vendedor da empresa pode
  // oferecer, e é decisão de quem responde pelo caixa.
  //
  // Nenhum template de fábrica a concede, pelo mesmo critério de
  // `depositos:gerenciar`: `Proprietário` e `Administrador` alcançam por
  // `grants_all`, e `Operação completa` vende sem redesenhar a política de
  // crédito da casa.
  'pagamento:gerenciar',
  // --- quem dá acesso a quem ---
  'colaboradores:gerenciar',
  // --- o que ninguém além do papel de sistema alcança (ver abaixo) ---
  'sistema:administrar',
] as const

export type Permissao = (typeof PERMISSOES)[number]

/**
 * A permissão que FECHA um caminho, e o que ela substitui.
 *
 * Antes, família de domínio sem linha na matriz caía em `owner` — o degrau mais
 * alto da escala, que fecha em vez de abrir. A escala morreu; o fechamento
 * continua, e agora ele tem nome: `sistema:administrar` é a única permissão que
 * nenhum template de fábrica concede e que nenhum papel montado por checkbox
 * pode conter. Só papel de SISTEMA a alcança, e só porque papel de sistema
 * alcança tudo.
 *
 * Consequência declarada: caminho esquecido para de funcionar para todo mundo
 * menos `owner`/`admin` — ruidoso e rápido de achar. Aberto, ele funcionaria
 * perfeitamente e calaria.
 */
export const PERMISSAO_RESERVADA: Permissao = 'sistema:administrar'

export function ehPermissao(valor: string): valor is Permissao {
  return (PERMISSOES as readonly string[]).includes(valor)
}

/**
 * O PODER de um vínculo: o que aquela pessoa pode fazer NAQUELA empresa.
 *
 * `tudo` não é atalho de performance — é a diferença entre papel de sistema e
 * papel montado. `owner` e `admin` são "acesso completo" por definição do user,
 * e listar as permissões deles uma a uma faria toda permissão NOVA nascer sem o
 * admin poder usá-la, até alguém lembrar de escrever a migração que a concede.
 * O defeito apareceria como "o administrador não consegue mexer na tela nova".
 */
export type Poder = {
  /** O `slug` do papel no vínculo. Vai para o `detail` do 403, e nada mais. */
  papel: string
  /** Papel de SISTEMA: alcança toda permissão do catálogo, inclusive as futuras. */
  tudo: boolean
  permissoes: ReadonlySet<Permissao>
}

export function poderPermite(poder: Poder, permissao: Permissao): boolean {
  return poder.tudo || poder.permissoes.has(permissao)
}

/**
 * Os cinco papéis de hoje, convertidos em papel de banco pela migração `0031`.
 *
 * **Esta lista é uma AFIRMAÇÃO sobre o que a `0031` semeia, não a fonte dela.**
 * A migração tem a sua própria cópia, escrita em SQL, e isso é deliberado — é a
 * mesma decisão de `src/core/tenancy/tabelas.ts`: migração é foto do schema num
 * instante do tempo, e uma migração que lesse esta lista faria mudar a lista
 * amanhã reescrever o passado. Quem cruza as duas é `tests/permissoes.test.ts`,
 * contra um banco recém-migrado.
 *
 * A partir do CRUD de papéis (fase 3) o admin pode editar um template — banco e
 * código divergem então de propósito, e o teste continua valendo porque mede
 * banco NOVO: o que a migração semeia, não o que o operador fez depois.
 *
 * **Compat:** `slug` é exatamente o papel antigo. Vínculo que já existe continua
 * apontando para o mesmo texto e resolve pelas permissões do template — nenhuma
 * linha de `employee_company` é reescrita pela `0031`.
 */
export type Template = {
  /** O papel antigo, virado chave. É o que `employee_company.role` já guarda. */
  slug: string
  nome: string
  /** `system` = fixo e não editável; `factory` = ponto de partida editável. */
  tipo: 'system' | 'factory'
  /** Só `system`: alcança tudo. Os `factory` listam permissão a permissão. */
  tudo: boolean
  permissoes: readonly Permissao[]
}

/** O que o vendedor faz: atende, orça, vende, e não mexe no cadastro do grupo. */
const DE_VENDA = [
  'parceiros:editar',
  'obras:editar',
  'orcamento:editar',
  'pedidos:editar',
  'crm:editar',
  'tarefas:editar',
  'atividades:editar',
] as const satisfies readonly Permissao[]

export const TEMPLATES: readonly Template[] = [
  {
    slug: 'owner',
    nome: 'Proprietário',
    tipo: 'system',
    tudo: true,
    permissoes: [],
  },
  {
    slug: 'admin',
    nome: 'Administrador',
    tipo: 'system',
    tudo: true,
    permissoes: [],
  },
  {
    slug: 'operator-full',
    nome: 'Operação completa',
    tipo: 'factory',
    tudo: false,
    // O de venda MAIS o cadastro-mestre: produto, estoque e lookup valem para a
    // organização inteira, e o preço/saldo por empresa pendem deles. O lookup
    // entrou aqui em 2026-08-20 (issue #66) e não em `Administrador`: um nome
    // digitado errado no `+...` reaparece no combo de TODAS as empresas, porque
    // `catalog_lookups` não tem `tenant_id` para o RLS recortar.
    permissoes: [...DE_VENDA, 'produtos:editar', 'estoque:movimentar', 'lookups:gerenciar'],
  },
  {
    slug: 'operator-sales',
    nome: 'Vendedor',
    tipo: 'factory',
    tudo: false,
    permissoes: [...DE_VENDA],
  },
  {
    slug: 'viewer',
    nome: 'Visualizador',
    tipo: 'factory',
    tudo: false,
    // Nenhuma, e é isso que o papel É. Leitura não passa por permissão — quem
    // tem vínculo lê tudo da empresa em que tem vínculo.
    permissoes: [],
  },
]
