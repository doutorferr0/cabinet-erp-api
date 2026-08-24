/**
 * O INVENTÁRIO DE 501 — E A PROVA DE QUE A SONDA CHEGA NO HANDLER.
 *
 * `tests/cobertura-do-contrato.test.ts` já cobra o essencial: toda operação do
 * contrato tem handler no mapa de `src/core/http/servidor.ts`, e a que não tiver
 * é NOMEADA numa allowlist. Este arquivo não repete aquela conta. Ele fecha o
 * buraco que o próprio arquivo vizinho documenta e aceita — a **sonda HTTP**.
 *
 * A sonda de lá bate em cada operação **sem corpo e sem query**. O 501 só existe
 * DEPOIS da validação do contrato — quem o lança é o `operationResolver`, que é
 * o handler —, então toda resposta que a validação produz antes dele esconde o
 * 501 que estaria ali.
 *
 * Medido em 2026-08-22 contra as 87 operações da `main`, sondando um espelho
 * onde o handler é sempre 501 (ver abaixo): **2 das 87 não chegam ao handler**
 * na forma crua — `ListAgendaEvents` e `GetCrmLostReasonsReport`, as duas com
 * `querystring must have required property 'from'`. Para essas duas, "não
 * responde 501" é verdade por acidente da medição: se perdessem o handler
 * amanhã, responderiam 400 e a sonda passaria verde.
 *
 * Duas, e não quarenta, por um detalhe de comportamento que convém enunciar: as
 * 40 operações com `requestBody` **atravessam** a validação quando a sonda não
 * manda corpo nem `content-type`, porque aí o Fastify não parseia nem valida
 * body nenhum, e a request cai no handler. Isso não é garantia do contrato nem
 * promessa do glue: é como as peças se compõem hoje. **A validação de
 * querystring, essa, roda sempre** — e é por isso que só as duas com query param
 * obrigatório aparecem. O número cresce a cada query param obrigatório que o
 * contrato publicar, e viraria 42 no dia em que o parse de body mudar de
 * comportamento. Nada avisaria: o sintoma de uma sonda cega é verde.
 *
 * ## O que este arquivo faz de diferente
 *
 * 1. **Gera corpo e query mínimos a partir do próprio contrato**, de modo que a
 *    request atravesse a validação e alcance o handler. Nada é escrito à mão:
 *    o exemplo sai do `requestBody` e dos `parameters` da operação.
 * 2. **Calibra o gerador contra um ESPELHO** — um Fastify com o mesmo contrato,
 *    sem borda e sem banco, cujo `operationResolver` lança 501 para TODA
 *    operação. No espelho, 501 é a única resposta possível para quem chega no
 *    handler; qualquer outro status prova que a request morreu antes, e o nome
 *    da operação sai na falha.
 *
 *    Este é o ponto do arquivo, e vale mais que o gerador. Sem o espelho, uma
 *    sonda que piorasse em silêncio — schema novo que o gerador não sabe
 *    preencher, ou o parse de body passando a recusar corpo ausente — voltaria a
 *    parar na validação, e o resultado seria de novo "nenhum 501": verde pelo
 *    motivo errado. **O espelho é o oráculo: ele mede a MEDIÇÃO, não o
 *    servidor.** É a mesma família da prova negativa (`MODOS` em
 *    `scripts/prova-negativa.mjs`), que exige que a bateria saiba ficar
 *    vermelha antes de alguém acreditar no verde dela.
 * 3. **Só então bate no servidor de verdade** e exige: ou a operação é servida,
 *    ou o nome dela está em `PENDENTES` — COM MOTIVO.
 *
 * ## O inventário carrega motivo, não só nome
 *
 * `PENDENTES` é `Record<operationId, motivo>` e não uma lista de nomes. Nome
 * sozinho envelhece mudo: seis meses depois ninguém sabe se aquilo é dívida
 * viva, espera de decisão do front, ou sobra de renomeação. O motivo é cobrado
 * por um caso próprio — texto vazio ou de enfeite (`todo`, `wip`, `-`) reprova.
 *
 * O inventário atual nomeia as pendências de serviço, ciclo do documento e
 * compras. A sonda bate todas as operações com corpo e query gerados e exige
 * que cada 501 esteja aqui com motivo — e que cada item deixe a lista assim que
 * ganhar handler.
 *
 * ## Os dois sentidos, que são o pedido
 *
 * - **Implementou e esqueceu de tirar** → o nome está em `PENDENTES` e a
 *   operação não responde mais 501: vermelho, pedindo a remoção. Inventário que
 *   só cresce vira depósito, e depósito silencia a operação que voltar a quebrar.
 * - **Operação nova sem lugar nenhum** → o contrato publicou, o backend não
 *   implementou e ninguém a nomeou: vermelho, com método, caminho e id.
 *
 * ## O que esta sonda ESCREVE no banco
 *
 * Corpo válido em `POST` cria registro de verdade — na medição, `CreateTask`,
 * `CreateCrmPipeline`, `CreateCrmLostReason` e `CreateRole` responderam 201. É
 * aceitável porque `subirBanco()` levanta um container só para este arquivo e o
 * derruba no fim; nenhuma outra bateria vê esses registros. O que NÃO seria
 * aceitável é sondar contra um banco compartilhado.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import openapiGlue from 'fastify-openapi-glue'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, type Pessoas, semearPessoas, subirBanco } from './apoio/banco.ts'

/**
 * As operações que este servidor publica no contrato e AINDA responde 501.
 *
 * Chave = `operationId`. Valor = o motivo, em uma linha, com o número da issue.
 * Exemplo do formato esperado quando houver dívida:
 *
 *   ListStockTransfers: 'contrato publicou em web#301; a regra de transferência
 *                        entre depósitos depende da migração 0031 — api#95',
 *
 * As pendências atuais são as famílias de serviço, ciclo do documento e
 * compras; cada uma permanece aqui somente enquanto responde 501 e carrega o
 * dono da dívida no motivo.
 */
