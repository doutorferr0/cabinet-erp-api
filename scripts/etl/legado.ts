/**
 * O RBAC do Softlux, lido dos dumps e já com as armadilhas do dado desarmadas.
 *
 * São quatro arquivos que só juntos dizem alguma coisa:
 *
 * - `sisgrupo_usuario.csv` — 7 grupos: SUPERVISOR, VENDEDORES, ADMINISTRAÇÃO,
 *   TECNICO, COMPRAS, AUTOMAÇÃO, VENDAS SP.
 * - `sisopcoes.csv` — 287 linhas de menu, em árvore por `idPai`.
 * - `sispermissao.csv` — 875 linhas: grupo × opção × 5 ações.
 * - `menu-form-tabela.csv` — opção → formulário Delphi → tabelas que a tela toca.
 *
 * ## `sisopcoes` NÃO TEM PK, e isso não é detalhe de catálogo
 *
 * O @banco já registrava "36 tabelas sem PK" como dívida do legado. Aqui a dívida
 * tem consequência medida: **três `id` aparecem duas vezes**, e dois deles apontam
 * para telas COMPLETAMENTE diferentes:
 *
 * | `id` | uma tela | a outra |
 * |---|---|---|
 * | 281 | Estoque Atual e Físico por data | *linha idêntica, duplicada* |
 * | 284 | Relatórios > Venda > Nota Fiscal Eletrônica | Cadastros > **Contadores** |
 * | 302 | Relatórios > Etiquetas > Ambientes | Cadastros > **Grupos de Produtos Relacionados** |
 *
 * `sispermissao` referencia a opção por `id`. Logo, **no legado, conceder a opção
 * 284 concede as duas telas** — não há como o programa distinguir, porque a chave
 * não distingue. Isso não é interpretação: é o que a ausência de PK obriga.
 *
 * A tradução aqui preserva esse comportamento — a permissão do legado alcança
 * TODAS as telas que compartilham o `id` — e a razão é que as duas alternativas
 * são piores. Escolher uma tela seria inventar uma decisão que ninguém tomou.
 * Recusar as duas tiraria, na migração, acesso que a pessoa tem hoje — e o
 * sintoma apareceria semanas depois, como "o supervisor não consegue mais abrir
 * tal tela", com a causa a três camadas de distância.
 *
 * `ambiguas` conta e nomeia os casos. Contar importa: se um dump futuro trouxer
 * 40 ids ambíguos em vez de 3, a união deixa de ser um detalhe e vira uma decisão
 * que precisa ser retomada — e o número aparecendo no relatório é o que faz
 * alguém retomá-la.
 */

import { ehAtivo, ehSim, type LinhaCsv, lerCsv, semDecoracao } from './fonte.ts'

/** Um grupo de usuários do legado — o que vai virar papel no Cabinet. */
export type GrupoDoLegado = {
  codigo: string
  descricao: string
  ativo: boolean
  privado: boolean
}

/** Uma tela do menu. `chave` distingue o que o `id` sozinho não distingue. */
export type OpcaoDoLegado = {
  id: string
  /** `id:NomeMenu` — única mesmo quando o `id` se repete. Ver o cabeçalho. */
  chave: string
  idPai: string
  /** Caption sem a decoração de indentação (`----------> Acabamentos`). */
  titulo: string
  nomeMenu: string
  /** O caminho completo no menu, para o relatório ficar legível. */
  caminho: string
  /** O formulário Delphi, quando `menu-form-tabela.csv` conhece a opção. */
  formulario: string | null
  /** As tabelas do legado que a tela toca — evidência do domínio. */
  tabelas: readonly string[]
}

/** As cinco ações que o legado concede por opção. */
export type AcoesDoLegado = {
  alterar: boolean
  excluir: boolean
  consultar: boolean
  imprimir: boolean
  inserir: boolean
}

/** Uma concessão: um grupo, uma opção, as cinco ações. */
export type ConcessaoDoLegado = {
  grupo: string
  opcaoId: string
  acoes: AcoesDoLegado
}

export type RbacDoLegado = {
  grupos: readonly GrupoDoLegado[]
  opcoes: readonly OpcaoDoLegado[]
  concessoes: readonly ConcessaoDoLegado[]
  /** `id` → as opções que o compartilham. Só entra quem tem mais de uma. */
  ambiguas: ReadonlyMap<string, readonly OpcaoDoLegado[]>
}

/** Escrever é alterar, excluir ou inserir. Consultar e imprimir são leitura. */
export function escreve(acoes: AcoesDoLegado): boolean {
  return acoes.alterar || acoes.excluir || acoes.inserir
}

