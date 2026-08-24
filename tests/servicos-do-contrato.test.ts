/**
 * SERVIÇO NO CONTRATO: QUEM SERVE CADA MENÇÃO, E O QUE AINDA NÃO SERVE NINGUÉM.
 *
 * A `0034` criou as tabelas de serviço sem uma única rota, porque o contrato
 * ainda não declarava serviço — e este arquivo nasceu como o COBRADOR daquela
 * dívida (issue #101): ele varre o contrato por qualquer menção a serviço e exige
 * que cada achado esteja declarado com motivo.
 *
 * **A dívida venceu.** A `web#308` publicou as três operações e o `serviceItems`
 * dos dois documentos; a api#101 entregou o módulo `src/modules/servicos/`, a aba
 * em `orcamento`/`vendas` e a `0075`, que pôs o cadastro por empresa. Então o
 * arquivo mudou de forma, e não de propósito: onde havia um mapa só (`PENDENTES`)
 * agora há DOIS — `SERVIDO_POR`, que diz qual arquivo atende cada menção, e
 * `PENDENTES`, que continua guardando o que ninguém atende.
 *
 * Esvaziar `PENDENTES` sem pôr nada no lugar teria matado a guarda: o primeiro
 * teste exige que todo achado esteja em UM dos dois mapas, e um mapa vazio com o
 * outro inexistente reprovaria tudo — ou, pior, seria "resolvido" apagando o
 * arquivo. Quem apaga o cobrador fica sem cobrador no dia em que a web publicar
 * `serviceTaxes` ou `serviceGroups`.
 *
 * ## Por que existe, se `cobertura-do-contrato.test.ts` já cobra handler
 *
 * Aquela guarda descobre OPERAÇÃO sem handler. O que ela não vê é CAMPO: quando a
 * web publicou `serviceItems` dentro de `QuoteDetailDto`, as operações de
 * orçamento continuaram existindo, com handler e verdes — enquanto o serializador
 * do Fastify apagaria o campo **em silêncio** na leitura e o handler ignoraria o
 * que veio na escrita. Esse defeito não aparece em teste de rota nenhum.
 *
 * ## Descobre, não afirma ausência
 *
 * A lição da `api#45`: um tripwire que afirmava "nenhum schema `Partner*` tem
 * `contacts`" seguiu verdadeiro quando o contrato publicou contato como
 * SUB-RECURSO, e três rotas ficaram em 501 sem ninguém notar. Por isso aqui não há
 * afirmação sobre forma: a varredura procura QUALQUER menção — caminho,
 * `operationId`, nome de schema e nome de propriedade, em qualquer profundidade.
 *
 * O limite honesto, dito por escrito: a varredura casa pelo radical `service`. Se
 * a web batizar a capacidade de outro nome (`labor`, `workmanship`), este arquivo
 * não a enxerga — mas a operação nova continua caindo em
 * `cobertura-do-contrato.test.ts`, que descobre por `operationId`.
 *
 * ## O que impede `SERVIDO_POR` de virar mentira
 *
 * Declarar "implementado" é barato; por isso o valor não é prosa, é o CAMINHO do
 * arquivo que atende, e um caso confere que o arquivo existe e que ele cita o
 * nome do achado. Renomear `ListServices` sem tocar aqui reprova; apagar o módulo
 * reprova. Não prova que o handler está correto — para isso existe
 * `tests/servicos.test.ts` —, prova que a declaração não é fantasia.
 *
 * ## O contra-caso, que é o que faz o verde valer
 *
 * A varredura roda também contra um contrato de MENTIRA, com rota, schema e
 * propriedade de serviço, e tem de achar os três: "achei zero" pelo motivo errado
 * é o modo de falha que a `api#95` mediu num validador que não compilava schema
 * nenhum.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Quem SERVE cada menção do contrato. Valor = o arquivo que atende, e é ele que o
 * caso confere. Ver "O que impede `SERVIDO_POR` de virar mentira", no cabeçalho.
 */