const PENDENTES: Readonly<Record<string, string>> = {
  ListPurchaseRequests:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  CreatePurchaseRequest:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  GetPurchaseRequest:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  UpdatePurchaseRequest:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  CancelPurchaseRequest:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  ListPurchaseOrders:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  CreatePurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  GetPurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  UpdatePurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  SendPurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  ReschedulePurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  CancelPurchaseOrder:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  GetPurchaseArrivalForecast:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  GetPurchaseStockReplenishment:
    'web#316 publicou compras; a fundacao de dados da api#129 esta integrada, mas os handlers ainda nao existem. Dono: api#129.',
  ListCostProfiles:
    'web#335 publicou o perfil de custo — a metade COMPRA da formacao de preco. A TABELA `cost_profiles` entra na `0082` (o indice de venda aponta para ela, e duplicar os sete campos de deducao daria duas autoridades divergindo em silencio), mas os handlers nao: eles carregam os 33 campos de custo e a arvore de sete ramos de `Cus_TributacaoICMS`, atras da decisao do CONTADOR. Dono: web#335 e o trilho de custo.',
  CreateCostProfile:
    'web#335 publicou o perfil de custo — a metade COMPRA da formacao de preco. A TABELA `cost_profiles` entra na `0082` (o indice de venda aponta para ela, e duplicar os sete campos de deducao daria duas autoridades divergindo em silencio), mas os handlers nao: eles carregam os 33 campos de custo e a arvore de sete ramos de `Cus_TributacaoICMS`, atras da decisao do CONTADOR. Dono: web#335 e o trilho de custo.',
  GetCostProfile:
    'web#335 publicou o perfil de custo — a metade COMPRA da formacao de preco. A TABELA `cost_profiles` entra na `0082` (o indice de venda aponta para ela, e duplicar os sete campos de deducao daria duas autoridades divergindo em silencio), mas os handlers nao: eles carregam os 33 campos de custo e a arvore de sete ramos de `Cus_TributacaoICMS`, atras da decisao do CONTADOR. Dono: web#335 e o trilho de custo.',
  UpdateCostProfile:
    'web#335 publicou o perfil de custo — a metade COMPRA da formacao de preco. A TABELA `cost_profiles` entra na `0082` (o indice de venda aponta para ela, e duplicar os sete campos de deducao daria duas autoridades divergindo em silencio), mas os handlers nao: eles carregam os 33 campos de custo e a arvore de sete ramos de `Cus_TributacaoICMS`, atras da decisao do CONTADOR. Dono: web#335 e o trilho de custo.',
  // RECEBIMENTO DE COMPRA (web#343), herdado do mesmo `sync:contract`.
  ListGoodsReceipts:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  CreateGoodsReceipt:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  GetGoodsReceipt:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  UpdateGoodsReceipt:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  CheckGoodsReceipt:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  PostGoodsReceipt:
    'web#343 publicou o RECEBIMENTO de compra. A `0047` ja traz as tabelas e `src/modules/recebimento/` tem a regra (documento e confirmacao); as rotas nao existem. Dono: G3, api#122.',
  // SEPARACAO E ENTREGA (web#342), herdadas do mesmo `sync:contract`.
  GetOrderFulfillment:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  ListPickingQueue:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  ListDeliveries:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  CreateDelivery:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  GetDelivery:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  AddDeliveryItem:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  CloseDelivery:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  CancelDelivery:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  ReleaseOrderItem:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  PickOrderItem:
    'web#342 publicou SEPARACAO e ENTREGA. A `0062` ja traz as tabelas e as invariantes, e `src/modules/entrega/` tem a regra; as rotas nao existem. Dono: G4, api#120.',
  // AS TREZE DE COMISSAO, herdadas do mesmo `sync:contract`.
  ListOrderParticipants:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ReplaceOrderParticipants:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ListEmployeeCommissionTiers:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ReplaceEmployeeCommissionTiers:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ListPartnerCommissionTiers:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ReplacePartnerCommissionTiers:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ListTechnicalReserves:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  CreateTechnicalReserve:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  CancelTechnicalReserve:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  GetCommissionEarnings:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ListCommissionClosings:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  CreateCommissionClosing:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  ListCommissionClosingEntries:
    'web#337 publicou as treze de COMISSAO. O api tem a REGRA desde a `0044` (`src/modules/comissoes/`: faixas, apuracao, fechamento) e as tabelas, mas nenhuma ROTA — o modulo exporta funcoes puras e nada mais. Dono: G8, api#118.',
  SimulateCostProfile:
    'web#335 publicou o perfil de custo — a metade COMPRA da formacao de preco. A TABELA `cost_profiles` entra na `0082` (o indice de venda aponta para ela, e duplicar os sete campos de deducao daria duas autoridades divergindo em silencio), mas os handlers nao: eles carregam os 33 campos de custo e a arvore de sete ramos de `Cus_TributacaoICMS`, atras da decisao do CONTADOR. Dono: web#335 e o trilho de custo.',
}

