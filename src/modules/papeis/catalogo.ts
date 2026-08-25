/**
 * O catálogo de permissões, do jeito que o contrato o publica.
 *
 * `src/core/auth/permissoes.ts` é a AUTORIDADE — a lista fechada de ações e quem
 * as alcança. Este arquivo é a APRESENTAÇÃO dela: agrupa por módulo e dá rótulo
 * em PT-BR, porque `PermissionDto.label` diz "do servidor, porque a lista é
 * dele". Separado do core de propósito: autorização não deve depender de texto de
 * tela, e texto de tela não deve poder alterar autorização.
 *
 * **O agrupamento sai do PREFIXO da chave, não de uma segunda lista.** O contrato
 * define `PermissionModuleDto.key` como "o prefixo das chaves deste grupo", então
 * derivar é o que mantém as duas coisas sincronizadas por construção: permissão
 * nova cai no módulo dela sem ninguém cadastrar nada. O que precisa de entrada à
 * mão é só o RÓTULO — e um rótulo que falte reprova em `tests/papeis-crud.test.ts`
 * antes de virar uma seção sem nome na tela.
 *
 * ## `sistema:administrar` NÃO é publicada, e isso é a trava funcionando
 *
 * `PERMISSAO_RESERVADA` é a ação em que cai todo caminho de domínio SEM linha na
 * matriz — a rede que fecha em vez de abrir. Publicá-la como caixa marcável
 * deixaria o admin montar um papel que alcança `/api/projects`, `/api/dashboard`
 * e toda rota que amanhã entrar sem decisão de acesso: exatamente o que a rede
 * existe para impedir, contornado por checkbox.
 *
 * A recusa fecha sozinha do outro lado: o contrato manda 400 para chave fora de
 * `GET /api/permissions`, então mandá-la no corpo é recusado sem caso especial.
 */

import { PERMISSAO_RESERVADA, PERMISSOES, type Permissao } from '../../core/auth/permissoes.ts'

/** O que cada ação libera, em uma frase. `null` quando o rótulo já diz tudo. */
type Rotulo = { label: string; descricao: string | null }

/**
 * Rótulo por AÇÃO. Toda permissão publicada precisa de uma entrada aqui — a que
 * faltar aparece no teste, não na tela.
 */
const ROTULO: Record<Permissao, Rotulo> = {
  'parceiros:editar': {
    label: 'Editar parceiros',
    descricao: 'Cadastrar e alterar clientes, fornecedores e profissionais.',
  },
  'obras:editar': {
    label: 'Editar obras',
    descricao: 'Cadastrar e alterar a obra onde o móvel vai.',
  },
  'orcamento:editar': { label: 'Editar orçamentos', descricao: null },
  'pedidos:editar': { label: 'Editar pedidos de venda', descricao: null },
  'crm:editar': {
    label: 'Editar CRM',
    descricao: 'Funis, estágios, oportunidades e motivos de perda.',
  },
  'tarefas:editar': {
    label: 'Editar tarefas',
    descricao: 'O quadro de tarefas e a lista "A fazer".',
  },
  'atividades:editar': { label: 'Editar atividades', descricao: null },
  'produtos:editar': {
    label: 'Editar produtos',
    descricao: 'Cadastro-mestre: vale para todas as empresas do grupo.',
  },
  'estoque:movimentar': {
    label: 'Movimentar estoque',
    descricao: 'Lançar entrada e saída no kardex.',
  },
  'depositos:gerenciar': {
    label: 'Gerenciar depósitos',
    descricao: 'Criar, renomear e desativar os locais de estoque da empresa.',
  },
  'pagamento:gerenciar': {
    label: 'Gerenciar pagamento',
    descricao: 'Condições de pagamento e os limites de parcelamento da empresa.',
  },
  'venda:liberar-entrega': {
    label: 'Liberar separação e entrega',
    descricao:
      'Autorizar a peça vendida a sair para o galpão. Separar e entregar não dependem desta ação — quem a tem decide o que pode sair.',
  },
  'precos:gerenciar': {
    label: 'Gerenciar preços',
    descricao: 'Índice do fornecedor e tabela por variante — os dois fatores do preço de venda.',
  },
  'compras:editar': {
    label: 'Editar compras',
    descricao: 'Pedido e ordem de compra — comprometer dinheiro da empresa com um fornecedor.',
  },
  'lookups:gerenciar': {
    label: 'Gerenciar listas de apoio',
    descricao: 'Os combos das telas. O nome errado reaparece em todas as empresas.',
  },
  // As EXCEÇÕES da venda. O rótulo diz o que elas FURAM, e não o que liberam:
  // "editar orçamentos" já é outra caixa, e quem marca esta está autorizando
  // alguém a passar de um limite comercial — a frase tem de dizer isso na tela.
  'venda:desconto-acima-do-teto': {
    label: 'Dar desconto acima do teto',
    descricao: 'Fura o limite de 10% ao cliente, no orçamento e no pedido. Fica registrado.',
  },
  'venda:alterar-valor': {
    label: 'Alterar o valor do produto na venda',
    descricao: 'Vender por preço diferente do de tabela da empresa. Fica registrado.',
  },
  'financeiro:editar': {
    label: 'Lançar no financeiro',
    descricao:
      'Contas a pagar e a receber, movimento de caixa e banco, transferência entre contas e conciliação.',
  },
  'financeiro:quitar': {
    label: 'Quitar contas',
    descricao:
      'Dar baixa em parcela, avulsa ou em lote. Separada de lançar: quem cadastra a conta não precisa ser quem paga.',
  },
  'financeiro:quitacao-a-menor': {
    label: 'Quitar por valor menor que o vencimento',
    descricao:
      'Abater menos que o saldo da parcela e encerrar a diferença. Sem ela, a baixa a menor é recusada.',
  },
  'colaboradores:gerenciar': {
    label: 'Gerenciar colaboradores e papéis',
    descricao: 'Quem dá acesso a quem — inclui criar e alterar papéis.',
  },
  // Presente para o tipo ficar exaustivo — `Record<Permissao, …>` obriga —, e
  // filtrada na publicação. Ver o cabeçalho.
  'sistema:administrar': {
    label: 'Administrar o sistema',
    descricao: 'Reservada: nenhum papel montado a contém.',
  },
}