const SERVIDO_POR: Readonly<Record<string, string>> = {
  'operation:ListServices': 'src/modules/servicos/rotas.ts',
  'operation:CreateService': 'src/modules/servicos/rotas.ts',
  'operation:UpdateService': 'src/modules/servicos/rotas.ts',
  'path:/api/services': 'src/modules/servicos/rotas.ts',
  // O `{id}` do `PUT` — mesmo módulo. Não há `GET` por id, e é decisão do
  // contrato: `ServiceDto` é plano, então a linha da listagem já é o registro.
  'path:/api/services/{id}': 'src/modules/servicos/rotas.ts',
  'schema:ServiceDto': 'src/modules/servicos/rotas.ts',
  'schema:ServiceWriteRequest': 'src/modules/servicos/rotas.ts',
  'schema:PagedResultOfServiceDto': 'src/modules/servicos/rotas.ts',
  // A aba do documento mora no orçamento, e o pedido importa — os quatro
  // sub-DTOs são idênticos campo a campo. Ver o cabeçalho de `servicos.ts`.
  'schema:QuoteServiceItemDto': 'src/modules/orcamento/servicos.ts',
  'schema:QuoteServiceItemWriteRequest': 'src/modules/orcamento/servicos.ts',
  'schema:OrderServiceItemDto': 'src/modules/orcamento/servicos.ts',
  'schema:OrderServiceItemWriteRequest': 'src/modules/orcamento/servicos.ts',
  'prop:QuoteDetailDto.serviceItems': 'src/modules/orcamento/rotas.ts',
  'prop:QuoteWriteRequest.serviceItems': 'src/modules/orcamento/rotas.ts',
  'prop:OrderDetailDto.serviceItems': 'src/modules/vendas/rotas.ts',
  'prop:OrderWriteRequest.serviceItems': 'src/modules/vendas/rotas.ts',
  'prop:QuoteServiceItemDto.serviceId': 'src/modules/orcamento/servicos.ts',
  'prop:QuoteServiceItemWriteRequest.serviceId': 'src/modules/orcamento/servicos.ts',
  'prop:OrderServiceItemDto.serviceId': 'src/modules/orcamento/servicos.ts',
  'prop:OrderServiceItemWriteRequest.serviceId': 'src/modules/orcamento/servicos.ts',
}

/**
 * O que o contrato menciona e NINGUÉM atende, com o motivo e o dono.
 *
 * **Vazio hoje, e o vazio é o resultado da issue #101** — não o estado inicial.
 * Ele volta a encher no dia em que a web publicar a próxima coisa de serviço
 * (tributação por município, grupo de serviço), e o primeiro teste é quem avisa.
 *
 * `Record<achado, motivo>` e não lista de nomes: nome sozinho envelhece mudo —
 * mesma decisão de `tests/inventario-de-501.test.ts`.
 */
const PENDENTES: Readonly<Record<string, string>> = {
  // Herdada do `sync:contract` desta PR, e NAO deste trilho: a reserva tecnica
  // (G8) reparte o valor do documento entre produto e servico para calcular
  // comissao, e `serviceCents` e a metade de servico dessa conta. As tres
  // operacoes de `/api/technical-reserves` respondem 501 — a tabela existe desde
  // a `0044`, o modulo e o trilho G8. Dono: api#118.
  'prop:TechnicalReserveDto.serviceCents':
    'reserva tecnica (G8) reparte produto x servico para apurar comissao; as tres operacoes respondem 501 e a tabela technical_reserves ja existe na 0044. Dono: api#118.',
}

/** Motivo que não explica nada. Entrar aqui é o mesmo que não ter motivo. */
const MOTIVOS_DE_ENFEITE = ['todo', 'to do', 'wip', 'tbd', 'fixme', 'pendente', '-', 'x', '?']

/** Abaixo disto não cabe issue nem causa — é etiqueta, não motivo. */
const TAMANHO_MINIMO_DO_MOTIVO = 20

const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

const RADICAL = /servic/i

type Documento = {
  paths?: Record<string, Record<string, { operationId?: string }>>
  components?: { schemas?: Record<string, unknown> }
}

/**
 * Todo lugar do contrato onde a palavra serviço aparece, rotulado pelo tipo do
 * achado. O rótulo é o que vai para `PENDENTES`, então ele precisa ser estável:
 * `prop:` carrega o schema de origem porque `serviceItems` em `QuoteDetailDto` e
 * em `OrderDetailDto` são duas dívidas, não uma.
 */
function acharMencoesDeServico(contrato: Documento): string[] {
  const achados = new Set<string>()

  for (const [caminho, item] of Object.entries(contrato.paths ?? {})) {
    if (RADICAL.test(caminho)) achados.add(`path:${caminho}`)
    for (const operacao of Object.values(item)) {
      const id = operacao?.operationId
      if (id && RADICAL.test(id)) achados.add(`operation:${id}`)
    }
  }

  for (const [nome, schema] of Object.entries(contrato.components?.schemas ?? {})) {
    if (RADICAL.test(nome)) achados.add(`schema:${nome}`)
    // Caminhada recursiva pelo schema inteiro: `properties` aninhado, dentro de
    // `allOf`, de `oneOf` ou de `items` conta igual. Ler só o primeiro nível
    // deixaria passar o campo que chega embrulhado — e é assim que ele costuma
    // chegar num contrato que compõe DTOs.
    for (const propriedade of propriedadesDe(schema)) {
      if (RADICAL.test(propriedade)) achados.add(`prop:${nome}.${propriedade}`)
    }
  }

  return [...achados].sort()
}

function propriedadesDe(no: unknown): string[] {
  if (no === null || typeof no !== 'object') return []
  if (Array.isArray(no)) return no.flatMap(propriedadesDe)

  const nomes: string[] = []
  for (const [chave, valor] of Object.entries(no as Record<string, unknown>)) {
    if (chave === 'properties' && valor !== null && typeof valor === 'object') {
      nomes.push(...Object.keys(valor as Record<string, unknown>))
    }
    nomes.push(...propriedadesDe(valor))
  }
  return nomes
}

