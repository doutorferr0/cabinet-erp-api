/**
 * `/api/roles` e `/api/permissions` — o CRUD de papéis (issue #84, fases 2/3).
 *
 * A fase 1 trouxe o modelo (catálogo fixo no código, `org_roles` e
 * `org_role_permissions` na `0031`) e parou ali de propósito: não havia caminho
 * no contrato, e rota fora do contrato é proibida. `web#292` mergeou
 * (`d80123d95228`) e publicou os dois caminhos — este arquivo é o que eles
 * exigem.
 *
 * ## O que é da ORGANIZAÇÃO, e o que isso muda
 *
 * As duas tabelas não têm `tenant_id`: papel é da organização, e quem o recorta
 * por empresa é o VÍNCULO (`employee_company.role`). Logo não há RLS aqui, e
 * nenhuma consulta deste arquivo é recortada por política — o que também quer
 * dizer que um erro aqui vaza para todas as empresas do grupo de uma vez. É o
 * mesmo peso de `catalog_lookups`, e é por isso que a matriz exige
 * `colaboradores:gerenciar`: nenhum papel montado por checkbox o tem, então na
 * prática só `owner` e `admin` escrevem.
 *
 * ## As três recusas, e por que cada uma tem o código que tem
 *
 *   **409 `papel-de-sistema`** — `owner` e `admin` não se editam nem se
 *   desativam. Não é 403: quem pede TEM a permissão; o que recusa é o recurso.
 *   O banco repete a trava (`ck_org_roles_sistema_sempre_ativo`, `0032`) porque
 *   a borda pode ganhar um caminho que ninguém previu.
 *
 *   **409 `codigo-ja-cadastrado`** — nome repetido. O contrato promete o nome
 *   único na organização; a unicidade real é do índice
 *   `ux_org_roles_name` (`lower(btrim(name))`), e este handler a confere antes
 *   só para responder o 409 em vez do 500 de constraint.
 *
 *   **400 `campos-invalidos` com `fields[]` em `permissions`** — chave fora do
 *   catálogo publicado. "Publicada" e "aceita" são a MESMA lista
 *   (`PERMISSOES_PUBLICADAS`), e não duas que combinam por enquanto: é isso que
 *   mantém `sistema:administrar` fora do alcance de um papel montado.
 *
 * ## `PUT` substitui o papel INTEIRO
 *
 * Regra do contrato para todo `PUT` deste projeto, e aqui ela tem consequência:
 * `permissions` que vier é o conjunto FINAL. Desmarcar caixa precisa ter efeito,
 * e corpo que só soma nunca tira permissão. Daí o `DELETE` no `GRANT` de
 * `org_role_permissions` (`0032`) — são linhas de ligação, não histórico.
 */

import { and, eq, ne, sql } from 'drizzle-orm'
import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { type BancoTipado, bancoTipado, esquema } from '../../core/db/tipado.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import { catalogoDePermissoes, ehPermissaoPublicada } from './catalogo.ts'

/**
 * A whitelist de ordenação, copiada da DESCRIÇÃO do parâmetro no contrato
 * ("Whitelist: `name`, `active`"). `tests/ordenaveis-do-contrato.test.ts` cobra
 * a igualdade — campo a mais aqui é tão defeito quanto campo a menos.
 *
 * Sem `filters`: o contrato não os declara nesta operação, e o que o contrato
 * não declara o recurso não oferece.
 */
export const CAMPOS_DE_PAPEL: MapaDeCampos = {
  name: { coluna: 'name', variante: 'text' },
  active: { coluna: 'active', variante: 'boolean' },
}

type CorpoDePapel = {
  name?: string | null
  description?: string | null
  permissions?: unknown
  active?: unknown
}

type LinhaDePapel = {
  id: string
  name: string
  description: string | null
  kind: string
  grants_all: boolean
  active: boolean
}

