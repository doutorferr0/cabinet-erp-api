/**
 * ESTÁGIO 2 — MAPEAR. Tela do Softlux → permissão do Cabinet.
 *
 * **O mapa é DADO, não `if`.** Uma cadeia de condicionais sobre o nome da tela
 * responderia às mesmas perguntas e não responderia a esta: "quantas telas o
 * Cabinet ainda não cobre?". Como tabela, o que falta é contável — e é contado,
 * em `traduzir`.
 *
 * ## A chave é o `id`, e é ele mesmo que carrega a ambiguidade
 *
 * `sisopcoes` não tem PK e três `id` se repetem (ver `legado.ts`). Mapear por
 * `id` não é ignorar isso: é reproduzir exatamente o alcance que a permissão tem
 * no legado, onde conceder o `id` 284 concede as duas telas que o compartilham.
 * O `rotulo` de cada linha é conferido contra os títulos reais daquele `id` — se
 * nenhum casar, a fonte mudou de baixo do mapa e `conferirMapa` reprova. Guarda
 * de presença que não confere o texto envelhece calada: o `id` continuaria
 * existindo, apontando para outra tela, e a permissão iria para o lugar errado
 * sem uma única linha de aviso.
 *
 * ## As três ações de leitura não viram nada, e isso é o modelo do Cabinet
 *
 * O legado concede cinco ações por tela; `Consultar` e `Imprimir` são duas delas.
 * No Cabinet, **leitura não passa por permissão** — quem tem vínculo com a
 * empresa lê tudo dela, e é para isso que o papel `viewer` existe
 * (`core/auth/permissoes.ts`). Traduzir `Consultar` produziria permissões que o
 * catálogo não tem e que a borda não consultaria: dado morto no banco, com
 * aparência de regra.
 *
 * ## O que NÃO está aqui é metade do valor
 *
 * 287 telas para 13 permissões publicadas. A maior parte do menu do Softlux —
 * financeiro, fiscal, CNAB, ECF, os 80+ relatórios — não tem equivalente no
 * Cabinet de hoje. Cada uma dessas telas sai no relatório como "sem destino", com
 * o caminho de menu inteiro. Essa lista é o inventário do que falta construir,
 * medido contra o que a operação de fato usa, e é o mesmo papel que `divergido:`
 * cumpre no cabeçalho das migrações.
 */

import { PERMISSOES, type Permissao } from '../../src/core/auth/permissoes.ts'
import type { OpcaoDoLegado } from './legado.ts'

/**
 * Uma linha do mapa.
 *
 * `rotulo` não é comentário: é a asserção de que o `id` ainda aponta para a tela
 * que alguém olhou quando escreveu a linha. `nota` existe onde a tradução não é
 * óbvia — e onde não é óbvia, ela é declarada em vez de parecer.
 */
type Traducao = {
  rotulo: string
  permissao: Permissao
  nota?: string
}

/**
 * O mapa, por `id` de opção do Softlux.
 *
 * Cobre as telas de CADASTRO e OPERAÇÃO que o Cabinet já tem. Relatório não
 * entra: relatório é leitura, e leitura não passa por permissão.
 */
