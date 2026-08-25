/**
 * ESTÁGIO 2 — MAPEAR. Coluna do `Custo`/`Indice_preco` → coluna do Cabinet.
 *
 * O mapa é DADO, como em `mapa-rbac.ts` e `mapa-clientes.ts`: uma tabela que se
 * lê, não um `switch` que se percorre. Quem quiser saber para onde
 * `Cus_CreditoCOFINS` vai lê uma linha; quem quiser saber o que NÃO tem destino lê
 * o relatório, que sai da mesma tabela por complemento.
 *
 * ## As duas escalas, e por que confundi-las é o defeito caro
 *
 * O legado grava tudo com vírgula e quatro casas. O destino tem DUAS escalas
 * diferentes, e elas são as de `src/modules/precos/calculo.ts`:
 *
 * - **percentual**: 4 casas sobre 100% — `1_000_000` = 100%, `655_100` = 65,51%;
 * - **índice**: 4 casas sobre 1 — `10_000` = 1,0000, `25_600` = 2,56.
 *
 * O mesmo `2,5600` vale `25_600` como índice e valeria `25_600` como percentual
 * também — a conversão é a mesma. **O que difere é o significado**, e é por isso
 * que as duas constantes têm nomes diferentes e são importadas de lá em vez de
 * redeclaradas aqui: no dia em que uma mudar, a outra não muda junto por acidente.
 *
 * ## O parser recusa o que não sabe ler, e não adivinha
 *
 * Aceita `123` e `123,4567`. **Ponto é recusado**, e isso é medição: nos 385+376
 * registros não há um único separador de milhar. Se um dump futuro trouxer
 * `1.234,56`, o ponto pode ser milhar (brasileiro) ou decimal (americano) — e as
 * duas leituras diferem por um fator de mil num campo de dinheiro. Recusar alto é
 * a única saída que não grava um número plausível e errado.
 *
 * Float não entra em lugar nenhum: a conversão é aritmética de inteiro sobre os
 * dígitos da string. `Number('65,51'.replace(',','.')) * 10000` daria
 * `655099.9999999999` e o `Math.round` salvaria este caso — mas "salva neste caso"
 * é como um veto de float morre.
 *
 * ## A REGRA QUE TIRA 244 DOS 376 ÍNDICES DA CARGA
 *
 * `price_indexes` tem `UNIQUE (tenant_id, supplier_id)`: **um índice por
 * fornecedor**. O legado tem 376 índices para 216 fornecedores — 84 deles com
 * duas a quatorze linhas ATIVAS, e 83 desses 84 com valores DIFERENTES entre si
 * (fornecedor 2: `ILUMINAR` 3,2500 · `ILUMINAR ESPECIAL` 2,9500 · `ILUMINAR PREÇO
 * 2` 3,5700 · `ILUMINAR SLOT / GAP` 3,2000).
 *
 * Não há escolha certa entre elas, e escolher seria inventar preço. Então a regra
 * é: **fornecedor com exatamente UM índice entra; fornecedor com mais de um não
 * entra com nenhum**, e os dois números saem no relatório com os nomes das linhas.
 *
 * O efeito no banco é benigno por desenho da `0082`: variante de fornecedor sem
 * índice sai com `calculated_unit_price_cents` NULO — "a fórmula não tem o que
 * multiplicar" —, e não com um preço formado pelo índice de outra linha de
 * produto. Nulo é visível; preço errado não é.
 *
 * O achado em si está no relatório e no `LEIA-ME.md`: os 376 `Ipr_custo` são 376
 * valores DISTINTOS, isto é, cada índice tem o seu próprio perfil de custo. A
 * chave que o dado descreve é `(empresa, perfil de custo)`, não
 * `(empresa, fornecedor)` — e `Ipr_descricao`, que é justamente o que distingue as
 * quatro linhas da ILUMINAR, não tem coluna em `price_indexes` para pousar. Mudar
 * a chave é migração, e migração está FORA da zona desta issue.
 */

import { INDICE_NEUTRO, PERCENTUAL_TOTAL } from '../../src/modules/precos/calculo.ts'
import { ehAtivo } from './fonte.ts'
import {
  ARQUIVO_CUSTO,
  ARQUIVO_INDICE,
  COLUNAS_DE_CUSTO,
  COLUNAS_DE_INDICE,
  type FonteDePrecos,
} from './legado-precos.ts'

/** `cost_profiles.name` é `varchar(120)`. Nada é truncado — ver `mapa-clientes.ts`. */
const TETO_DO_NOME = 120