/**
 * O OUTRO 501 — o que tem handler e ainda assim recusa.
 *
 * `PENDENTES` cobre operação sem handler nenhum. Estas seis TÊM handler: elas
 * gravam o documento inteiro, menos os campos que este servidor ainda não sabe
 * escrever (`discountMode: 'group'` e `groupDiscounts`, e a configuração de
 * compras do fornecedor). Corpo que os CARREGA recebe 501 em vez de gravar
 * metade. **`serviceItems` estava nesta lista e saiu** — a aba de serviço grava
 * desde a api#101; o que sobrou nos quatro documentos é o desconto por grupo.
 *
 * A sonda deste arquivo não as enxerga, e não é defeito dela: ela monta o corpo
 * com as propriedades `required` do contrato, e nenhum desses campos é
 * requerido. Eram, até a web#319, 501 que NENHUMA guarda acompanhava — o achado
 * nº5 da revisão do #135. Esta lista é a guarda: mexer no contrato ou no
 * servidor sem passar por aqui reprova.
 */
const CONDICIONAIS: Readonly<Record<string, string>> = {
  CreatePartner:
    'corpo com deliveryDays, minimumBillingCents, buyingCompanies ou groupMinimums preenchidos — o cadastro de compras do fornecedor ainda nao e gravado. Dono: api#129.',
  UpdatePartner:
    'idem CreatePartner, mais o parceiro que JA tem configuracao gravada: o PUT prometeria substitui-la e este servidor nao sabe. Dono: api#129.',
  CreateQuote:
    'discountMode group ou groupDiscounts no corpo — desconto por grupo ainda nao e gravado. serviceItems SAIU deste 501 na api#101: a aba de servico agora grava. Sem trilho aberto para o desconto por grupo.',
  UpdateQuote:
    'discountMode group ou groupDiscounts no corpo — desconto por grupo ainda nao e gravado. serviceItems SAIU deste 501 na api#101: a aba de servico agora grava. Sem trilho aberto para o desconto por grupo.',
  CreateOrder:
    'discountMode group ou groupDiscounts no corpo — desconto por grupo ainda nao e gravado. serviceItems SAIU deste 501 na api#101: a aba de servico agora grava. Sem trilho aberto para o desconto por grupo.',
  UpdateOrder:
    'discountMode group ou groupDiscounts no corpo — desconto por grupo ainda nao e gravado. serviceItems SAIU deste 501 na api#101: a aba de servico agora grava. Sem trilho aberto para o desconto por grupo.',
}

/** Motivo que não explica nada. Entrar aqui é o mesmo que não ter motivo. */
const MOTIVOS_DE_ENFEITE = ['todo', 'to do', 'wip', 'tbd', 'fixme', 'pendente', '-', 'x', '?']

/** Abaixo disto não cabe issue nem causa — é etiqueta, não motivo. */
const TAMANHO_MINIMO_DO_MOTIVO = 20

const CONTRATO = path.resolve(import.meta.dirname, '../contracts/openapi-v1.json')

/** Um id que não existe: a sonda quer alcançar o handler, não achar registro. */
const ID_INEXISTENTE = '00000000-0000-0000-0000-000000000000'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'

const METODOS = ['get', 'post', 'put', 'patch', 'delete'] as const

type Esquema = Record<string, unknown>
type Parametro = { name: string; in: string; required?: boolean; schema?: Esquema }
type CorpoDoPedido = { content?: Record<string, { schema?: Esquema }> }
type OperacaoCrua = {
  operationId?: string
  parameters?: Parametro[]
  requestBody?: CorpoDoPedido
}
/**
 * O item de caminho do OpenAPI: um verbo por chave, MAIS um `parameters` que
 * vale para todos eles. Modelar como `Record<string, Operacao>` acharia que
 * `parameters` é uma operação — o erro que o caso "ignora `parameters` de nível
 * de caminho" existe para pegar.
 */
type ItemDeCaminho = { parameters?: Parametro[] } & {
  [M in (typeof METODOS)[number]]?: OperacaoCrua
}
type Contrato = {
  paths: Record<string, ItemDeCaminho>
  components?: { schemas?: Record<string, Esquema> }
}

type Operacao = {
  operationId: string
  metodo: (typeof METODOS)[number]
  caminho: string
  /** URL já com `{param}` trocado e com os query params obrigatórios. */
  url: string
  /** `undefined` quando a operação não declara corpo. */
  payload: Record<string, unknown> | undefined
}

/* ------------------------------------------------------------------ *
 * A REGRA, sobre dados — exercível sem servidor e sem banco.
 * ------------------------------------------------------------------ */