function grupo(linha: LinhaCsv): GrupoDoLegado {
  return {
    codigo: linha.Cod_grupo ?? '',
    descricao: linha.Descricao ?? '',
    ativo: ehAtivo(linha.SisGru_situacao),
    privado: linha.SisGru_GrupoPrivado === 'True',
  }
}

function acoes(linha: LinhaCsv): AcoesDoLegado {
  return {
    alterar: ehSim(linha.Alterar),
    excluir: ehSim(linha.Excluir),
    consultar: ehSim(linha.Consultar),
    imprimir: ehSim(linha.Imprimir),
    inserir: ehSim(linha.Inserir),
  }
}

/**
 * O caminho do menu, subindo por `idPai` até a raiz.
 *
 * A guarda contra ciclo não é paranoia de livro: a raiz do menu do Softlux é
 * `id=1, idPai=1` — ela é o próprio pai. Sem parar ali, a subida não termina.
 * E o `id` ambíguo faz a subida escolher um pai qualquer entre os homônimos;
 * como o caminho serve só para o relatório ficar legível, um pai plausível é
 * suficiente — o que decide o mapeamento é `chave`, nunca este texto.
 */
function caminhoDoMenu(id: string, porId: Map<string, LinhaCsv>): string {
  const nomes: string[] = []
  const visto = new Set<string>()
  let atual = porId.get(id)
  while (atual && !visto.has(atual.id ?? '')) {
    visto.add(atual.id ?? '')
    nomes.unshift(semDecoracao(atual.Caption ?? ''))
    const pai = atual.idPai ?? ''
    if (pai === atual.id) break
    atual = porId.get(pai)
  }
  return nomes.join(' > ')
}

export function lerRbac(base: string): RbacDoLegado {
  const grupos = lerCsv(base, 'sisgrupo_usuario.csv').map(grupo)

  const linhasDeOpcao = lerCsv(base, 'sisopcoes.csv')
  // O primeiro de cada `id` ganha o lugar no índice de caminho — ver o comentário
  // de `caminhoDoMenu` sobre por que um pai plausível basta.
  const porId = new Map<string, LinhaCsv>()
  for (const l of linhasDeOpcao) if (!porId.has(l.id ?? '')) porId.set(l.id ?? '', l)

  const formulario = new Map<string, LinhaCsv>()
  for (const m of lerCsv(base, 'menu-form-tabela.csv')) {
    // Mesma ambiguidade de `id` do outro lado do join: quem casa com a opção é o
    // `NomeMenu`, que é único em 286 das 287 linhas (o par restante é a linha
    // duplicada idêntica, onde escolher não muda nada).
    if (m.NomeMenu) formulario.set(m.NomeMenu, m)
  }

  const opcoes: OpcaoDoLegado[] = linhasDeOpcao.map((l) => {
    const id = l.id ?? ''
    const nomeMenu = l.NomeMenu ?? ''
    const casado = formulario.get(nomeMenu)
    const tabelas = (casado?.Tabelas ?? '')
      .split(',')
      .map((t) => t.trim())
      // `dbo` é o schema do SQL Server, não uma tabela — vem no dump como se fosse.
      .filter((t) => t !== '' && t !== 'dbo')
    return {
      id,
      chave: `${id}:${nomeMenu}`,
      idPai: l.idPai ?? '',
      titulo: semDecoracao(l.Caption ?? ''),
      nomeMenu,
      caminho: caminhoDoMenu(id, porId),
      formulario: casado?.Form || null,
      tabelas,
    }
  })

  const porIdCompleto = new Map<string, OpcaoDoLegado[]>()
  for (const o of opcoes) {
    const lista = porIdCompleto.get(o.id)
    if (lista) lista.push(o)
    else porIdCompleto.set(o.id, [o])
  }
  const ambiguas = new Map<string, readonly OpcaoDoLegado[]>()
  for (const [id, lista] of porIdCompleto) {
    // Linha repetida IDÊNTICA (o caso do 281) não é ambiguidade: as duas apontam
    // para a mesma tela, então a união é a própria tela. Só entra aqui o `id` que
    // alcança telas DIFERENTES, que é o que muda o alcance da permissão.
    const distintas = new Set(lista.map((o) => o.chave))
    if (distintas.size > 1) ambiguas.set(id, lista)
  }

  const concessoes = lerCsv(base, 'sispermissao.csv').map((l) => ({
    grupo: l.idGrupo ?? '',
    opcaoId: l.id ?? '',
    acoes: acoes(l),
  }))

  return { grupos, opcoes, concessoes, ambiguas }
}