/**
 * Coluna do `Custo` → coluna de `cost_profiles`, na escala de PERCENTUAL.
 *
 * A ordem é a da migração `0082`, não a do CSV: quem confere este mapa lê a tabela
 * de destino ao lado, e uma ordem que não bate com nenhuma das duas obrigaria a
 * procurar linha por linha.
 */
export const PERCENTUAIS_DO_PERFIL: ReadonlyMap<string, string> = new Map([
  ['Cus_desconto1', 'discount1_percent'],
  ['Cus_desconto2', 'discount2_percent'],
  ['Cus_desconto3', 'discount3_percent'],
  ['Cus_desconto4', 'discount4_percent'],
  ['Cus_CreditoICMS', 'icms_credit_percent'],
  ['Cus_CreditoPIS', 'pis_credit_percent'],
  ['Cus_CreditoCOFINS', 'cofins_credit_percent'],
  ['Cus_IPI', 'ipi_percent'],
  ['Cus_Embalagens', 'packaging_percent'],
  ['Cus_Financeira', 'financial_percent'],
  ['Cus_Frete', 'freight_percent'],
  ['Cus_outros', 'other_percent'],
  ['Cus_Simples', 'simples_percent'],
  ['Cus_PorcCartao', 'card_percent'],
  ['Cus_CustoFixo', 'fixed_cost_percent'],
  ['Cus_Desconto', 'cost_discount_percent'],
])

/** As colunas que não são percentual e mesmo assim têm destino. */
const OUTROS_DESTINOS: ReadonlyMap<string, string> = new Map([
  ['for_codigo', 'supplier_id (via partner_tenant.code)'],
  ['Cus_Nome', 'name'],
  ['Cus_FreteemCompra', 'freight_in_purchase'],
  ['Cus_situacao', 'active'],
])

/** Idem, para `Indice_preco` → `price_indexes`. */
const DESTINOS_DO_INDICE: ReadonlyMap<string, string> = new Map([
  ['for_codigo', 'supplier_id (via partner_tenant.code)'],
  ['Ipr_custo', 'cost_profile_id (via Cus_codigo → cost_profiles.name)'],
  ['Ipr_Indice', 'index_value'],
  ['Ipr_situacao', 'active'],
])

/**
 * O ramo fiscal que a metade CUSTO ainda não sabe reproduzir.
 *
 * `calcularCusto` devolve `excludesIcms: true` sempre, e os SETE caminhos de
 * `Cus_TributacaoICMS` dependem da decisão do contador (api#114, pergunta 5). Um
 * perfil com QUALQUER destes ramos tem custo gravado no legado que a conta daqui
 * não reproduz — não por defeito, por escopo.
 *
 * Os que ficam de fora desta lista (vazio, `NÃO CALCULAR ICMS`) somados a
 * `Cus_Icms = 0` são os 41 casos de ouro. A lista é por INCLUSÃO do que ramifica,
 * e não por exclusão do que não ramifica, porque um valor novo no dump tem de cair
 * do lado "não confere" — do outro lado ele entraria calado na amostra de ouro e a
 * derrubaria sem dizer por quê.
 */
export const RAMOS_DE_ICMS = [
  'SUBSTITUIÇÃO TRIBUTÁRIA',
  'DIFERENCIAL DE ALÍQUOTAS',
  'ICMS NORMAL',
] as const

/** Aceita `123` e `123,4567`. Ponto é recusado — ver o cabeçalho. */
const FORMA_DE_NUMERO = /^\d+(?:,\d{1,4})?$/

/**
 * Texto do legado → inteiro com QUATRO casas implícitas, sem passar por float.
 *
 * `null` quando o campo está vazio: vazio é "não preenchido", e o chamador decide
 * se isso é zero (percentual) ou recusa (índice). Devolver zero aqui apagaria a
 * diferença entre "o fornecedor não cobra frete" e "ninguém preencheu".
 */
export function quatroCasas(bruto: string): number | 'forma-desconhecida' | null {
  const valor = bruto.trim()
  if (valor === '') return null
  if (!FORMA_DE_NUMERO.test(valor)) return 'forma-desconhecida'
  const [inteiro, decimal = ''] = valor.split(',')
  return Number(inteiro) * 10_000 + Number(`${decimal}0000`.slice(0, 4))
}

/**
 * Texto do legado → CENTAVOS inteiros, meio para cima.
 *
 * O legado guarda dinheiro com quatro casas e três dos 376 índices usam a terceira
 * (`Ipr_vl_venda` = `7,0699`). Arredondar meio para cima é o que o `round(x, 2)` do
 * T-SQL faz, e é o mesmo critério de `emCentavos` em `custo.ts` — divergir aqui
 * daria um centavo de diferença justamente nas linhas que a conferência mede.
 */