/** Operação publicada, respondendo 501, e que ninguém nomeou. */
function pendentesNaoDeclaradas(
  respostas: ReadonlyMap<string, number>,
  inventario: Readonly<Record<string, string>>,
): string[] {
  return [...respostas]
    .filter(([id, status]) => status === 501 && !(id in inventario))
    .map(([id]) => id)
    .sort()
}

/** Nome no inventário que já é servido — a lista tem de encolher. */
function inventarioJaImplementado(
  respostas: ReadonlyMap<string, number>,
  inventario: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(inventario)
    .filter((id) => respostas.has(id) && respostas.get(id) !== 501)
    .sort()
}

/** Nome no inventário que o contrato não declara — sobra de renomeação. */
function inventarioForaDoContrato(
  declaradas: ReadonlySet<string>,
  inventario: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(inventario)
    .filter((id) => !declaradas.has(id))
    .sort()
}

/** Entrada sem motivo de verdade: vazio, curto demais, ou palavra de enfeite. */
function inventarioSemMotivo(inventario: Readonly<Record<string, string>>): string[] {
  return Object.entries(inventario)
    .filter(([, motivo]) => {
      const limpo = motivo.trim()
      if (limpo.length < TAMANHO_MINIMO_DO_MOTIVO) return true
      return MOTIVOS_DE_ENFEITE.includes(limpo.toLowerCase())
    })
    .map(([id]) => id)
    .sort()
}

/* ------------------------------------------------------------------ *
 * O gerador de exemplo — tudo sai do contrato, nada é escrito à mão.
 * ------------------------------------------------------------------ */

/** Achata `$ref`, `allOf`, `oneOf` e `anyOf` até sobrar um schema com `type`. */
function achatar(contrato: Contrato, no: Esquema | undefined, visto: Set<string>): Esquema {
  if (!no) return {}
  const ref = no.$ref as string | undefined
  if (ref) {
    // Schema recursivo (categoria com filhos, por exemplo) pararia aqui em laço.
    // Devolver `{}` faz o campo virar string — basta para atravessar a validação
    // de um campo que, sendo recursivo, não é obrigatório na folha.
    if (visto.has(ref)) return {}
    visto.add(ref)
    return achatar(
      contrato,
      contrato.components?.schemas?.[ref.replace('#/components/schemas/', '')],
      visto,
    )
  }
  if (Array.isArray(no.allOf)) {
    const propriedades: Esquema = {}
    const obrigatorios: string[] = []
    for (const parte of no.allOf as Esquema[]) {
      const achatada = achatar(contrato, parte, new Set(visto))
      Object.assign(propriedades, (achatada.properties as Esquema) ?? {})
      obrigatorios.push(...((achatada.required as string[]) ?? []))
    }
    return { type: 'object', properties: propriedades, required: obrigatorios }
  }
  // `oneOf`/`anyOf`: a primeira alternativa basta — a sonda quer UM corpo que
  // passe na validação, não o produto cartesiano das variantes.
  if (Array.isArray(no.oneOf)) return achatar(contrato, (no.oneOf as Esquema[])[0], visto)
  if (Array.isArray(no.anyOf)) return achatar(contrato, (no.anyOf as Esquema[])[0], visto)
  return no
}

/**
 * O menor valor que satisfaz o schema.
 *
 * MÍNIMO de propósito: só os campos `required`. Corpo cheio esbarraria em
 * regra de negócio e devolveria 422/409, que confundem a leitura; o que se
 * quer é apenas atravessar a validação do contrato.
 */
function exemploDe(
  contrato: Contrato,
  cru: Esquema | undefined,
  visto = new Set<string>(),
): unknown {
  const e = achatar(contrato, cru, visto)
  if (Array.isArray(e.enum)) return (e.enum as unknown[])[0]
  if (e.const !== undefined) return e.const

  const tipo = Array.isArray(e.type) ? (e.type as string[])[0] : (e.type as string | undefined)
  switch (tipo) {
    case 'object': {
      const saida: Record<string, unknown> = {}
      const propriedades = (e.properties as Record<string, Esquema>) ?? {}
      for (const nome of (e.required as string[]) ?? []) {
        saida[nome] = exemploDe(contrato, propriedades[nome], new Set(visto))
      }
      return saida
    }
    case 'array':
      return ((e.minItems as number) ?? 0) > 0
        ? [exemploDe(contrato, e.items as Esquema, new Set(visto))]
        : []
    case 'integer':
    case 'number': {
      const exclusivo = e.exclusiveMinimum as number | undefined
      return exclusivo !== undefined ? exclusivo + 1 : ((e.minimum as number) ?? 1)
    }
    case 'boolean':
      return false
    case 'null':
      return null
    default: {
      // Sem `type` declarado, string é o palpite que mais atravessa validação.
      const formato = e.format as string | undefined
      if (formato === 'uuid') return ID_INEXISTENTE
      if (formato === 'date-time') return '2026-01-01T00:00:00.000Z'
      if (formato === 'date') return '2026-01-01'
      if (formato === 'email') return 'sonda@exemplo.test'
      return 'x'.repeat(Math.max((e.minLength as number) ?? 1, 1))
    }
  }
}

