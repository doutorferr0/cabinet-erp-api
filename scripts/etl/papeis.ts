/**
 * A tradução propriamente dita: 7 grupos do Softlux → papéis do Cabinet.
 *
 * ## Papel importado nasce `factory`, nunca `system`
 *
 * `system` implica `grants_all`, e `grants_all` alcança **toda permissão futura**
 * — inclusive as que ainda não foram escritas. Um grupo do legado não pode herdar
 * isso: SUPERVISOR tem escrita em 263 das 287 telas de um sistema que não tem
 * financeiro-do-Cabinet, fiscal-do-Cabinet nem nada do que entrar no ano que vem.
 * Traduzi-lo como `system` seria conceder o futuro por causa do passado. O banco
 * já recusa (`ck_org_roles_grants_all_so_sistema`) e o ETL não tenta.
 *
 * ## Os cinco `slug` da `0031` são território reservado
 *
 * `owner`, `admin`, `operator-full`, `operator-sales` e `viewer` são da migração.
 * SUPERVISOR **não vira `owner`** por mais parecido que o alcance pareça: `owner`
 * é papel de SISTEMA, a `0031` é a dona dele, e um ETL que reescrevesse essa
 * linha estaria alterando o papel em que os vínculos existentes se apoiam.
 * Por isso o prefixo `softlux-`: ele diz de onde o papel veio e garante, por
 * construção, que a zona de um não encosta na do outro.
 *
 * ## Colisão de NOME reprova antes de escrever
 *
 * `ux_org_roles_name` é único sobre `lower(btrim(name))`. Dois grupos do legado
 * com o mesmo nome, ou um grupo que colida com um template, fariam o `INSERT`
 * estourar no meio da carga — com parte dos papéis já dentro. Conferir antes é a
 * diferença entre "recusou sem tocar no banco" e "deixou o banco pela metade",
 * que é a mesma razão pela qual `semear-producao.ts` lê o ambiente inteiro antes
 * de abrir conexão.
 */

import type { Permissao } from '../../src/core/auth/permissoes.ts'
import { TEMPLATES } from '../../src/core/auth/permissoes.ts'
import { escreve, type OpcaoDoLegado, type RbacDoLegado } from './legado.ts'
import { MAPA } from './mapa-rbac.ts'

/** Marca a procedência no `slug` e mantém a zona separada da `0031`. */
const PREFIXO = 'softlux-'

/** `org_roles.slug` é `varchar(50)`; `name`, `varchar(80)`. */
const LIMITE_SLUG = 50
const LIMITE_NOME = 80

export type PapelTraduzido = {
  slug: string
  nome: string
  ativo: boolean
  permissoes: Permissao[]
  /** De onde cada permissão veio — o rastro que torna a revisão possível. */
  origem: Map<Permissao, string[]>
  /** Telas com escrita que não acharam destino neste papel. */
  semDestino: OpcaoDoLegado[]
  /** Quantas telas do legado o grupo escrevia, ao todo. */
  telasComEscrita: number
}

export type Traducao = {
  papeis: PapelTraduzido[]
  /** Telas com escrita em ALGUM grupo e sem destino em lugar nenhum. */
  inventario: OpcaoDoLegado[]
  /** Telas que o mapa cobre e que nenhum grupo escreve — mapa sobrando. */
  mapaOcioso: string[]
}

/**
 * `SUPERVISOR` → `softlux-supervisor`.
 *
 * A decomposição NFD antes de cortar os acentos faz `ADMINISTRAÇÃO` virar
 * `administracao` em vez de `administrao` — sem ela, o `Ç` não vira `c`, some.
 */
