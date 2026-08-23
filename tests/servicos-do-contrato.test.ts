/**
 * A DÍVIDA DE SERVIÇO TEM DE FALAR NO DIA EM QUE O CONTRATO PUBLICAR.
 *
 * A `0034` criou as tabelas de serviço (`services`, `service_tenant`,
 * `quote_service_items`, `order_service_items`) sem uma única rota, porque o
 * contrato ainda não declara serviço — medido em 22/08/2026 sobre as 87
 * operações. Quem entra por baixo do bloqueio de contrato fica devendo a metade
 * de cima, e dívida sem cobrador vira dívida esquecida (issue #101).
 *
 * ## Por que existe, se `cobertura-do-contrato.test.ts` já cobra handler
 *
 * Aquela guarda descobre OPERAÇÃO sem handler, e é ela que pega
 * `GET /api/services` no dia em que nascer. O que ela não vê é CAMPO: se a S2
 * publicar `serviceItems` dentro de `QuoteWriteRequest`/`QuoteDetailDto`, as
 * operações de orçamento continuam existindo, continuam com handler e continuam
 * verdes — enquanto o serializador do Fastify apaga o campo **em silêncio** na
 * leitura e o handler ignora o que veio na escrita. Esse é o defeito que não
 * aparece em teste nenhum: o documento perde a grade de serviço e responde 200.
 *
 * ## Descobre, não afirma ausência
 *
 * A lição da `api#45` está escrita em `cobertura-do-contrato.test.ts`: um
 * tripwire que afirmava "nenhum schema `Partner*` tem `contacts`" seguiu
 * verdadeiro quando o contrato publicou contato como SUB-RECURSO, e três rotas
 * ficaram em 501 sem ninguém notar. Por isso aqui não há afirmação sobre uma
 * forma específica: a varredura procura QUALQUER menção a serviço no contrato —
 * caminho, `operationId`, nome de schema e nome de propriedade, em qualquer
 * profundidade — e exige que cada achado esteja em `PENDENTES` **com motivo**.
 *
 * O limite honesto, dito por escrito: a varredura casa pelo radical `service`.
 * Se a S2 batizar a capacidade de outro nome (`labor`, `workmanship`), este
 * arquivo não a enxerga — mas a operação nova continua caindo em
 * `cobertura-do-contrato.test.ts`, que descobre por `operationId` e não por nome.
 *
 * ## O contra-caso, que é o que faz o verde valer
 *
 * Hoje o contrato não tem serviço nenhum, então "nenhum achado" passaria também
 * se a varredura estivesse quebrada — verde vazio é o modo de falha que a
 * `api#95` mediu num validador que não compilava schema nenhum. Daí o caso que
 * roda a MESMA varredura contra um contrato de mentira, com rota, schema e
 * propriedade de serviço, e exige que ela ache os três.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Menções de serviço já conhecidas, com o motivo de ainda não terem
 * implementação. `Record<achado, motivo>` e não lista de nomes: nome sozinho
 * envelhece mudo — mesma decisão de `tests/inventario-de-501.test.ts`.
 *
 * **Estava VAZIO até 22/08/2026, e a guarda fez exatamente o que prometia:** a
 * `web#308` publicou serviço no contrato, o `sync:contract` da api#103 (pagamento)
 * o trouxe junto — o contrato é copiado INTEIRO — e este arquivo reprovou com os
 * vinte achados abaixo, sem que ninguém tivesse tocado em serviço.
 *
 * **Repare no que ela pegou e que `cobertura-do-contrato.test.ts` NÃO pegaria:**
 * as quatro linhas `prop:*.serviceItems`. As operações de orçamento e pedido
 * existem, têm handler e respondem 200 — o campo é que ficaria vazio para sempre.
 * Era o defeito descrito no cabeçalho, e ele aconteceu de verdade: no primeiro
 * sync, `serviceItems` chegou como OBRIGATÓRIO no detalhe e o serializador do
 * Fastify derrubou a criação de orçamento inteira com 500.
 *
 * Todos os vinte têm o mesmo dono — **issue #101** —, e o motivo diz o que falta
 * em cada grupo. Quem a fechar esvazia este mapa.
 */