export const MAPA: ReadonlyMap<string, Traducao> = new Map([
  // ── Parceiros ──────────────────────────────────────────────────────────────
  // Um cadastro, N papéis (a decisão que veio do OFBiz): no legado são quatro
  // telas separadas, no Cabinet são quatro `roles` da mesma tabela `partners`.
  // Por isso as quatro caem na MESMA permissão — a tela que as separava é que
  // não existe mais.
  ['20', { rotulo: 'Clientes', permissao: 'parceiros:editar' }],
  ['21', { rotulo: 'Fornecedores', permissao: 'parceiros:editar' }],
  ['22', { rotulo: 'Profissional Externo', permissao: 'parceiros:editar' }],
  ['24', { rotulo: 'Transportadoras', permissao: 'parceiros:editar' }],
  [
    '284',
    {
      rotulo: 'Contadores',
      permissao: 'parceiros:editar',
      nota:
        'O `id` 284 alcança TAMBÉM o relatório "Nota Fiscal Eletrônica" — `sisopcoes` não ' +
        'tem PK. Quem tinha o relatório ganha `parceiros:editar`; é o alcance que a ' +
        'permissão já tem hoje no legado, não um alargamento feito aqui.',
    },
  ],

  // ── Obras ──────────────────────────────────────────────────────────────────
  [
    '37',
    {
      rotulo: 'Pasta',
      permissao: 'obras:editar',
      nota:
        'CONFIANÇA MÉDIA. "Pasta" é o dossiê do projeto do cliente, o mais próximo de ' +
        '`works` ("a obra onde o móvel vai"). O legado não tem tela de cadastro de obra: ' +
        '`Obr_codigo` mora na `Venda` e a entidade `Obra` é alimentada por ali. Se o caso ' +
        'real mostrar que Pasta é outra coisa, esta linha muda — e só ela.',
    },
  ],

  // ── Venda ──────────────────────────────────────────────────────────────────
  // Orçamento, pré-venda, demonstração e pedido são o MESMO registro físico no
  // legado, discriminados por `Ven_Tipo`; o Cabinet os separa em `quotes` e
  // `orders`. A tradução segue a separação do Cabinet: o que vira pedido cai em
  // `pedidos:editar`, o resto em `orcamento:editar`.
  ['38', { rotulo: 'Orçamento', permissao: 'orcamento:editar' }],
  ['317', { rotulo: 'Pré-venda', permissao: 'orcamento:editar' }],
  ['312', { rotulo: 'Pedido de Demonstração', permissao: 'orcamento:editar' }],
  ['39', { rotulo: 'Pedido de Venda', permissao: 'pedidos:editar' }],
  ['273', { rotulo: 'Conclusão do Pedido de Venda', permissao: 'pedidos:editar' }],
  ['41', { rotulo: 'Devolução de Venda', permissao: 'pedidos:editar' }],
  [
    '179',
    {
      rotulo: 'Transferência de Venda entre Profissionais',
      permissao: 'pedidos:editar',
      nota: 'Troca o profissional indicado do documento — escrita no pedido, não no parceiro.',
    },
  ],

  // ── CRM ────────────────────────────────────────────────────────────────────
  [
    '72',
    {
      rotulo: 'Pós-Venda',
      permissao: 'crm:editar',
      nota:
        'A ÚNICA tela sob o menu CRM do legado. Funil, estágio e oportunidade do Cabinet ' +
        'não têm equivalente lá — o CRM daqui é maior que o de lá, não menor.',
    },
  ],

  // ── Produtos ───────────────────────────────────────────────────────────────
  ['28', { rotulo: 'Produtos', permissao: 'produtos:editar' }],
  ['29', { rotulo: 'Banco Principal', permissao: 'produtos:editar' }],
  [
    '30',
    {
      rotulo: 'Banco de Produtos',
      permissao: 'produtos:editar',
      nota:
        '`bdprodutos` é staging da importação por planilha e o ETL de dados vai descartá-lo. ' +
        'A PERMISSÃO continua valendo: quem podia mexer no catálogo por ali mexia no catálogo.',
    },
  ],
  ['31', { rotulo: 'Alteração de produto relacionado', permissao: 'produtos:editar' }],
  [
    '302',
    {
      rotulo: 'Grupos de Produtos Relacionados',
      permissao: 'produtos:editar',
      nota:
        'Mesmo caso do 284: o `id` alcança também "Relatórios > Etiquetas > Ambientes". ' +
        'A união é o comportamento do legado.',
    },
  ],
  ['323', { rotulo: 'Gerar código de barra', permissao: 'produtos:editar' }],
  [
    '154',
    {
      rotulo: 'Atualizar valor de tabela',
      permissao: 'produtos:editar',
      nota:
        'Reprecificação em massa (`altvalortabela` + `preco_produto`). Cai em ' +
        '`produtos:editar` porque preço ainda não tem permissão PRÓPRIA no Cabinet — ' +
        'quando a G9 entrar, esta linha é a primeira a rever.',
    },
  ],

  // ── Estoque ────────────────────────────────────────────────────────────────
  ['53', { rotulo: 'Lançamento', permissao: 'estoque:movimentar' }],
  ['238', { rotulo: 'Transferência de Estoque', permissao: 'estoque:movimentar' }],
  ['54', { rotulo: 'Transferência para Filial', permissao: 'estoque:movimentar' }],
  ['292', { rotulo: 'Balanço do Estoque', permissao: 'estoque:movimentar' }],
  ['219', { rotulo: 'Estoque Mínimo', permissao: 'estoque:movimentar' }],
  [
    '237',
    {
      rotulo: 'Estoque',
      permissao: 'depositos:gerenciar',
      nota:
        'Tabelas > Estoque cadastra `estoquetipo`, que são os DEPÓSITOS (PRINCIPAL, CASA ' +
        'HELIO/SILVANIA, PEÇAS USADAS AUTOMAÇÃO, SHOWROOM) — o local, não o saldo.',
    },
  ],

  // ── Pagamento ──────────────────────────────────────────────────────────────
  ['8', { rotulo: 'Condições de Pgtos/Recebtos', permissao: 'pagamento:gerenciar' }],
  ['9', { rotulo: 'Condições de Venda de Produtos', permissao: 'pagamento:gerenciar' }],
  [
    '10',
    {
      rotulo: 'Condições de Pgtos/Recebtos para Módulo Financeiro',
      permissao: 'pagamento:gerenciar',
    },
  ],
  ['17', { rotulo: 'Modos de Pgtos/Recebtos', permissao: 'pagamento:gerenciar' }],

  // ── Listas de apoio ────────────────────────────────────────────────────────
  // Uma tela por lista no legado; uma tabela para todas no Cabinet (ADR-011).
  // Só entram as listas que têm `kind` — a tela cuja lista o Cabinet não guarda
  // (Tamanho, Característica, Nacionalidades, Categorias de Venda) fica de fora
  // e aparece no inventário, que é onde ela serve para alguma coisa.
  ['2', { rotulo: 'Acabamentos', permissao: 'lookups:gerenciar' }],
  ['3', { rotulo: 'Ambientes', permissao: 'lookups:gerenciar' }],
  ['6', { rotulo: 'Profissões', permissao: 'lookups:gerenciar' }],
  ['11', { rotulo: 'Unidades', permissao: 'lookups:gerenciar' }],
  ['156', { rotulo: 'Tipos de Peças', permissao: 'lookups:gerenciar' }],
  ['241', { rotulo: 'Grupos de Produtos', permissao: 'lookups:gerenciar' }],
  ['270', { rotulo: 'Fábrica', permissao: 'lookups:gerenciar' }],
  ['271', { rotulo: 'Marca', permissao: 'lookups:gerenciar' }],
  ['272', { rotulo: 'Designer', permissao: 'lookups:gerenciar' }],
  ['308', { rotulo: 'Tipo de Linha', permissao: 'lookups:gerenciar' }],
  ['167', { rotulo: 'Setores', permissao: 'lookups:gerenciar' }],
  ['168', { rotulo: 'Cargos', permissao: 'lookups:gerenciar' }],
  ['296', { rotulo: 'Categorias de Cliente', permissao: 'lookups:gerenciar' }],
  ['331', { rotulo: 'Categorias de Profissionais Externo', permissao: 'lookups:gerenciar' }],

  // ── Acesso ─────────────────────────────────────────────────────────────────
  ['23', { rotulo: 'Colaboradores', permissao: 'colaboradores:gerenciar' }],
  ['110', { rotulo: 'Usuário', permissao: 'colaboradores:gerenciar' }],
  [
    '111',
    {
      rotulo: 'Permissões de Acesso',
      permissao: 'colaboradores:gerenciar',
      nota: 'A tela que produziu os dumps que este ETL lê. Quem a tinha, monta papel no Cabinet.',
    },
  ],
  ['144', { rotulo: 'Grupo', permissao: 'colaboradores:gerenciar' }],
])