export function slugificar(descricao: string): string {
  const base = descricao
    .normalize('NFD')
    // A faixa de marcas combinantes, por escape: `Ç` decomposto é `C` + U+0327, e
    // é esse segundo caractere que sai. Escrito literalmente, o range viraria
    // dois acentos soltos no fonte — invisíveis na revisão e frágeis na cópia.
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${PREFIXO}${base}`.slice(0, LIMITE_SLUG)
}

/** Preposição no meio do nome fica minúscula; no começo, não. */
const ATONAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'na', 'no', 'ou'])

/**
 * `VENDAS SP` → `Vendas SP`. Caixa alta inteira é grito na tela de papéis.
 *
 * Palavra curta que já era toda maiúscula é preservada: `SP` é sigla, e
 * `Sp` seria a correção transformando o dado em outro dado.
 */
export function humanizar(descricao: string): string {
  const palavras = descricao.trim().split(/\s+/).filter(Boolean)
  const nome = palavras
    .map((palavra, i) => {
      const ehSigla = palavra.length <= 3 && palavra === palavra.toLocaleUpperCase('pt-BR')
      if (ehSigla && /\p{L}/u.test(palavra)) return palavra
      const minuscula = palavra.toLocaleLowerCase('pt-BR')
      if (i > 0 && ATONAS.has(minuscula)) return minuscula
      return minuscula.charAt(0).toLocaleUpperCase('pt-BR') + minuscula.slice(1)
    })
    .join(' ')
  return nome.slice(0, LIMITE_NOME)
}

export function traduzir(rbac: RbacDoLegado): Traducao {
  const porId = new Map<string, OpcaoDoLegado[]>()
  for (const o of rbac.opcoes) {
    const lista = porId.get(o.id)
    if (lista) lista.push(o)
    else porId.set(o.id, [o])
  }

  const semDestinoGeral = new Map<string, OpcaoDoLegado>()
  const idsAlcancados = new Set<string>()

  const papeis = rbac.grupos.map((grupo) => {
    const concessoes = rbac.concessoes.filter((c) => c.grupo === grupo.codigo && escreve(c.acoes))

    const permissoes = new Set<Permissao>()
    const origem = new Map<Permissao, string[]>()
    // Por `chave`, não por posição: o `id` 281 tem DUAS linhas idênticas no dump,
    // e contá-las duas vezes faria o total do papel (212) não bater com o
    // inventário geral (211) sem que nada estivesse errado — número que não fecha
    // é número que ninguém confia depois.
    const semDestino = new Map<string, OpcaoDoLegado>()
    // Um `id` pode ter duas linhas em `sispermissao` para o mesmo grupo (o dump
    // repete 8 pares); contar telas por `id` distinto evita inflar o número.
    const vistos = new Set<string>()

    for (const c of concessoes) {
      if (vistos.has(c.opcaoId)) continue
      vistos.add(c.opcaoId)

      const traducao = MAPA.get(c.opcaoId)
      const opcoes = porId.get(c.opcaoId) ?? []
      if (!traducao) {
        for (const o of opcoes) {
          semDestino.set(o.chave, o)
          semDestinoGeral.set(o.chave, o)
        }
        continue
      }
      idsAlcancados.add(c.opcaoId)
      permissoes.add(traducao.permissao)
      const lista = origem.get(traducao.permissao) ?? []
      lista.push(traducao.rotulo)
      origem.set(traducao.permissao, lista)
    }

    return {
      slug: slugificar(grupo.descricao),
      nome: humanizar(grupo.descricao),
      ativo: grupo.ativo,
      // Ordem estável: o mesmo dump gera o mesmo SQL, e o `diff` de duas
      // execuções mostra mudança de dado, nunca de ordenação.
      permissoes: [...permissoes].sort(),
      origem,
      semDestino: [...semDestino.values()],
      telasComEscrita: vistos.size,
    }
  })

  const mapaOcioso = [...MAPA.keys()].filter((id) => !idsAlcancados.has(id))

  return {
    papeis,
    inventario: [...semDestinoGeral.values()].sort((a, b) =>
      a.caminho.localeCompare(b.caminho, 'pt-BR'),
    ),
    mapaOcioso,
  }
}

export type Colisao = { slug: string; nome: string; contra: string }

/**
 * As três colisões que impediriam a carga, conferidas antes de qualquer escrita.
 *
 * Contra os templates da `0031` e entre os próprios papéis traduzidos — nos dois
 * casos por `slug` e por nome normalizado, porque o banco tem índice único nos
 * dois e recusaria só na hora do `INSERT`.
 */
export function colisoes(papeis: readonly PapelTraduzido[]): Colisao[] {
  const achadas: Colisao[] = []
  const normal = (s: string) => s.trim().toLowerCase()

  const slugsDeSistema = new Map(TEMPLATES.map((t) => [t.slug, t]))
  const nomesDeSistema = new Map(TEMPLATES.map((t) => [normal(t.nome), t]))

  const slugsVistos = new Map<string, string>()
  const nomesVistos = new Map<string, string>()

  for (const p of papeis) {
    if (slugsDeSistema.has(p.slug)) {
      achadas.push({ slug: p.slug, nome: p.nome, contra: `o slug do template "${p.slug}" (0031)` })
    }
    const deSistema = nomesDeSistema.get(normal(p.nome))
    if (deSistema) {
      achadas.push({
        slug: p.slug,
        nome: p.nome,
        contra: `o nome do template "${deSistema.nome}" (0031) — ux_org_roles_name`,
      })
    }

    const outroSlug = slugsVistos.get(p.slug)
    if (outroSlug) {
      achadas.push({ slug: p.slug, nome: p.nome, contra: `o grupo "${outroSlug}", mesmo slug` })
    }
    slugsVistos.set(p.slug, p.nome)

    const outroNome = nomesVistos.get(normal(p.nome))
    if (outroNome) {
      achadas.push({ slug: p.slug, nome: p.nome, contra: `o grupo "${outroNome}", mesmo nome` })
    }
    nomesVistos.set(normal(p.nome), p.nome)
  }

  return achadas
}
