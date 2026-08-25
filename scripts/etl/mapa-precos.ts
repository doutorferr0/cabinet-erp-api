/**
 * ESTÁGIO 2 — MAPEAR. Coluna de `Custo` → coluna de `cost_profiles`, e
 * `Indice_preco` → `price_indexes`.
 *
 * **O mapa é DADO, como nas duas fases anteriores** — e desta vez ele nem sequer
 * é uma decisão deste ETL: o `contracts/openapi-v1.json` NOMEIA a coluna do
 * legado na descrição de cada campo (`ipiPercent` "IPI do fornecedor
 * (`Cus_IPI`)", `cardPercent` "Taxa de cartão (`Cus_PorcCartao`)", e assim por
 * diante, nos 17 campos). O mapa abaixo é a transcrição dessas 17 frases. Onde o
 * contrato não nomeia coluna, não há linha aqui — inventar a correspondência
 * seria escolher, sem fonte, de onde o número vem.
 *
 * `tests/etl-precos.test.ts` confere a transcrição contra o próprio contrato: se
 * o front renomear a coluna citada, o teste fica vermelho nomeando o campo em vez
 * de a carga passar a gravar no lugar errado.
 *
 * ## O que este mapa se recusa a decidir
 *
 * **Fornecedor com mais de um índice no legado não recebe índice nenhum.** A
 * fonte tem 376 índices para 216 `for_codigo`: ILUMINAR tem quatro tabelas
 * (normal, especial, "preço 2", slot/gap), BLUMENOX três, OSRAM três. O contrato
 * é explícito no outro sentido — `PriceIndexDto.supplierId` diz "**Um índice por
 * fornecedor por empresa**" — e a `0082` o grava em
 * `uq_price_indexes_supplier`. Os dois estão coerentes entre si e ambos
 * divergem da fonte, o que faz disto uma decisão de MODELO, não de carga:
 * escolher qual das quatro tabelas da ILUMINAR é "a" tabela mudaria o preço de
 * venda de todo item daquele fornecedor, e ninguém tomou essa decisão. Os 84
 * fornecedores nessa situação saem NOMEADOS no relatório, com os 244 índices que
 * ficaram de fora — que é o inventário de que a decisão precisa.
 *
 * Os PERFIS não têm esse problema: `uq_cost_profiles_nome` é
 * `(tenant, supplier, name)`, e medido não há um único par (`for_codigo`,
 * `Cus_Nome`) repetido nos 385.
 *
 * ## Perfil e índice andam juntos, ou não andam
 *
 * `Ipr_custo` aponta para `Cus_codigo` em 376 de 376 linhas, sempre para um perfil
 * do MESMO fornecedor, e nenhum perfil tem dois índices. Índice cujo perfil foi
 * rejeitado é rejeitado junto: entrar com `cost_profile_id` nulo é dizer "este
 * fornecedor não tem deduções", que é um caso REAL da fonte (por isso a coluna é
 * nulável) e seria mentira aqui. As duas afirmações precisam continuar
 * distinguíveis depois da carga.
 */

import type { DumpDePrecos, IndiceDoLegado, PerfilDoLegado } from './legado-precos.ts'
import { ehVerdadeiro, escalar } from './legado-precos.ts'

/** 100% na escala de 4 casas — o teto do `ck_cost_profiles_percentuais`. */
export const PERCENTUAL_TOTAL = 1_000_000

/** `cost_profiles.name` é `varchar(120)`. Maior `Cus_Nome` medido: 35. */
const TETO_DO_NOME = 120

/** O que a coluna do legado vira. */
type Feitio = 'percentual' | 'booleano'

type Campo = { destino: string; feitio: Feitio }

/**
 * As 17 colunas de `Custo` que o contrato nomeia, na ordem em que ele as declara.
 *
 * `Cus_Icms`, `Cus_TributacaoICMS`, `Cus_MargValAgreg`, `Cus_IcmsDestino`, os
 * nove `Cus_NFo*`, `Cus_Importacao`, `Cus_Cambio`, `Cus_STEmbalagem`,
 * `Cus_ICMSDifAlqIPI` e `Cus_ICMSValorCompra` NÃO estão aqui e a ausência é o
 * ponto: são o ICMS de saída, que `src/modules/precos/custo.ts` declara fora do
 * trilho por depender da decisão do contador (issue #113). Coluna do legado sem
 * destino no Cabinet é CONTADA no relatório — é o mesmo papel das "211 telas sem
 * destino" da fase 1.
 */