/**
 * O caminho com cada `{param}` trocado por um valor do TIPO que ele declara.
 *
 * **Era `replace(/\{[^}]+\}/g, ID_INEXISTENTE)` — uuid em todo parâmetro —, e
 * isso funcionou enquanto todo parâmetro de caminho do contrato era uuid.** A
 * `web#342` publicou o primeiro que não é: `lineNumber` em
 * `/api/orders/{id}/items/{lineNumber}/pick` é `integer`. Com um uuid ali, o glue
 * recusava na validação de schema e a sonda via **400 em vez de 501** — e o efeito
 * não era só um caso vermelho: as duas operações passavam a parecer SERVIDAS, e a
 * guarda "nome que já é servido sai do inventário" mandava tirá-las de `PENDENTES`.
 * A sonda estaria pedindo para apagar a dívida que ela não conseguiu medir.
 *
 * Agora o valor sai do MESMO `exemploDe` que os parâmetros de query já usavam.
 * Parâmetro de caminho novo, de qualquer tipo, nasce sondado certo.
 */
function caminhoPreenchido(
  contrato: Contrato,
  caminho: string,
  parametros: readonly Parametro[],
): string {
  return caminho.replace(/\{([^}]+)\}/g, (_todo, nome: string) => {
    const p = parametros.find((x) => x.in === 'path' && x.name === nome)
    // Sem declaração, o uuid continua sendo o palpite certo: é o que todo
    // parâmetro de caminho deste contrato foi até a `web#342`.
    if (p?.schema === undefined) return ID_INEXISTENTE
    return encodeURIComponent(String(exemploDe(contrato, p.schema)))
  })
}

/** Toda operação declarada, já com URL e corpo prontos para a sonda. */
function operacoesDoContrato(contrato: Contrato): Operacao[] {
  return Object.entries(contrato.paths).flatMap(([caminho, item]) =>
    METODOS.filter((metodo) => item[metodo]).map((metodo) => {
      const op = item[metodo] as OperacaoCrua
      const parametros = [...(item.parameters ?? []), ...(op.parameters ?? [])]
      // Query param obrigatório que falta é 400 ANTES do handler — e 400 esconde
      // o 501 exatamente como o corpo ausente esconde.
      const busca = parametros
        .filter((p) => p.in === 'query' && p.required)
        .map(
          (p) =>
            `${encodeURIComponent(p.name)}=${encodeURIComponent(String(exemploDe(contrato, p.schema)))}`,
        )
      const esquemaDoCorpo = op.requestBody?.content?.['application/json']?.schema
      return {
        caminho,
        metodo,
        operationId: op.operationId ?? `${metodo.toUpperCase()} ${caminho}`,
        url:
          caminhoPreenchido(contrato, caminho, parametros) +
          (busca.length ? `?${busca.join('&')}` : ''),
        payload: esquemaDoCorpo
          ? (exemploDe(contrato, esquemaDoCorpo) as Record<string, unknown>)
          : undefined,
      }
    }),
  )
}

/* ------------------------------------------------------------------ *
 * Montagem
 * ------------------------------------------------------------------ */

let contrato: Contrato
let operacoes: Operacao[]
let declaradas: Set<string>
/** Status do ESPELHO — onde tudo que chega no handler é 501. */
let noEspelho: Map<string, number>
/** Status do servidor de verdade. */
let noReal: Map<string, number>

let banco: Banco
let app: FastifyInstance
let espelho: FastifyInstance
let pessoas: Pessoas
let cookie: string

beforeAll(async () => {
  contrato = JSON.parse(readFileSync(CONTRATO, 'utf8')) as Contrato
  operacoes = operacoesDoContrato(contrato)
  declaradas = new Set(operacoes.map((o) => o.operationId))

  espelho = await montarEspelho()
  noEspelho = await sondarEspelho()

  banco = await subirBanco('nenhuma')
  pessoas = await semearPessoas(banco)
  // `owner` e não `admin`: escrita em família de papel `owner` (`/api/projects`,
  // `/api/dashboard`) sairia 403 na BORDA, antes do handler — e 403 mascara o
  // 501 tão bem quanto 400. Mesma razão do arquivo vizinho.
  await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
    await cliente.query(
      `UPDATE employee_company
          SET role_id = (SELECT id FROM org_roles WHERE slug = 'owner' AND active)
        WHERE tenant_id = $1 AND employee_id = $2`,
      [banco.cenario.abacaxi, pessoas.operador.id],
    )
  })
  esquecerOrganizacao()

  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()
  cookie = await entrar()
  noReal = await sondarReal()
}, 300000)

afterAll(async () => {
  await espelho?.close()
  await app?.close()
  await banco?.encerrar()
})

/**
 * O ESPELHO: o mesmo contrato, o mesmo glue, e um resolver que só sabe 501.
 *
 * Sem `borda`, sem sessão e sem banco de propósito — aqui não pode existir 401,
 * 403 nem 409 competindo com o 501. O que sobra na frente do handler é só a
 * validação de schema do contrato, que é exatamente o que se quer medir.
 */