/** Rótulo por MÓDULO, o título da seção de caixas. */
const ROTULO_DO_MODULO: Record<string, string> = {
  parceiros: 'Parceiros',
  obras: 'Obras',
  orcamento: 'Orçamentos',
  pedidos: 'Pedidos de venda',
  crm: 'CRM',
  tarefas: 'Tarefas',
  atividades: 'Atividades',
  produtos: 'Produtos',
  estoque: 'Estoque',
  lookups: 'Listas de apoio',
  // Módulo próprio, e não uma caixa dentro de Orçamentos/Pedidos: as duas ações
  // valem para os DOIS documentos, e pendurá-las num deles faria a tela sugerir
  // que o teto do pedido é outro.
  venda: 'Exceções da venda',
  colaboradores: 'Acesso',
  sistema: 'Sistema',
}

/**
 * As ações que o catálogo publica — todas menos a reservada.
 *
 * É esta lista que decide o 400 de `permissions` na escrita: o contrato diz que
 * chave fora de `GET /api/permissions` é campo inválido, então "publicada" e
 * "aceita" têm de ser a MESMA lista, e não duas que combinam por enquanto.
 */
export const PERMISSOES_PUBLICADAS: readonly Permissao[] = PERMISSOES.filter(
  (p) => p !== PERMISSAO_RESERVADA,
)

export function ehPermissaoPublicada(valor: string): valor is Permissao {
  return (PERMISSOES_PUBLICADAS as readonly string[]).includes(valor)
}

export type ModuloDoCatalogo = {
  key: string
  label: string
  permissions: Array<{ key: string; label: string; description: string | null }>
}

/**
 * O catálogo montado, na ordem em que `PERMISSOES` as declara — que é a ordem em
 * que o contrato manda a tela agrupá-las (venda, cadastro-mestre, acesso).
 */
export function catalogoDePermissoes(): { version: string; modules: ModuloDoCatalogo[] } {
  const modulos: ModuloDoCatalogo[] = []
  for (const permissao of PERMISSOES_PUBLICADAS) {
    const chaveDoModulo = permissao.split(':')[0] as string
    let modulo = modulos.find((m) => m.key === chaveDoModulo)
    if (modulo === undefined) {
      modulo = {
        key: chaveDoModulo,
        label: ROTULO_DO_MODULO[chaveDoModulo] ?? chaveDoModulo,
        permissions: [],
      }
      modulos.push(modulo)
    }
    const rotulo = ROTULO[permissao]
    modulo.permissions.push({
      key: permissao,
      label: rotulo.label,
      description: rotulo.descricao,
    })
  }
  return { version: versaoDoCatalogo(), modules: modulos }
}

/**
 * A versão OPACA que o contrato manda o cliente comparar por igualdade.
 *
 * Derivada do próprio conteúdo publicado, e não de um número que alguém
 * incrementa: número à mão não muda quando a permissão nova entra, e um cliente
 * com cache de validade longa continuaria desenhando o catálogo velho. Opaca de
 * verdade — o contrato diz que não tem formato prometido e não se ordena.
 */
function versaoDoCatalogo(): string {
  let acumulado = 0
  for (const permissao of PERMISSOES_PUBLICADAS) {
    for (const codigo of `${permissao}|${ROTULO[permissao].label}`) {
      acumulado = (acumulado * 31 + codigo.charCodeAt(0)) >>> 0
    }
  }
  return `cat-${acumulado.toString(36)}`
}