export function centavos(bruto: string): number | 'forma-desconhecida' | null {
  const escalado = quatroCasas(bruto)
  if (escalado === null || escalado === 'forma-desconhecida') return escalado
  return Math.floor((escalado + 50) / 100)
}

/** Um perfil pronto para virar linha de `cost_profiles`. */
export type PerfilTraduzido = {
  /** `Cus_codigo` — a chave que `Ipr_custo` referencia. Não vai para o banco. */
  codigoLegado: string
  /** `for_codigo` — resolvido em `partner_tenant.code` na hora da carga. */
  fornecedor: string
  nome: string
  /** coluna de `cost_profiles` → valor na escala de percentual. */
  percentuais: ReadonlyMap<string, number>
  freteNaCompra: boolean
  ativo: boolean
  /** Só para classificar a conferência — `cost_profiles` não tem onde guardar. */
  tributacaoIcms: string
  icmsPercent: number
}

/** Um índice pronto para virar linha de `price_indexes`. */
export type IndiceTraduzido = {
  fornecedor: string
  /** `Ipr_descricao`, o nome abreviado (nvarchar(20)). SEM destino no banco. */
  descricao: string
  /** O perfil apontado, pelo NOME — é por ele que o SQL resolve o `cost_profile_id`. */
  perfilNome: string
  valor: number
  ativo: boolean
}

export type Rejeitada = {
  arquivo: string
  linha: number
  chave: string
  motivo: string
}

export type FornecedorAmbiguo = {
  fornecedor: string
  linhas: { descricao: string; valor: number; ativo: boolean }[]
}

export type RelatorioDePrecos = {
  perfisLidos: number
  indicesLidos: number
  perfis: PerfilTraduzido[]
  indices: IndiceTraduzido[]
  rejeitadas: Rejeitada[]
  /** Fornecedores com mais de um índice — nenhum deles entra. Ver o cabeçalho. */
  ambiguos: FornecedorAmbiguo[]
  indicesForaPorAmbiguidade: number
  /** Perfis que nenhum índice referencia — entram assim mesmo; são condição sem preço. */
  perfisSemIndice: number
  fornecedoresSemIndice: number
  /** Perfil com nome vazio: cabe na chave, mas ninguém o acha pela tela. */
  perfisSemNome: number
  colunasSemDestino: { arquivo: string; coluna: string }[]
  /** `Cus_TributacaoICMS` → quantos perfis. O que fecha o buraco do contador. */
  ramosDeIcms: Map<string, number>
  /** Fornecedores distintos que a carga precisa achar em `partner_tenant`. */
  fornecedores: string[]
}

/**
 * O mapa aplicado às duas fontes, com as guardas entre elas.
 *
 * A ordem importa: o perfil é traduzido primeiro porque o índice depende dele —
 * um índice cujo perfil foi REJEITADO não pode entrar, senão o `cost_profile_id`
 * ficaria nulo e o índice apontaria para lugar nenhum. `NULL` ali é legítimo
 * (fornecedor sem cascata), e é justamente por ser legítimo que ele não pode ser
 * também o sintoma de uma linha perdida: os dois casos ficariam indistinguíveis
 * no banco.
 */