async function montarEspelho(): Promise<FastifyInstance> {
  const instancia = Fastify({ logger: false })
  instancia.setErrorHandler((erro: unknown, _req, reply) => {
    const comStatus = erro as { statusCode?: number; message?: string }
    const status = comStatus.statusCode
    return reply
      .code(typeof status === 'number' ? status : 500)
      .send({ mensagem: comStatus.message ?? 'sem mensagem' })
  })
  await instancia.register(openapiGlue, {
    specification: CONTRATO,
    operationResolver: () => () => {
      const erro = new Error('espelho: nenhum handler') as Error & { statusCode: number }
      erro.statusCode = 501
      throw erro
    },
  })
  await instancia.ready()
  return instancia
}

async function sondarEspelho(): Promise<Map<string, number>> {
  const status = new Map<string, number>()
  for (const op of operacoes) {
    const r = await espelho.inject({
      method: op.metodo.toUpperCase() as 'GET',
      url: op.url,
      ...(op.payload === undefined ? {} : { payload: op.payload }),
    })
    status.set(op.operationId, r.statusCode)
  }
  return status
}

async function entrar(): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: pessoas.operador.email, password: pessoas.senha },
  })
  expect(r.statusCode, r.body).toBe(200)
  const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
  if (!c) throw new Error('login não devolveu cookie')
  const cru = `${c.name}=${c.value}`
  const trocou = await app.inject({
    method: 'PUT',
    url: '/auth/active-tenant',
    headers: { cookie: cru },
    payload: { tenantId: banco.cenario.abacaxi },
  })
  expect(trocou.statusCode, trocou.body).toBe(204)
  return cru
}

/**
 * SEQUENCIAL, não `Promise.all`: a sessão é `rolling` e toda request atualiza a
 * MESMA linha de `sessions` dentro da transação da borda. Em paralelo, quem tem
 * conexão espera o lock e quem tem o lock espera conexão — o arquivo vizinho já
 * mediu isso passando de 6 minutos.
 *
 * As operações de `/auth` vão **por último e com sessão descartável**. Duas
 * razões: `AuthLogout` destruiria a sessão compartilhada e tudo depois viraria
 * 401 (401 mascarando 501 é o oposto do que se mede), e `AuthChangePassword`
 * pode um dia aceitar o corpo gerado, trocar a senha do operador e derrubar todo
 * `entrar()` seguinte. Sendo a última, ela não tem "seguinte".
 */
async function sondarReal(): Promise<Map<string, number>> {
  const status = new Map<string, number>()
  const ehAuth = (op: Operacao) => op.caminho.startsWith('/auth')
  const trocaSenha = (op: Operacao) => op.operationId === 'AuthChangePassword'
  const ordenadas = [
    ...operacoes.filter((op) => !ehAuth(op)),
    ...operacoes.filter((op) => ehAuth(op) && !trocaSenha(op)),
    ...operacoes.filter(trocaSenha),
  ]
  for (const op of ordenadas) {
    const r = await app.inject({
      method: op.metodo.toUpperCase() as 'GET',
      url: op.url,
      headers: { cookie: ehAuth(op) ? await entrar() : cookie },
      ...(op.payload === undefined ? {} : { payload: op.payload }),
    })
    status.set(op.operationId, r.statusCode)
  }
  return status
}

function descrever(id: string): string {
  const op = operacoes.find((o) => o.operationId === id)
  return op ? `${op.metodo.toUpperCase()} ${op.caminho} (${id})` : id
}

/* ------------------------------------------------------------------ *
 * Os casos
 * ------------------------------------------------------------------ */

describe('1. a sonda chega no handler — calibrada contra o espelho', () => {
  it('a varredura leu o contrato de verdade, não zero operação', () => {
    // Piso, não a contagem do dia: o contrato só cresce, e repetir o número
    // exato aqui criaria manutenção que envelhece calada. O que este caso pega é
    // o coletor QUEBRADO — `paths` mudar de forma e a varredura achar nada,
    // deixando todos os outros casos verdes para sempre.
    expect(operacoes.length).toBeGreaterThanOrEqual(70)
  })

  it('o espelho não é um catch-all: caminho fora do contrato dá 404, não 501', async () => {
    // Sem isto, um espelho mal montado que respondesse 501 a QUALQUER request
    // deixaria o caso seguinte verde para sempre — e ele é o oráculo de todos os
    // outros. O 501 tem de vir do `operationResolver`, que só existe para caminho
    // que o contrato declara.
    const r = await espelho.inject({
      method: 'GET',
      url: '/api/caminho-que-o-contrato-nao-declara',
    })
    expect(r.statusCode).toBe(404)
  })

  it('TODA operação alcança o handler: no espelho, todas respondem 501', () => {
    const naoChegaram = [...noEspelho]
      .filter(([, status]) => status !== 501)
      .map(([id, status]) => `${descrever(id)} → ${status}`)
      .sort()

    expect(
      naoChegaram,
      'No espelho o único handler possível lança 501. Operação que responde outra coisa ' +
        'morreu ANTES do handler — na validação de schema do contrato —, e o corpo/query que ' +
        '`exemploDe` gerou não basta mais para ela.\n\n' +
        'Isto NÃO é defeito do servidor: é a sonda deste arquivo ficando cega. Enquanto estiver ' +
        'vermelho, o caso 2 abaixo não sabe distinguir "servida" de "501 escondido atrás de um ' +
        '400". Conserte `exemploDe` (schema novo que ele não sabe preencher) e só então volte.',
    ).toEqual([])
  })
})