export const CAMPOS_DO_PERFIL: ReadonlyMap<string, Campo> = new Map<string, Campo>([
  ['Cus_desconto1', { destino: 'discount1_percent', feitio: 'percentual' }],
  ['Cus_desconto2', { destino: 'discount2_percent', feitio: 'percentual' }],
  ['Cus_desconto3', { destino: 'discount3_percent', feitio: 'percentual' }],
  ['Cus_desconto4', { destino: 'discount4_percent', feitio: 'percentual' }],
  ['Cus_IPI', { destino: 'ipi_percent', feitio: 'percentual' }],
  ['Cus_Embalagens', { destino: 'packaging_percent', feitio: 'percentual' }],
  ['Cus_Financeira', { destino: 'financial_percent', feitio: 'percentual' }],
  ['Cus_Frete', { destino: 'freight_percent', feitio: 'percentual' }],
  ['Cus_outros', { destino: 'other_percent', feitio: 'percentual' }],
  ['Cus_Simples', { destino: 'simples_percent', feitio: 'percentual' }],
  ['Cus_PorcCartao', { destino: 'card_percent', feitio: 'percentual' }],
  ['Cus_CustoFixo', { destino: 'fixed_cost_percent', feitio: 'percentual' }],
  ['Cus_Desconto', { destino: 'cost_discount_percent', feitio: 'percentual' }],
  ['Cus_CreditoICMS', { destino: 'icms_credit_percent', feitio: 'percentual' }],
  ['Cus_CreditoPIS', { destino: 'pis_credit_percent', feitio: 'percentual' }],
  ['Cus_CreditoCOFINS', { destino: 'cofins_credit_percent', feitio: 'percentual' }],
  ['Cus_FreteemCompra', { destino: 'freight_in_purchase', feitio: 'booleano' }],
])

/** Um perfil pronto para virar `INSERT`. */
export type PerfilTraduzido = {
  /** `Cus_codigo`, só para o comentário do SQL e para o relatório. */
  codigo: string
  /** `for_codigo` — vira `partner_tenant.code` na hora da carga. */
  fornecedor: string
  nome: string
  ativo: boolean
  /** coluna de `cost_profiles` → valor já na escala do contrato. */
  valores: ReadonlyMap<string, number | boolean>
}

export type IndiceTraduzido = {
  fornecedor: string
  /** O `name` do perfil a que ele se liga — a carga resolve o id por ele. */
  perfil: string
  indice: number
  ativo: boolean
}

/** Uma linha que não entrou, com o motivo. O relatório é feito destas. */
export type Recusa = {
  /** `Cus_codigo` ou `for_codigo`, conforme o que foi recusado. */
  referencia: string
  descricao: string
  motivo: string
}

export type PrecosTraduzidos = {
  perfis: readonly PerfilTraduzido[]
  indices: readonly IndiceTraduzido[]
  /** Perfis e índices que ficaram de fora, cada um com o porquê. */
  recusas: readonly Recusa[]
  /** Fornecedores com mais de um índice no legado — a decisão que falta. */
  fornecedoresComVariosIndices: readonly { fornecedor: string; tabelas: readonly string[] }[]
  /** Colunas de `Custo` sem destino no Cabinet. Zero aqui seria o mapa parando de medir. */
  colunasSemDestino: readonly string[]
}

export function traduzirPrecos(dump: DumpDePrecos): PrecosTraduzidos {
  const recusas: Recusa[] = []
  const perfis: PerfilTraduzido[] = []

  for (const perfil of dump.perfis) {
    const traduzido = traduzirPerfil(perfil, recusas)
    if (traduzido !== null) perfis.push(traduzido)
  }

  // `Cus_codigo` NÃO é único na fonte: o código `0` aparece duas vezes (o perfil
  // em branco do fornecedor 26 e o "EVOLED" do 55). Um `Map` construído direto
  // dos pares ficaria com o último e resolveria o índice para o perfil errado sem
  // dizer nada — e o preço sairia com a cascata de outro fornecedor. Hoje nenhum
  // dos 376 índices aponta para o `0`, então o que este par de linhas evita não é
  // um defeito vivo: é o defeito que a primeira duplicata COM índice produziria.
  const aceitos = new Map<string, PerfilTraduzido>()
  const codigosAmbiguos = new Set<string>()
  for (const perfil of perfis) {
    if (aceitos.has(perfil.codigo)) codigosAmbiguos.add(perfil.codigo)
    else aceitos.set(perfil.codigo, perfil)
  }

  const { indices, comVarios } = traduzirIndices(dump.indices, aceitos, codigosAmbiguos, recusas)

  return {
    perfis,
    indices,
    recusas,
    fornecedoresComVariosIndices: comVarios,
    colunasSemDestino: colunasSemDestino(dump.perfis),
  }
}