export function rotasDePapeis(): Record<string, RouteHandlerMethod> {
  return {
    ListPermissions: async (_req, reply) => {
      // Não passa pelo banco: o catálogo é do CÓDIGO, e é isso que o contrato
      // publica ("o front nunca o escreve à mão: quem enumera é este catálogo").
      // Não é `PagedResult` — não há página nem total a paginar.
      return reply.send(catalogoDePermissoes())
    },

    ListRoles: async (req, reply) => {
      // COMPÕE `src/core/listagem/` em vez de reimplementar: página, teto,
      // `sortBy` e `filters` são regra de FRONTEIRA, e fronteira em duas cópias
      // vira duas fronteiras. É o core que devolve `ordenacao-invalida`,
      // `paginacao-invalida` e o `filtro-invalido` de quem manda `filters` numa
      // operação que o contrato não declara com ele — os três em 400, e nenhum
      // aparado em silêncio.
      //
      // O recorte é calculado ANTES de olhar a sessão: `sortBy` inválido é 400
      // mesmo sem empresa ativa, senão o mesmo pedido errado responderia 400
      // numa sessão e 200 vazio na outra.
      const recorte = recortar(req.query as PedidoDeLista, {
        campos: CAMPOS_DE_PAPEL,
        buscaEm: ['name'],
        ordemPadrao: 'name',
      })
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDePapel & { total: string }>(
        `SELECT count(*) OVER () AS total, id, name, description, kind, grants_all, active
           FROM org_roles
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      const contagens = await contarPermissoes(bancoTipado(req.db))
      return reply.send({
        rows: rows.map((l) => paraLinhaDto(l, contagens)),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo.
        total: Number(rows[0]?.total ?? 0),
      })
    },

    GetRole: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const banco = bancoTipado(cliente)
      const papel = await lerPapel(banco, id)
      if (papel === undefined) throw naoEncontrado('Papel não encontrado.')
      return reply.send(await paraDetalheDto(banco, papel))
    },

    CreateRole: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const corpo = req.body as CorpoDePapel
      const banco = bancoTipado(cliente)
      const { nome, descricao, permissoes, ativo } = await conferirCorpo(banco, corpo, null)

      // `kind: 'custom'` sempre: `system` e `template` são marcas do SERVIDOR e
      // não entram no corpo — o contrato as deixou de fora de propósito, e papel
      // que se declarasse de sistema pelo corpo burlaria a recusa de edição.
      const criado = await banco
        .insert(esquema.org_roles)
        .values({
          slug: await slugLivre(banco, nome),
          name: nome,
          description: descricao,
          kind: 'custom',
          grants_all: false,
          active: ativo,
        })
        .returning({
          id: esquema.org_roles.id,
          name: esquema.org_roles.name,
          description: esquema.org_roles.description,
          kind: esquema.org_roles.kind,
          grants_all: esquema.org_roles.grants_all,
          active: esquema.org_roles.active,
        })
      const papel = criado[0] as LinhaDePapel
      await gravarPermissoes(banco, papel.id, permissoes)
      // DOIS rastros, e é o caso que justifica `auditar` poder ser chamado mais
      // de uma vez: a linha em `org_roles` é o nome do papel, e o PODER dele
      // mora em `org_role_permissions`. Um rastro só diria que um papel nasceu,
      // sem dizer o que ele pode — e é justamente o que ele pode que se quer
      // auditar. `linhaId: null` porque não há uma linha: há um conjunto.
      auditar(req)
      auditar(req, {
        tabela: 'org_role_permissions',
        linhaId: null,
        acao: 'create',
        detalhe: { roleId: papel.id, permissoes },
      })
      return reply.code(201).send(await paraDetalheDto(banco, papel))
    },

    UpdateRole: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDePapel
      const banco = bancoTipado(cliente)

      const atual = await lerPapel(banco, id)
      if (atual === undefined) throw naoEncontrado('Papel não encontrado.')
      // A recusa vem ANTES da validação do corpo: um `owner` com corpo inválido
      // é 409, não 400 — o que impede a alteração é o recurso, e dizer "campo
      // errado" mandaria o admin consertar um corpo que não seria aceito de
      // jeito nenhum.
      if (atual.kind === 'system') {
        throw conflito('Papel de sistema não é editável nem desativável.', TIPO.papelDeSistema)
      }
      const { nome, descricao, permissoes, ativo } = await conferirCorpo(banco, corpo, id)

      await banco
        .update(esquema.org_roles)
        .set({ name: nome, description: descricao, active: ativo, updated_at: sql`now()` })
        .where(eq(esquema.org_roles.id, id))
      // Substitui o conjunto INTEIRO — apaga e regrava. Ver o cabeçalho.
      await banco
        .delete(esquema.org_role_permissions)
        .where(eq(esquema.org_role_permissions.role_id, id))
      await gravarPermissoes(banco, id, permissoes)
      // O conjunto de permissões é SUBSTITUÍDO inteiro (apaga e regrava), então
      // o rastro carrega o conjunto que ficou. Sem ele, "este papel ganhou
      // `colaboradores:gerenciar` em algum momento" é pergunta sem resposta.
      auditar(req)
      auditar(req, {
        tabela: 'org_role_permissions',
        linhaId: null,
        acao: 'replace',
        detalhe: { roleId: id, permissoes },
      })

      const depois = await lerPapel(banco, id)
      return reply.send(await paraDetalheDto(banco, depois as LinhaDePapel))
    },
  }
}

// --- leitura -------------------------------------------------------------------

async function lerPapel(banco: BancoTipado, id: string): Promise<LinhaDePapel | undefined> {
  const linhas = await banco
    .select({
      id: esquema.org_roles.id,
      name: esquema.org_roles.name,
      description: esquema.org_roles.description,
      kind: esquema.org_roles.kind,
      grants_all: esquema.org_roles.grants_all,
      active: esquema.org_roles.active,
    })
    .from(esquema.org_roles)
    .where(eq(esquema.org_roles.id, id))
    .limit(1)
  return linhas[0]
}

async function permissoesDe(banco: BancoTipado, id: string): Promise<string[]> {
  const linhas = await banco
    .select({ permission: esquema.org_role_permissions.permission })
    .from(esquema.org_role_permissions)
    .where(eq(esquema.org_role_permissions.role_id, id))
  return linhas.map((l) => l.permission).sort()
}

/** `role_id` → quantas ações ele concede. Uma consulta para a página inteira. */
async function contarPermissoes(banco: BancoTipado): Promise<Map<string, number>> {
  const linhas = await banco
    .select({
      role_id: esquema.org_role_permissions.role_id,
      n: sql<string>`count(*)`,
    })
    .from(esquema.org_role_permissions)
    .groupBy(esquema.org_role_permissions.role_id)
  return new Map(linhas.map((l) => [l.role_id, Number(l.n)]))
}

// --- escrita -------------------------------------------------------------------

async function gravarPermissoes(
  banco: BancoTipado,
  id: string,
  permissoes: string[],
): Promise<void> {
  if (permissoes.length === 0) return
  await banco
    .insert(esquema.org_role_permissions)
    .values(permissoes.map((permission) => ({ role_id: id, permission })))
}

/**
 * O `slug` de um papel criado pelo admin.
 *
 * Ele existe porque `employee_company.role` aponta para ele por FK (`0031`) —
 * não é enfeite, é a chave do vínculo. Derivado do nome e desambiguado por
 * sufixo: dois papéis podem ter nomes que colapsam no mesmo slug sem que os
 * NOMES sejam iguais ("Vendedor externo" e "Vendedor Externo!" já são barrados
 * pelo índice de nome, mas "Vendedor/externo" e "Vendedor externo" não).
 */
async function slugLivre(banco: BancoTipado, nome: string): Promise<string> {
  const base =
    nome
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'papel'
  const usados = new Set(
    (await banco.select({ slug: esquema.org_roles.slug }).from(esquema.org_roles)).map(
      (l) => l.slug,
    ),
  )
  if (!usados.has(base)) return base
  for (let n = 2; n < 1000; n++) {
    const tentativa = `${base}-${n}`
    if (!usados.has(tentativa)) return tentativa
  }
  throw new Error(`não foi possível derivar slug livre de "${nome}"`)
}

// --- validação -----------------------------------------------------------------

type CorpoValidado = {
  nome: string
  descricao: string | null
  permissoes: string[]
  ativo: boolean
}

/**
 * `ignorar` é o id do papel que está sendo alterado — sem ele, o `PUT` que não
 * muda o nome acusaria conflito consigo mesmo.
 */
async function conferirCorpo(
  banco: BancoTipado,
  corpo: CorpoDePapel,
  ignorar: string | null,
): Promise<CorpoValidado> {
  const erros: ErroDeCampo[] = []

  const nome = corpo.name?.trim()
  if (!nome) erros.push({ path: 'name', message: 'Informe o nome do papel.' })

  if (!Array.isArray(corpo.permissions)) {
    erros.push({ path: 'permissions', message: 'Informe as permissões do papel.' })
  } else {
    // Uma mensagem por chave desconhecida, e não uma genérica: o contrato manda
    // `fields[]` para que a tela aponte O QUE recusar, e "permissões inválidas"
    // faz o admin conferir doze caixas para achar a errada.
    for (const chave of corpo.permissions) {
      if (typeof chave !== 'string' || !ehPermissaoPublicada(chave)) {
        erros.push({
          path: 'permissions',
          message: `\`${String(chave)}\` não é uma permissão do catálogo.`,
        })
      }
    }
  }

  if (typeof corpo.active !== 'boolean') {
    erros.push({ path: 'active', message: 'Informe se o papel está ativo.' })
  }

  if (erros.length > 0) throw camposInvalidos(erros)

  const repetido = await banco
    .select({ id: esquema.org_roles.id })
    .from(esquema.org_roles)
    .where(
      ignorar === null
        ? eq(sql`lower(btrim(${esquema.org_roles.name}))`, (nome as string).toLowerCase())
        : and(
            eq(sql`lower(btrim(${esquema.org_roles.name}))`, (nome as string).toLowerCase()),
            ne(esquema.org_roles.id, ignorar),
          ),
    )
    .limit(1)
  if (repetido[0] !== undefined) {
    throw conflito(`Já existe um papel chamado "${nome}".`, TIPO.codigoJaCadastrado)
  }

  return {
    nome: nome as string,
    descricao: corpo.description?.trim() || null,
    permissoes: [...new Set(corpo.permissions as string[])],
    ativo: corpo.active as boolean,
  }
}