describe('2. toda operação é servida OU está no inventário, com motivo', () => {
  it('nenhuma operação responde 501 sem estar nomeada em PENDENTES', () => {
    const orfas = pendentesNaoDeclaradas(noReal, PENDENTES).map(descrever)

    expect(
      orfas,
      'Operação publicada no contrato que responde 501 e que ninguém nomeou. O cliente recebe ' +
        '"não implementado" e nenhuma outra parte da bateria percebe.\n\n' +
        'Ou implemente o handler em `src/core/http/servidor.ts`, ou acrescente o `operationId` a ' +
        'PENDENTES neste arquivo, no MESMO commit, com o motivo e a issue no valor. O inventário ' +
        'existe para dar DONO à dívida, não para calá-la.',
    ).toEqual([])
  })

  it('nome que já é servido sai do inventário — a lista encolhe', () => {
    const resolvidas = inventarioJaImplementado(noReal, PENDENTES).map(descrever)

    expect(
      resolvidas,
      'A operação ganhou handler e o nome continua em PENDENTES. Tire-o no mesmo commit: ' +
        'enquanto estiver aí, ela pode voltar a responder 501 e esta guarda não vai reclamar — ' +
        'que é exatamente o "501 esquecido" que o arquivo existe para impedir.',
    ).toEqual([])
  })

  it('só nomeia operação que o contrato declara', () => {
    expect(
      inventarioForaDoContrato(declaradas, PENDENTES),
      'Nome em PENDENTES que não existe no contrato — sobra de renomeação. Entrada morta é pior ' +
        'que entrada nenhuma: ela silencia a operação NOVA que um dia herdar aquele `operationId`.',
    ).toEqual([])
  })

  it('toda entrada carrega motivo de verdade, não etiqueta', () => {
    expect(
      inventarioSemMotivo(PENDENTES),
      `Entrada de PENDENTES sem motivo utilizável (vazio, com menos de ${TAMANHO_MINIMO_DO_MOTIVO} ` +
        'caracteres, ou palavra de enfeite). Escreva a causa e a issue: "contrato publicou em ' +
        'web#NNN; falta a migração 00NN — api#NNN". Nome sem motivo envelhece mudo, e seis meses ' +
        'depois ninguém sabe se é dívida viva ou lixo.',
    ).toEqual([])
  })
})