export type ProblemaNoMapa = { id: string; queixa: string }

/**
 * Confere o mapa contra as opções que a fonte tem AGORA.
 *
 * Duas queixas possíveis, e as duas são a mesma doença em estágios diferentes: o
 * mapa e a fonte se separaram. `id` que sumiu é a versão barulhenta; `id` que
 * ficou apontando para outra tela é a silenciosa, e é a que faz permissão parar
 * no lugar errado sem ninguém notar.
 */
export function conferirMapa(opcoes: readonly OpcaoDoLegado[]): ProblemaNoMapa[] {
  const titulos = new Map<string, string[]>()
  for (const o of opcoes) {
    const lista = titulos.get(o.id)
    if (lista) lista.push(o.titulo)
    else titulos.set(o.id, [o.titulo])
  }

  const problemas: ProblemaNoMapa[] = []
  for (const [id, traducao] of MAPA) {
    const daFonte = titulos.get(id)
    if (!daFonte) {
      problemas.push({ id, queixa: `mapeado como "${traducao.rotulo}", mas a fonte não tem o id` })
      continue
    }
    if (!daFonte.includes(traducao.rotulo)) {
      problemas.push({
        id,
        queixa: `mapeado como "${traducao.rotulo}", mas a fonte diz ${daFonte.map((t) => `"${t}"`).join(' / ')}`,
      })
    }
  }
  return problemas
}

/** Toda permissão do mapa tem de existir no catálogo — o tipo garante, o teste prova. */
export function permissoesDoMapa(): Set<Permissao> {
  const usadas = new Set<Permissao>()
  for (const { permissao } of MAPA.values()) usadas.add(permissao)
  return usadas
}

/** As permissões publicadas que NENHUMA tela do legado alcança. */
export function permissoesSemFonte(): Permissao[] {
  const usadas = permissoesDoMapa()
  return PERMISSOES.filter((p) => !usadas.has(p))
}