const PENDENTES: Readonly<Record<string, string>> = {
  'operation:ListServices':
    'web#308 publicou a rota e o handler nao existe (responde 501). Dono: issue #101, que ja tem a 0034 com as tabelas prontas — falta so a camada HTTP.',
  'operation:CreateService':
    'web#308 publicou a rota e o handler nao existe (responde 501). Dono: issue #101, que ja tem a 0034 com as tabelas prontas — falta so a camada HTTP.',
  'operation:UpdateService':
    'web#308 publicou a rota e o handler nao existe (responde 501). Dono: issue #101, que ja tem a 0034 com as tabelas prontas — falta so a camada HTTP.',
  'path:/api/services':
    'web#308 publicou a rota e o handler nao existe (responde 501). Dono: issue #101, que ja tem a 0034 com as tabelas prontas — falta so a camada HTTP.',
  'path:/api/services/{id}':
    'web#308 publicou a rota e o handler nao existe (responde 501). Dono: issue #101, que ja tem a 0034 com as tabelas prontas — falta so a camada HTTP.',
  'schema:ServiceDto':
    'Schema do cadastro de servico, sem handler que o produza. Dono: issue #101.',
  'schema:ServiceWriteRequest':
    'Schema do cadastro de servico, sem handler que o produza. Dono: issue #101.',
  'schema:PagedResultOfServiceDto':
    'Schema do cadastro de servico, sem handler que o produza. Dono: issue #101.',
  'schema:QuoteServiceItemDto':
    'Schema da linha de servico no documento, sem leitura nem escrita no servidor. Dono: issue #101.',
  'schema:QuoteServiceItemWriteRequest':
    'Schema da linha de servico no documento, sem leitura nem escrita no servidor. Dono: issue #101.',
  'schema:OrderServiceItemDto':
    'Schema da linha de servico no documento, sem leitura nem escrita no servidor. Dono: issue #101.',
  'schema:OrderServiceItemWriteRequest':
    'Schema da linha de servico no documento, sem leitura nem escrita no servidor. Dono: issue #101.',
  'prop:QuoteDetailDto.serviceItems':
    'O documento aceita e devolve serviceItems, e o servidor emite SEMPRE lista vazia (ver paraDtoDoDocumento). E obrigatorio no contrato, entao omitir derrubaria a resposta inteira com 500. Dono: issue #101, que troca a lista fixa pela consulta a quote_service_items/order_service_items da 0034.',
  'prop:QuoteWriteRequest.serviceItems':
    'O documento aceita e devolve serviceItems, e o servidor emite SEMPRE lista vazia (ver paraDtoDoDocumento). E obrigatorio no contrato, entao omitir derrubaria a resposta inteira com 500. Dono: issue #101, que troca a lista fixa pela consulta a quote_service_items/order_service_items da 0034.',
  'prop:OrderDetailDto.serviceItems':
    'O documento aceita e devolve serviceItems, e o servidor emite SEMPRE lista vazia (ver paraDtoDoDocumento). E obrigatorio no contrato, entao omitir derrubaria a resposta inteira com 500. Dono: issue #101, que troca a lista fixa pela consulta a quote_service_items/order_service_items da 0034.',
  'prop:OrderWriteRequest.serviceItems':
    'O documento aceita e devolve serviceItems, e o servidor emite SEMPRE lista vazia (ver paraDtoDoDocumento). E obrigatorio no contrato, entao omitir derrubaria a resposta inteira com 500. Dono: issue #101, que troca a lista fixa pela consulta a quote_service_items/order_service_items da 0034.',
  'prop:QuoteServiceItemDto.serviceId':
    'Campo da linha de servico que o servidor nunca le nem grava. Dono: issue #101.',
  'prop:QuoteServiceItemWriteRequest.serviceId':
    'Campo da linha de servico que o servidor nunca le nem grava. Dono: issue #101.',
  'prop:OrderServiceItemDto.serviceId':
    'Campo da linha de servico que o servidor nunca le nem grava. Dono: issue #101.',
  'prop:OrderServiceItemWriteRequest.serviceId':
    'Campo da linha de servico que o servidor nunca le nem grava. Dono: issue #101.',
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

describe('serviço no contrato: a dívida da 0034', () => {
  it('toda menção a serviço no contrato está implementada ou declarada com motivo', async () => {
    const achados = acharMencoesDeServico(await lerContrato())
    const semLugar = achados.filter((achado) => !(achado in PENDENTES))

    expect(
      semLugar,
      [
        'O contrato publicou serviço e o backend não chegou nele.',
        '',
        'A `0034` deixou as tabelas prontas (`services`, `service_tenant`,',
        '`quote_service_items`, `order_service_items`) e a issue #101 lista o que falta:',
        'módulo `src/modules/servicos/`, handler no mapa de `servidor.ts`, `serviceItems`',
        'na leitura e na escrita de orçamento e pedido (com o total do documento somando',
        'produto + serviço), linha na matriz de `classificacao.ts` e whitelist de `sortBy`.',
        '',
        'Implemente, ou declare em `PENDENTES` COM MOTIVO (não é lista de nomes).',
      ].join('\n'),
    ).toEqual([])
  })

  it('menção implementada sai do inventário — ele não vira depósito', async () => {
    // O sentido inverso, e ele importa tanto quanto: nome que fica em
    // `PENDENTES` depois de implementado silencia a regressão daquele campo.
    const achados = new Set(acharMencoesDeServico(await lerContrato()))
    const sobrando = Object.keys(PENDENTES).filter((nome) => !achados.has(nome))
    expect(sobrando, 'declarado como pendente, mas o contrato não tem mais isto').toEqual([])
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