describe('3. a guarda sabe reprovar (falsificada com dados de mentira)', () => {
  const respostas = new Map<string, number>([
    ['ListWorks', 200],
    ['CreateWork', 501],
    ['GetWork', 501],
  ])

  it('acusa a operação em 501 que ninguém nomeou', () => {
    expect(
      pendentesNaoDeclaradas(respostas, { CreateWork: 'motivo suficientemente longo — api#1' }),
    ).toEqual(['GetWork'])
  })

  it('o inventário cala aquele nome, e SÓ aquele', () => {
    expect(
      pendentesNaoDeclaradas(respostas, {
        CreateWork: 'motivo suficientemente longo — api#1',
        GetWork: 'outro motivo suficientemente longo — api#2',
      }),
    ).toEqual([])
  })

  it('acusa nome de inventário que já é servido', () => {
    expect(
      inventarioJaImplementado(respostas, {
        ListWorks: 'x'.repeat(40),
        CreateWork: 'y'.repeat(40),
      }),
    ).toEqual(['ListWorks'])
  })

  it('não acusa nome que o contrato deixou de declarar (é o outro caso que pega)', () => {
    // `inventarioJaImplementado` só olha o que a sonda respondeu. Nome ausente da
    // sonda é problema de `inventarioForaDoContrato` — cada caso com uma falha
    // só, senão a mensagem de erro deixa de dizer o que consertar.
    expect(inventarioJaImplementado(respostas, { RotaQueSumiu: 'z'.repeat(40) })).toEqual([])
  })

  it('acusa nome de inventário fora do contrato', () => {
    expect(
      inventarioForaDoContrato(new Set(['ListWorks', 'CreateWork']), {
        RotaQueSumiu: 'w'.repeat(40),
        ListWorks: 'v'.repeat(40),
      }),
    ).toEqual(['RotaQueSumiu'])
  })

  it('acusa motivo vazio, curto e de enfeite — e aceita o motivo de verdade', () => {
    expect(
      inventarioSemMotivo({
        Vazio: '',
        SoEspaco: '   ',
        Curto: 'falta migração',
        Enfeite: 'TODO',
        EnfeiteComEspaco: '  wip  ',
        Bom: 'contrato publicou em web#301; falta a migração 0031 — api#95',
      }),
    ).toEqual(['Curto', 'Enfeite', 'EnfeiteComEspaco', 'SoEspaco', 'Vazio'])
  })

  it('o coletor lê método E caminho, e ignora `parameters` de nível de caminho', () => {
    const falso: Contrato = {
      paths: {
        '/api/coisas': {
          get: { operationId: 'ListCoisas' },
          post: {
            operationId: 'CreateCoisa',
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['nome'],
                    properties: { nome: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
        // `parameters` no nível do caminho não é operação. Entrar como uma faria a
        // guarda cobrar 501 de algo que não é rota.
        '/api/coisas/{id}': { parameters: [], put: { operationId: 'UpdateCoisa' } },
      },
    }
    expect(operacoesDoContrato(falso)).toEqual([
      {
        caminho: '/api/coisas',
        metodo: 'get',
        operationId: 'ListCoisas',
        url: '/api/coisas',
        payload: undefined,
      },
      {
        caminho: '/api/coisas',
        metodo: 'post',
        operationId: 'CreateCoisa',
        url: '/api/coisas',
        payload: { nome: 'x' },
      },
      {
        caminho: '/api/coisas/{id}',
        metodo: 'put',
        operationId: 'UpdateCoisa',
        url: `/api/coisas/${ID_INEXISTENTE}`,
        payload: undefined,
      },
    ])
  })

  it('o gerador põe query param obrigatório na URL, e ignora o opcional', () => {
    const falso: Contrato = {
      paths: {
        '/api/agenda': {
          get: {
            operationId: 'ListAgenda',
            parameters: [
              {
                name: 'from',
                in: 'query',
                required: true,
                schema: { type: 'string', format: 'date' },
              },
              { name: 'q', in: 'query', schema: { type: 'string' } },
              {
                name: 'id',
                in: 'path',
                required: true,
                schema: { type: 'string', format: 'uuid' },
              },
            ],
          },
        },
      },
    }
    expect(operacoesDoContrato(falso)[0]?.url).toBe('/api/agenda?from=2026-01-01')
  })

  it('o gerador resolve $ref, allOf e enum, e só preenche o obrigatório', () => {
    const falso: Contrato = {
      paths: {},
      components: {
        schemas: {
          Base: {
            type: 'object',
            required: ['tipo'],
            properties: { tipo: { type: 'string', enum: ['a', 'b'] } },
          },
          Novo: {
            allOf: [
              { $ref: '#/components/schemas/Base' },
              {
                type: 'object',
                required: ['quantidade'],
                properties: {
                  quantidade: { type: 'integer', minimum: 3 },
                  opcional: { type: 'string' },
                },
              },
            ],
          },
        },
      },
    }
    expect(exemploDe(falso, { $ref: '#/components/schemas/Novo' })).toEqual({
      tipo: 'a',
      quantidade: 3,
    })
  })

  it('o gerador não entra em laço com schema recursivo', () => {
    const falso: Contrato = {
      paths: {},
      components: {
        schemas: {
          No: {
            type: 'object',
            required: ['nome', 'filho'],
            properties: { nome: { type: 'string' }, filho: { $ref: '#/components/schemas/No' } },
          },
        },
      },
    }
    expect(exemploDe(falso, { $ref: '#/components/schemas/No' })).toEqual({ nome: 'x', filho: 'x' })
  })
})

// --- 4. o 501 CONDICIONAL --------------------------------------------------

/**
 * A metade que a sonda não alcança, e por isso precisa de outra guarda.
 *
 * Não há sonda aqui de propósito: montar o corpo que dispara cada recusa seria
 * reimplementar a validação de três módulos dentro deste arquivo, e o
 * comportamento já é medido onde ele mora (`tests/parceiros.test.ts` bloco 0,
 * `tests/vendas.test.ts` bloco 1b, `tests/orcamento.test.ts`). O que falta — e
 * que estas duas asserções dão — é o CONTRATO e o servidor não divergirem em
 * silêncio sobre quem pode responder 501.
 */
describe('4. o 501 que tem handler é declarado no contrato', () => {
  it('as seis condicionais declaram 501', () => {
    const semDeclarar = Object.keys(CONDICIONAIS).filter((id) => {
      const op = operacoes.find((o) => o.operationId === id)
      const item = op ? contrato.paths[op.caminho]?.[op.metodo] : undefined
      return (
        (item as { responses?: Record<string, unknown> } | undefined)?.responses?.['501'] ===
        undefined
      )
    })
    expect(semDeclarar).toEqual([])
  })

  /**
   * Nos DOIS sentidos, como toda allowlist deste repo: 501 declarado no
   * contrato sem linha aqui é 501 que voltou a não ter dono. O inventário de
   * `PENDENTES` não entra na conta — aquelas não declaram 501 no documento, e
   * declarar seria escrever no contrato do front o que é fase deste servidor.
   */
  it('nenhum 501 declarado no contrato ficou sem dono', () => {
    const declaram501 = operacoes
      .filter((o) => {
        const item = contrato.paths[o.caminho]?.[o.metodo] as
          | { responses?: Record<string, unknown> }
          | undefined
        return item?.responses?.['501'] !== undefined
      })
      .map((o) => o.operationId)
    expect(declaram501.sort()).toEqual(Object.keys(CONDICIONAIS).sort())
  })

  it('condicional tem handler — não pode estar também no inventário', () => {
    const nosDois = Object.keys(CONDICIONAIS).filter((id) => id in PENDENTES)
    expect(nosDois).toEqual([])
  })

  it('o motivo diz o campo e o dono, como o do inventário', () => {
    expect(inventarioSemMotivo(CONDICIONAIS)).toEqual([])
  })
})