function traduzirPerfil(perfil: PerfilDoLegado, recusas: Recusa[]): PerfilTraduzido | null {
  const recusar = (motivo: string): null => {
    recusas.push({ referencia: `Cus_codigo ${perfil.codigo}`, descricao: perfil.nome, motivo })
    return null
  }

  // `name` é NOT NULL e é metade da chave única. Medido: 1 dos 385 (`Cus_codigo`
  // 0, fornecedor 26) tem o nome em branco, com todas as outras colunas em branco
  // também — a linha que o Delphi grava ao abrir o cadastro e fechar sem digitar.
  // Um nome inventado ("(sem nome)") entraria no banco com cara de condição
  // comercial e ocuparia a única do fornecedor.
  if (perfil.nome === '') return recusar('`Cus_Nome` em branco — o nome é metade da chave única')
  if (perfil.nome.length > TETO_DO_NOME) {
    return recusar(
      `\`Cus_Nome\` tem ${perfil.nome.length} caracteres; o destino aceita ${TETO_DO_NOME}`,
    )
  }
  if (perfil.fornecedor === '')
    return recusar('`for_codigo` em branco — sem fornecedor não há dono')

  const valores = new Map<string, number | boolean>()
  for (const [coluna, campo] of CAMPOS_DO_PERFIL) {
    const bruto = perfil.colunas[coluna] ?? ''
    if (campo.feitio === 'booleano') {
      valores.set(campo.destino, ehVerdadeiro(bruto))
      continue
    }

    let valor: number | null
    try {
      valor = escalar(bruto, coluna)
    } catch (erro) {
      return recusar(erro instanceof Error ? erro.message : String(erro))
    }
    // Vazio não vira zero por conta própria: quem decide é o `DEFAULT 0` da
    // coluna, e a diferença entre "não preenchido" e "preenchido com zero" fica
    // no banco em vez de sumir aqui.
    if (valor === null) continue
    if (valor < 0 || valor > PERCENTUAL_TOTAL) {
      return recusar(
        `${coluna} = ${bruto} está fora de 0..100% — o \`ck_cost_profiles_percentuais\` recusaria a linha inteira`,
      )
    }
    valores.set(campo.destino, valor)
  }

  return {
    codigo: perfil.codigo,
    fornecedor: perfil.fornecedor,
    nome: perfil.nome,
    ativo: perfil.ativo,
    valores,
  }
}

function traduzirIndices(
  linhas: readonly IndiceDoLegado[],
  perfisAceitos: ReadonlyMap<string, PerfilTraduzido>,
  codigosAmbiguos: ReadonlySet<string>,
  recusas: Recusa[],
): {
  indices: IndiceTraduzido[]
  comVarios: { fornecedor: string; tabelas: readonly string[] }[]
} {
  const porFornecedor = new Map<string, IndiceDoLegado[]>()
  for (const linha of linhas) {
    const doFornecedor = porFornecedor.get(linha.fornecedor) ?? []
    doFornecedor.push(linha)
    porFornecedor.set(linha.fornecedor, doFornecedor)
  }

  const indices: IndiceTraduzido[] = []
  const comVarios: { fornecedor: string; tabelas: readonly string[] }[] = []

  for (const [fornecedor, doFornecedor] of porFornecedor) {
    if (doFornecedor.length > 1) {
      const tabelas = doFornecedor.map((i) => i.descricao)
      comVarios.push({ fornecedor, tabelas })
      for (const linha of doFornecedor) {
        recusas.push({
          referencia: `for_codigo ${fornecedor}`,
          descricao: linha.descricao,
          motivo:
            `o fornecedor tem ${doFornecedor.length} índices no legado e o contrato aceita UM ` +
            '— escolher qual vale mudaria o preço de todo item dele',
        })
      }
      continue
    }

    const linha = doFornecedor[0]
    if (linha === undefined) continue
    const recusar = (motivo: string): void => {
      recusas.push({ referencia: `for_codigo ${fornecedor}`, descricao: linha.descricao, motivo })
    }

    if (codigosAmbiguos.has(linha.perfil)) {
      recusar(
        `\`Cus_codigo\` ${linha.perfil} nomeia mais de um perfil na fonte — resolver por ele ` +
          'penduraria este índice na cascata de outro fornecedor',
      )
      continue
    }

    const perfil = perfisAceitos.get(linha.perfil)
    if (perfil === undefined) {
      recusar(
        `o perfil \`Cus_codigo\` ${linha.perfil} não entrou — índice sem perfil entraria como ` +
          '"fornecedor sem deduções", que é um caso real e diferente deste',
      )
      continue
    }
    if (perfil.fornecedor !== fornecedor) {
      recusar(`o perfil ${linha.perfil} é do fornecedor ${perfil.fornecedor}, não deste`)
      continue
    }

    let valor: number | null
    try {
      valor = escalar(linha.indice, 'Ipr_Indice')
    } catch (erro) {
      recusar(erro instanceof Error ? erro.message : String(erro))
      continue
    }
    // `ck_price_indexes_valor_positivo`: índice zero zeraria o preço de todo item
    // daquele fornecedor em silêncio. `10000` (1,0000) passa — são 16 no legado, e
    // a `0082` documenta por que são legítimos.
    if (valor === null || valor <= 0) {
      recusar(`\`Ipr_Indice\` = "${linha.indice}" não é positivo`)
      continue
    }

    indices.push({ fornecedor, perfil: perfil.nome, indice: valor, ativo: linha.ativo })
  }

  return { indices, comVarios }
}

/** As colunas de `Custo` que o mapa não traduz — o inventário do que falta. */
function colunasSemDestino(perfis: readonly PerfilDoLegado[]): string[] {
  const primeiro = perfis[0]
  if (primeiro === undefined) return []
  return Object.keys(primeiro.colunas).filter(
    (c) =>
      !CAMPOS_DO_PERFIL.has(c) &&
      !['Cus_codigo', 'for_codigo', 'Cus_Nome', 'Cus_situacao'].includes(c),
  )
}