export function traduzirPrecos(fonte: FonteDePrecos): RelatorioDePrecos {
  const rejeitadas: Rejeitada[] = []
  const perfis: PerfilTraduzido[] = []
  const ramosDeIcms = new Map<string, number>()
  let perfisSemNome = 0

  /** `Cus_codigo` → perfis com esse código. Lista, porque o legado repete o `0`. */
  const porCodigo = new Map<string, PerfilTraduzido[]>()
  /** `fornecedor nome` — a chave de `uq_cost_profiles_nome`, conferida ANTES do banco. */
  const nomesUsados = new Set<string>()

  for (const [i, linha] of fonte.perfis.entries()) {
    const numeroDaLinha = i + 2
    const codigo = (linha.Cus_codigo ?? '').trim()
    const fornecedor = (linha.for_codigo ?? '').trim()
    const nome = (linha.Cus_Nome ?? '').trim()
    const chave = `Cus_codigo ${codigo || '(vazio)'}`
    const rejeitar = (motivo: string): void => {
      rejeitadas.push({ arquivo: ARQUIVO_CUSTO, linha: numeroDaLinha, chave, motivo })
    }

    if (fornecedor === '') {
      rejeitar('sem `for_codigo` — não há fornecedor a que pendurar a condição')
      continue
    }
    if (nome.length > TETO_DO_NOME) {
      rejeitar(`nome com ${nome.length} caracteres; \`name\` é varchar(${TETO_DO_NOME})`)
      continue
    }
    if (nomesUsados.has(`${fornecedor} ${nome}`)) {
      rejeitar(`já há um perfil "${nome}" no fornecedor ${fornecedor} (uq_cost_profiles_nome)`)
      continue
    }

    const percentuais = new Map<string, number>()
    let recusada = false
    for (const [origem, destino] of PERCENTUAIS_DO_PERFIL) {
      const valor = quatroCasas(linha[origem] ?? '')
      if (valor === 'forma-desconhecida') {
        rejeitar(
          `${origem} = ${JSON.stringify(linha[origem])} não é número que este leitor saiba ler`,
        )
        recusada = true
        break
      }
      // Vazio é zero AQUI, e só aqui: a coluna é `NOT NULL DEFAULT 0` no destino, e
      // "não preenchido" num percentual de cascata significa "não desconta".
      const escalado = valor ?? 0
      if (escalado > PERCENTUAL_TOTAL) {
        rejeitar(`${origem} = ${linha[origem]} passa de 100%; ck_cost_profiles_percentuais recusa`)
        recusada = true
        break
      }
      percentuais.set(destino, escalado)
    }
    if (recusada) continue

    const icms = quatroCasas(linha.Cus_Icms ?? '')
    const perfil: PerfilTraduzido = {
      codigoLegado: codigo,
      fornecedor,
      nome,
      percentuais,
      // `True`/`False` do dump. Medido: os 385 são `False` ou vazio — o legado
      // nunca ligou frete-na-compra, e a flag entra assim mesmo porque a coluna
      // existe e o dia em que alguém a ligar pela tela não é hoje.
      freteNaCompra: (linha.Cus_FreteemCompra ?? '') === 'True',
      ativo: ehAtivo(linha.Cus_situacao),
      tributacaoIcms: (linha.Cus_TributacaoICMS ?? '').trim(),
      icmsPercent: icms === 'forma-desconhecida' || icms === null ? 0 : icms,
    }
    if (nome === '') perfisSemNome++
    nomesUsados.add(`${fornecedor} ${nome}`)
    perfis.push(perfil)
    const rotulo = perfil.tributacaoIcms === '' ? '(vazio)' : perfil.tributacaoIcms
    ramosDeIcms.set(rotulo, (ramosDeIcms.get(rotulo) ?? 0) + 1)
    porCodigo.set(codigo, [...(porCodigo.get(codigo) ?? []), perfil])
  }

  // ---------------------------------------------------------------------------
  // Os índices. Cada um resolve o perfil ANTES de existir como candidato.
  // ---------------------------------------------------------------------------
  const candidatos: IndiceTraduzido[] = []
  const perfisReferenciados = new Set<string>()

  for (const [i, linha] of fonte.indices.entries()) {
    const numeroDaLinha = i + 2
    const fornecedor = (linha.for_codigo ?? '').trim()
    const descricao = (linha.Ipr_descricao ?? '').trim()
    const codigoDoPerfil = (linha.Ipr_custo ?? '').trim()
    const chave = `${fornecedor}/${descricao || '(sem descrição)'}`
    const rejeitar = (motivo: string): void => {
      rejeitadas.push({ arquivo: ARQUIVO_INDICE, linha: numeroDaLinha, chave, motivo })
    }

    if (fornecedor === '') {
      rejeitar('sem `for_codigo`')
      continue
    }

    const valor = quatroCasas(linha.Ipr_Indice ?? '')
    if (valor === 'forma-desconhecida') {
      rejeitar(`Ipr_Indice = ${JSON.stringify(linha.Ipr_Indice)} não é número legível`)
      continue
    }
    if (valor === null || valor <= 0) {
      // `ck_price_indexes_valor_positivo`. Zero zeraria em silêncio todo preço
      // daquele fornecedor; `1,0000` (16 no legado) é válido e passa.
      rejeitar(`Ipr_Indice = ${JSON.stringify(linha.Ipr_Indice ?? '')} não é maior que zero`)
      continue
    }

    const apontados = porCodigo.get(codigoDoPerfil) ?? []
    if (apontados.length === 0) {
      rejeitar(
        `Ipr_custo ${codigoDoPerfil || '(vazio)'} não casa com perfil importável — ` +
          'sem ele o índice entraria com `cost_profile_id` nulo, indistinguível de ' +
          'fornecedor sem cascata',
      )
      continue
    }
    if (apontados.length > 1) {
      // `Cus_codigo` não é PK no legado: o código `0` aparece duas vezes. Medido:
      // nenhum índice aponta para ele. A guarda fica porque a próxima extração pode
      // repetir outro código, e escolher o primeiro daria um perfil por sorteio.
      rejeitar(`Ipr_custo ${codigoDoPerfil} casa com ${apontados.length} perfis`)
      continue
    }
    const perfil = apontados[0] as PerfilTraduzido
    if (perfil.fornecedor !== fornecedor) {
      // A FK composta de `price_indexes` liga (tenant, cost_profile_id) e NÃO
      // confere o fornecedor — o índice do fornecedor A com o perfil do B entraria
      // e o custo sairia da negociação errada. Medido: 0 casos.
      rejeitar(
        `o perfil ${codigoDoPerfil} é do fornecedor ${perfil.fornecedor}, e o índice é do ${fornecedor}`,
      )
      continue
    }

    perfisReferenciados.add(perfil.codigoLegado)
    candidatos.push({
      fornecedor,
      descricao,
      perfilNome: perfil.nome,
      valor,
      ativo: ehAtivo(linha.Ipr_situacao),
    })
  }

  // ---------------------------------------------------------------------------
  // `uq_price_indexes_supplier`: um por fornecedor. Ver o cabeçalho.
  // ---------------------------------------------------------------------------
  const porFornecedor = new Map<string, IndiceTraduzido[]>()
  for (const c of candidatos) {
    porFornecedor.set(c.fornecedor, [...(porFornecedor.get(c.fornecedor) ?? []), c])
  }
  const indices: IndiceTraduzido[] = []
  const ambiguos: FornecedorAmbiguo[] = []
  let indicesForaPorAmbiguidade = 0
  for (const [fornecedor, lista] of porFornecedor) {
    if (lista.length === 1) {
      indices.push(lista[0] as IndiceTraduzido)
      continue
    }
    indicesForaPorAmbiguidade += lista.length
    ambiguos.push({
      fornecedor,
      linhas: lista.map((l) => ({ descricao: l.descricao, valor: l.valor, ativo: l.ativo })),
    })
  }
  ambiguos.sort(
    (a, b) => b.linhas.length - a.linhas.length || a.fornecedor.localeCompare(b.fornecedor),
  )

  // ---------------------------------------------------------------------------
  // O inventário do que NÃO tem destino — o mesmo papel que `divergido:` cumpre.
  // ---------------------------------------------------------------------------
  const comDestinoNoCusto = new Set([...PERCENTUAIS_DO_PERFIL.keys(), ...OUTROS_DESTINOS.keys()])
  const comDestinoNoIndice = new Set(DESTINOS_DO_INDICE.keys())
  const colunasSemDestino = [
    ...fonte.colunasDeCusto
      .filter((c) => !comDestinoNoCusto.has(c))
      .map((coluna) => ({ arquivo: ARQUIVO_CUSTO, coluna })),
    ...fonte.colunasDeIndice
      .filter((c) => !comDestinoNoIndice.has(c))
      .map((coluna) => ({ arquivo: ARQUIVO_INDICE, coluna })),
  ]

  const fornecedoresComIndice = new Set(candidatos.map((c) => c.fornecedor))
  const fornecedores = [...new Set(perfis.map((p) => p.fornecedor))].sort((a, b) =>
    a.localeCompare(b, 'pt-BR', { numeric: true }),
  )

  return {
    perfisLidos: fonte.perfis.length,
    indicesLidos: fonte.indices.length,
    perfis,
    indices,
    rejeitadas,
    ambiguos,
    indicesForaPorAmbiguidade,
    perfisSemIndice: perfis.filter((p) => !perfisReferenciados.has(p.codigoLegado)).length,
    fornecedoresSemIndice: fornecedores.filter((f) => !fornecedoresComIndice.has(f)).length,
    perfisSemNome,
    colunasSemDestino,
    ramosDeIcms,
    fornecedores,
  }
}

/** O perfil ramifica ICMS? Se sim, a conta daqui não reproduz o custo do legado. */
export function temRamoDeIcms(perfil: PerfilTraduzido): boolean {
  return (
    (RAMOS_DE_ICMS as readonly string[]).includes(perfil.tributacaoIcms) || perfil.icmsPercent !== 0
  )
}

/** Reexportado para o SQL e a conferência não redeclararem a escala. */
/** As colunas que o extrator exige — reexportadas para a bateria não duplicar a lista. */
export { COLUNAS_DE_CUSTO, COLUNAS_DE_INDICE, INDICE_NEUTRO, PERCENTUAL_TOTAL }