function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

// --- DTO -----------------------------------------------------------------------

/**
 * `system` e `template` saem de `kind`, e `permissionCount` do papel de sistema é
 * o catálogo INTEIRO: `grants_all` não guarda linha nenhuma em
 * `org_role_permissions`, e devolver zero faria a tela dizer que o Proprietário
 * não pode nada.
 */
function paraLinhaDto(linha: LinhaDePapel, contagens: Map<string, number>): object {
  return {
    id: linha.id,
    name: linha.name,
    description: linha.description,
    system: linha.kind === 'system',
    template: linha.kind === 'factory',
    active: linha.active,
    permissionCount: linha.grants_all
      ? catalogoDePermissoes().modules.reduce((n, m) => n + m.permissions.length, 0)
      : (contagens.get(linha.id) ?? 0),
  }
}

async function paraDetalheDto(banco: BancoTipado, linha: LinhaDePapel): Promise<object> {
  const permissoes = linha.grants_all
    ? catalogoDePermissoes().modules.flatMap((m) => m.permissions.map((p) => p.key))
    : await permissoesDe(banco, linha.id)
  return {
    id: linha.id,
    name: linha.name,
    description: linha.description,
    system: linha.kind === 'system',
    template: linha.kind === 'factory',
    active: linha.active,
    permissionCount: permissoes.length,
    permissions: permissoes,
  }
}

/** Só para a guarda de whitelist: os campos que este recurso aceita ordenar. */
export const ORDENAVEIS = Object.keys(CAMPOS_DE_PAPEL)