async function lerContrato(): Promise<Documento> {
  return JSON.parse(await readFile(CONTRATO, 'utf8')) as Documento
}

describe('serviço no contrato: quem serve cada menção', () => {
  it('toda menção a serviço tem quem a sirva, ou está declarada com motivo', async () => {
    const achados = acharMencoesDeServico(await lerContrato())
    const semLugar = achados.filter((achado) => !(achado in SERVIDO_POR || achado in PENDENTES))

    expect(
      semLugar,
      [
        'O contrato publicou serviço e o backend não chegou nele.',
        '',
        'Se já está implementado, declare o ARQUIVO em `SERVIDO_POR` — o caso abaixo',
        'confere que ele existe e que cita o achado. Se ainda não está, declare em',
        '`PENDENTES` COM MOTIVO e dono (não é lista de nomes).',
        '',
        'A #101 fechou o pacote de hoje: módulo `src/modules/servicos/`, handler no mapa',
        'de `servidor.ts`, `serviceItems` na leitura e na escrita de orçamento e pedido',
        '(total do documento somando produto + serviço), linha na matriz de',
        '`classificacao.ts` e whitelist de `sortBy`. Menção NOVA é dívida nova.',
      ].join('\n'),
    ).toEqual([])
  })

  it('o arquivo declarado em SERVIDO_POR existe e cita o achado', async () => {
    // A guarda da guarda. "Implementado" é a declaração mais barata que existe, e
    // sem isto ela seria só uma palavra: apagar o módulo, renomear o handler ou
    // mover a aba de arquivo deixaria o mapa apontando para o nada, e o primeiro
    // teste continuaria verde porque o achado ESTÁ declarado.
    const raiz = path.resolve(import.meta.dirname, '..')
    const faltando: string[] = []

    for (const [achado, arquivo] of Object.entries(SERVIDO_POR)) {
      const conteudo = await readFile(path.join(raiz, arquivo), 'utf8').catch(() => undefined)
      if (conteudo === undefined) {
        faltando.push(`${achado} → ${arquivo} (arquivo não existe)`)
        continue
      }
      // O nome que o arquivo tem de citar: o `operationId`, o caminho, o nome do
      // schema ou o da propriedade — o último trecho do rótulo, sempre.
      const nome = achado.startsWith('prop:')
        ? (achado.split('.').pop() as string)
        : achado.slice(achado.indexOf(':') + 1)
      if (!conteudo.includes(nome)) {
        faltando.push(`${achado} → ${arquivo} (não cita \`${nome}\`)`)
      }
    }

    expect(
      faltando,
      'declarado como servido, mas o arquivo não existe ou não fala do achado',
    ).toEqual([])
  })

  it('menção implementada sai do inventário — ele não vira depósito', async () => {
    // O sentido inverso, e ele importa tanto quanto: nome que fica em
    // `PENDENTES` depois de implementado silencia a regressão daquele campo. Vale
    // para os DOIS mapas — declaração sobre menção que o contrato não tem mais é
    // sobra de renomeação, e sobra cala.
    const achados = new Set(acharMencoesDeServico(await lerContrato()))
    const sobrando = [...Object.keys(PENDENTES), ...Object.keys(SERVIDO_POR)].filter(
      (nome) => !achados.has(nome),
    )
    expect(sobrando, 'declarado aqui, mas o contrato não tem mais isto').toEqual([])
  })

  it('cada pendência carrega motivo de verdade', () => {
    const fracos = Object.entries(PENDENTES).filter(([, motivo]) => {
      const limpo = motivo.trim().toLowerCase()
      return limpo.length < TAMANHO_MINIMO_DO_MOTIVO || MOTIVOS_DE_ENFEITE.includes(limpo)
    })
    expect(fracos, 'motivo vazio ou de enfeite é o mesmo que não ter motivo').toEqual([])
  })

  it('a varredura ACHA — contra-caso obrigatório, senão o verde é vazio', () => {
    // Sem este caso, uma varredura quebrada passaria para sempre: o contrato de
    // hoje não tem serviço nenhum, e "achei zero" é a resposta certa pelo motivo
    // errado. As três formas de o contrato falar de serviço, num contrato de
    // mentira — e a terceira é a que nenhuma outra guarda do repo enxerga.
    const mentira: Documento = {
      paths: {
        '/api/services': { get: { operationId: 'ListServices' } },
        '/api/quotes': { get: { operationId: 'ListQuotes' } },
      },
      components: {
        schemas: {
          ServiceDto: { type: 'object', properties: { id: {}, name: {} } },
          QuoteDetailDto: {
            allOf: [
              { $ref: '#/components/schemas/QuoteDto' },
              { type: 'object', properties: { items: {}, serviceItems: {} } },
            ],
          },
          PartnerDto: { type: 'object', properties: { id: {}, legalName: {} } },
        },
      },
    }

    expect(acharMencoesDeServico(mentira)).toEqual([
      'operation:ListServices',
      'path:/api/services',
      'prop:QuoteDetailDto.serviceItems',
      'schema:ServiceDto',
    ])
  })
})
