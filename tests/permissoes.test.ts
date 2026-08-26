/**
 * Permissão por AÇÃO — o que o papel do vínculo CONTÉM, e não em que degrau ele
 * está.
 *
 * Este arquivo é o par de `papeis.test.ts`. Lá se mede que a matriz cobre o
 * contrato e que a borda recusa; aqui se mede as três coisas que a troca de
 * modelo (issue #84, decisão do user em 2026-08-22) precisa provar:
 *
 *   1. **O catálogo não tem fantasia.** Toda permissão declarada no código é
 *      exigida por alguma família de caminho. Permissão que ninguém confere é
 *      checkbox que não faz nada — e a tela da fase 2 mentiria para quem o
 *      desmarcasse.
 *   2. **A conversão preservou os cinco.** A matriz ANTIGA está congelada aqui
 *      dentro, com a escala antiga junto, e cada par (papel, família) é conferido
 *      contra o que os templates da `0031` concedem. É a compat, medida — não
 *      prometida.
 *   3. **O modelo novo é mesmo um conjunto, não uma escala disfarçada.** Um papel
 *      criado por checkbox, que não é nenhum dos cinco, escreve numa família e é
 *      recusado na outra. Sob escala linear isso não teria como acontecer.
 *
 * O que NÃO se mede aqui, e é de propósito: leitura. Ela não passa por permissão
 * nenhuma — quem tem vínculo lê tudo da empresa em que tem vínculo, e o RLS já
 * garante que "tudo" é só o da empresa declarada.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  PERMISSAO_RESERVADA,
  PERMISSOES,
  PERMISSOES_DE_ACAO,
  PERMISSOES_FINAS,
  type Permissao,
  type Poder,
  poderPermite,
  TEMPLATES,
} from '../src/core/auth/permissoes.ts'
import { protegerSenha } from '../src/core/auth/senha.ts'
import { type EntradaDaMatriz, MATRIZ } from '../src/core/http/classificacao.ts'
import { construirServidor } from '../src/core/http/servidor.ts'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { esquecerOrganizacao } from '../src/core/tenancy/organizacao.ts'
import { type Banco, subirBanco, vincular } from './apoio/banco.ts'

const SEGREDO = 'segredo-de-teste-com-mais-de-32-caracteres'
const SENHA = 'senha-de-teste-123'

// --- 0. o catálogo não tem permissão que ninguém exige (sem banco) -------------

/**
 * Permissões declaradas no catálogo que ninguém exige.
 *
 * "Ninguém" tem duas metades desde as permissões especiais (api#84 fase 1 das
 * exceções): a família de CAMINHO, que a borda confere antes do handler, e a
 * condição de CORPO, que só o handler pode conferir porque depende do que foi
 * mandado. A segunda entra por `finas`, e o que ela compra em troca da folga
 * está em `tests/permissoes-especiais.test.ts`: lá cada entrada de
 * `PERMISSOES_FINAS` é obrigada a ter cenário HTTP medindo 403 sem a permissão e
 * sucesso com ela. Sem aquela metade, esta lista viraria a porta dos fundos por
 * onde a fantasia volta.
 */
function permissoesSemDono(
  catalogo: readonly string[],
  matriz: ReadonlyArray<EntradaDaMatriz>,
  finas: readonly string[] = [],
): string[] {
  const exigidas = new Set<string>(matriz.map(([, permissao]) => permissao as string))
  for (const fina of finas) exigidas.add(fina)
  return catalogo.filter((permissao) => !exigidas.has(permissao)).sort()
}

describe('0. o catálogo e a matriz se cobrem', () => {
  it('toda permissão do catálogo é exigida por alguma família de caminho', () => {
    expect(
      permissoesSemDono(PERMISSOES, MATRIZ, [
        ...PERMISSOES_FINAS,
        ...PERMISSOES_DE_ACAO.map((a) => a.permissao),
      ]),
      'Permissão declarada no catálogo que nenhum caminho exige. Ela aparece como checkbox na ' +
        'tela de papéis e desmarcá-la não muda nada — quem a desmarcou fica achando que fechou ' +
        'alguma coisa. Permissão nasce JUNTO do código que a exige: ou entra a linha na matriz ' +
        'de `classificacao.ts`, ou a permissão sai do catálogo.',
    ).toEqual([])
  })

  it('toda permissão de AÇÃO tem bateria que mede a recusa', () => {
    // A folga dada acima tem preço, e é este caso. Sem ele, acrescentar um nome
    // a `PERMISSOES_DE_ACAO` bastaria para tirar a permissão da régua do
    // catálogo sem escrever enforcement nenhum — o mesmo buraco que
    // `PERMISSOES_FINAS` teve de tapar com `tests/permissoes-especiais.test.ts`.
    //
    // A conferência é sobre o ARQUIVO porque a bateria de cada uma vive no
    // módulo dela: impressão mede em `tests/impressao.test.ts`, junto do PDF
    // que a rota devolve, e não faria sentido reimplementar a sonda aqui.
    const semMedicao: string[] = []
    for (const acao of PERMISSOES_DE_ACAO) {
      const caminho = path.resolve(import.meta.dirname, '..', acao.bateria)
      if (!existsSync(caminho)) {
        semMedicao.push(`${acao.permissao}: a bateria ${acao.bateria} não existe`)
        continue
      }
      const conteudo = readFileSync(caminho, 'utf8')
      if (!conteudo.includes(acao.permissao)) {
        semMedicao.push(`${acao.permissao}: ${acao.bateria} não cita a permissão`)
      }
      if (!conteudo.includes('403')) {
        semMedicao.push(`${acao.permissao}: ${acao.bateria} não afirma 403 em lugar nenhum`)
      }
    }
    expect(
      semMedicao,
      'Permissão de AÇÃO sem cenário que meça a recusa. Ou a bateria declarada em ' +
        '`PERMISSOES_DE_ACAO` mede o 403, ou a permissão sai da lista e volta para a régua ' +
        'por caminho.',
    ).toEqual([])
  })

  it('a guarda sabe reprovar — catálogo de mentira com permissão órfã', () => {
    // Sem este caso, a guarda acima ficaria verde para sempre no dia em que
    // `PERMISSOES` ou `MATRIZ` mudasse de forma e ela passasse a percorrer lista
    // vazia. É o modo de falha que `tests/procedencia.test.ts` já pagou uma vez.
    expect(
      permissoesSemDono(
        ['parceiros:editar', 'depositos:gerenciar'],
        [['/api/partners', 'parceiros:editar']],
      ),
    ).toEqual(['depositos:gerenciar'])
  })

  it('o catálogo foi lido de verdade — tem permissão, não zero', () => {
    expect(PERMISSOES.length).toBeGreaterThanOrEqual(10)
    // `modulo:acao-com-hifen` — o hífen entrou com `venda:desconto-acima-do-teto`.
    // A chave continua sendo kebab de uma linha só: sem maiúscula, sem espaço,
    // sem segundo `:`, porque o módulo do catálogo publicado sai do prefixo até
    // o primeiro `:` (`src/modules/papeis/catalogo.ts`).
    expect(PERMISSOES.every((p) => /^[a-z]+:[a-z]+(-[a-z]+)*$/.test(p))).toBe(true)
  })

  it('permissão FINA é do catálogo, e não tem linha na matriz', () => {
    // As duas metades da mesma decisão. Uma fina fora de `PERMISSOES` seria
    // texto solto que o tipo não cobre; uma fina COM linha na matriz teria duas
    // autoridades decidindo o mesmo — a borda fecharia a família inteira para
    // quem não a tem, que é o contrário do que "exceção" significa.
    for (const fina of PERMISSOES_FINAS) {
      expect(PERMISSOES as readonly string[], `${fina} fora do catálogo`).toContain(fina)
      expect(
        MATRIZ.some(([, permissao]) => permissao === fina),
        `${fina} tem linha na matriz por caminho — exceção de corpo não fecha família`,
      ).toBe(false)
    }
  })

  it('a guarda da fina sabe reprovar — fina que ninguém confere continua órfã', () => {
    // Prova que `finas` não é um passe livre: ela só cobre o que está NA lista.
    expect(
      permissoesSemDono(['venda:alterar-valor', 'venda:inventada'], [], ['venda:alterar-valor']),
    ).toEqual(['venda:inventada'])
  })
})

// --- 1. COMPAT: os cinco papéis escrevem exatamente onde escreviam ------------

/** A escala antiga, congelada junto. Era `alcanca()` em `src/core/auth/papeis.ts`. */
const NIVEL_ANTIGO = {
  viewer: 0,
  'operator-sales': 1,
  'operator-full': 2,
  admin: 3,
  owner: 4,
} as const

type Papel = keyof typeof NIVEL_ANTIGO
const PAPEIS = Object.keys(NIVEL_ANTIGO) as Papel[]

/**
 * A matriz ANTIGA, congelada. Estado da `main` em 2026-08-22, antes da #84 —
 * já com `/api/catalog-lookups` em `operator-full` (issue #66).
 *
 * Congelada e não importada de propósito: se ela viesse do código de hoje, este
 * arquivo compararia a conversão consigo mesma e ficaria verde para sempre.
 * Ela é a afirmação histórica do que o sistema fazia, e é contra ela que a compat
 * se mede.
 */
const MATRIZ_ANTIGA: ReadonlyArray<readonly [string, Papel]> = [
  ['/api/employees', 'admin'],
  ['/api/catalog-lookups', 'operator-full'],
  ['/api/products', 'operator-full'],
  ['/api/variants', 'operator-full'],
  ['/api/quotes', 'operator-sales'],
  ['/api/orders', 'operator-sales'],
  ['/api/crm', 'operator-sales'],
  ['/api/partners', 'operator-sales'],
  ['/api/works', 'operator-sales'],
  ['/api/activities', 'operator-sales'],
  ['/api/tasks', 'operator-sales'],
  ['/api/todos', 'operator-sales'],
  ['/api/projects', 'owner'],
  ['/api/dashboard', 'owner'],
]

const alcancava = (papel: Papel, minimo: Papel): boolean =>
  NIVEL_ANTIGO[papel] >= NIVEL_ANTIGO[minimo]

/**
 * A ÚNICA diferença de comportamento que a conversão introduz, e ela é decisão
 * do user: `admin` virou papel de sistema ("acesso completo") e passou a
 * alcançar as duas famílias que a escala reservava só ao `owner`.
 *
 * Nenhuma das duas tem escrita no contrato de hoje, então não há caminho HTTP em
 * que isso seja observável agora. Está aqui porque diferença declarada tem de
 * viver num caso que reprova quando ela deixar de valer — e porque, no dia em
 * que a primeira escrita de `/api/projects` entrar no contrato, quem a
 * implementar precisa achar esta linha e decidir de novo.
 */
/**
 * Famílias que entraram na matriz DEPOIS da conversão de escala para catálogo.
 *
 * Não têm compat a provar — não existiam quando a escala existia. Estão listadas
 * para que família nova não entre calada por baixo da guarda de igualdade: quem
 * acrescentar uma linha na matriz e não aqui reprova, e é aí que alguém decide o
 * acesso dela em vez de herdá-lo por acidente.
 *
 * `/api/roles` e `/api/permissions` chegaram com o contrato da `web#292`.
 * `/api/stock-locations` chegou com a `web#300` (api#79 fase 2) e é a primeira
 * família a NASCER pedindo permissão nomeada em vez de herdar uma: ela exige
 * `depositos:gerenciar`, que nenhum template de fábrica concede — só
 * `Proprietário` e `Administrador` a alcançam, por `grants_all`. O caso seguinte
 * mede isso.
 *
 * `/api/payment-terms` e `/api/installment-policy` chegaram com a `web#307`
 * (api#103) e seguem o mesmo desenho: exigem `pagamento:gerenciar`, que nenhum
 * template concede. Escolher a condição num documento é `orcamento:editar`, o dia
 * a dia de quem vende; MUDAR o teto de parcelas muda o que todo vendedor da
 * empresa pode oferecer, e essa é outra decisão.
 */
const NASCIDAS_DEPOIS: readonly string[] = [
  '/api/installment-policy',
  '/api/payment-terms',
  '/api/permissions',
  // `/api/reports` (web#314, dez operações, issue #111) nasceu FECHADA porque não
  // há decisão de produto sobre quem escreve — e ali isso custa nada, porque as
  // dez são GET e esta coluna só governa escrita.
  //
  // `/api/services` (web#308, api#101) também nasceu fechada, e ABRIU: ver
  // `ABERTAS_A_TEMPLATE`, logo abaixo.
  '/api/reports',
  '/api/roles',
  '/api/services',
  '/api/stock-locations',
  // COMPRAS (G2, `web#316`). Deixaram de cair em `PERMISSAO_RESERVADA` na
  // api#162 — a matriz passou a exigir `compras:editar`, que o contrato nomeia
  // nas duas criações — e **continuam fora do alcance de todo template de
  // fábrica**: o contrato diz QUAL permissão, não QUEM a recebe. `Proprietário` e
  // `Administrador` alcançam por `grants_all`; o resto se monta no checkbox.
  //
  // `/api/purchases` leva a mesma linha embora só publique GET: esta coluna
  // governa ESCRITA, então nenhuma das duas consultas passa por ela hoje — e o
  // dia em que a família ganhar escrita, ela nasce com o poder da família em vez
  // de cair no fechamento por omissão.
  '/api/purchase-orders',
  '/api/purchase-requests',
  '/api/purchases',
  // O BLOCO FÍSICO da venda (G4). Três linhas novas, e as três decidem coisas
  // diferentes — é o motivo de não serem uma só:
  //
  // `/api/orders/:id/items/:lineNumber/release` exige `venda:liberar-entrega`,
  // que nenhum template de fábrica concede. Nasce fechada e é DECISÃO: liberar
  // reserva saldo e promete a peça ao cliente, e conceder a todo `Operação
  // completa` existente seria dar poder novo a quem já está em produção — efeito
  // que implementar handler não pode ter.
  //
  // `/api/deliveries` e `/api/picking-queue` pedem `pedidos:editar`, a mesma do
  // documento de que derivam. Não nascem fechadas de propósito: carregar o
  // caminhão é execução do que já foi autorizado, e exigir papel próprio poria a
  // expedição parada esperando um `admin`. Quem NÃO pode é quem também não pode
  // mexer no pedido.
  '/api/deliveries',
  '/api/orders/:id/items/:lineNumber/release',
  '/api/picking-queue',
  // HERDADAS do `sync:contract` desta PR, de dois trilhos alheios: perfil de
  // custo (`web#335`) e comissões (`web#337`). Nascem FECHADAS em
  // `sistema:administrar` — sem módulo, sem tabela, sem handler no api —, e a
  // linha existe para dar DONO à dívida, não para decidir política que não é
  // deste trilho.
  '/api/commissions',
  '/api/cost-profiles',
  '/api/technical-reserves',
  '/api/goods-receipts',
  '/api/price-indexes',
  '/api/table-prices',
  // OS TRÊS SUB-RECURSOS DE COMISSÃO (api#118, FASE B do G8), e eles são a razão
  // de esta lista existir com esse nome.
  //
  // Não são famílias novas do contrato: os CAMINHOS já existiam, dentro de
  // `/api/orders`, `/api/employees` e `/api/partners`. O que é novo é a LINHA na
  // matriz — e ela entrou para TIRAR poder, não para dar. Sem ela os três
  // herdavam a permissão do pai (`pedidos:editar`, `colaboradores:gerenciar`,
  // `parceiros:editar`), e o Vendedor gravaria o próprio percentual de comissão.
  //
  // Nascem em `sistema:administrar`, a MESMA de `/api/commissions` e
  // `/api/technical-reserves`, e por isso não há template de fábrica que as
  // alcance. O contrato pede "admin ou superior, e é INTERINO"; a permissão
  // nomeada é decisão do modelo por AÇÃO, e escolher aqui uma das existentes
  // seria decidir, por um trilho de comissão, quem mexe no rateio dos outros.
  // IMPRESSÃO e ETIQUETAS, herdadas pelo `sync:contract` que destravou o
  // `check:contract` desta PR. Nascem FECHADAS em `sistema:administrar` — sem
  // módulo, sem tabela, sem handler no api —, e a linha dá DONO à dívida.
  '/api/label-layouts',
  '/api/labels',
  '/api/print-settings',
  // O TIMBRE (`web#373`, api#163 fase C). Exige `impressao:configurar`, que
  // nenhum template de fábrica concede — a mesma das duas de cima, e a linha
  // acima já não descreve estas três: a `0083`/`0084` deram tabela às outras e
  // esta tem handler. O que continua valendo é o fechamento: só `Proprietário`
  // e `Administrador` alcançam por `grants_all`, e o resto se monta no checkbox.
  //
  // Fechada é a resposta CERTA aqui, e não herança: o timbre é razão social,
  // CNPJ e Inscrição Estadual carimbados em todo papel que sai da empresa. Quem
  // edita orçamento não precisa disso, e `tenants` não tem RLS para segurar
  // engano.
  '/api/company-letterhead',
  // HERDADAS pelo `sync:contract` desta MESMA PR, de dois trilhos alheios:
  // ciclo de credencial/suporte (`web#366`) e financeiro/caixa (G7). Nascem
  // FECHADAS em `sistema:administrar` — sem módulo e sem handler no api, todas
  // em 501 —, e a linha existe para dar DONO à dívida, não para decidir política
  // que não é deste trilho. Escolher aqui uma ação existente seria, por um
  // trilho de impressão, decidir quem mexe no caixa dos outros.
  '/api/platform/support-grants',
  // MULTIEMPRESA (`web#374`). Nasce FECHADA e é decisão, não inércia: criar ou
  // desativar empresa muda o alcance do isolamento de todo mundo, e isso fica
  // acima de qualquer papel de fábrica — a mesma linha de `/api/permissions`.
  '/api/tenants',
  '/api/financial-titles',
  '/api/financial-installments',
  '/api/financial-settlements',
  '/api/cash-movements',
  '/api/cash-transfers',
  '/api/bank-accounts',
  '/api/cash-registers',
  '/api/payment-modes',
  '/api/employees/:id/commission-tiers',
  '/api/orders/:id/participants',
  '/api/partners/:id/commission-tiers',
]

/**
 * As nascidas depois que um template de FÁBRICA alcança, e a permissão que abre.
 *
 * Subconjunto de `NASCIDAS_DEPOIS`, e existe porque a lista de cima presumia uma
 * coisa que deixou de ser verdade: que toda família nova nasce fora do alcance de
 * todo template. Nasce, sim — o padrão do repo é fechar, para que caminho
 * esquecido pare de funcionar em vez de funcionar calado. O que não vale é ficar
 * fechada por inércia depois que a decisão chega.
 *
 * `/api/services` é a primeira a sair de lá. A decisão é do contrato, e está
 * escrita em `CreateService`: "**Papel: `operator-full` ou superior**, a mesma
 * linha de corte de `products` e `catalog-lookups`". Por isso a linha da matriz é
 * `produtos:editar`, que é exatamente a permissão que já desenha essa linha —
 * uma `servicos:editar` nova com o mesmo corte não separaria poder nenhum, só
 * criaria um segundo lugar onde esquecer de conceder.
 *
 * Entrar aqui é declaração, e o caso abaixo a mede nos dois sentidos: o template
 * nomeado TEM de alcançar, e os que não estão nomeados NÃO podem alcançar.
 */
const ABERTAS_A_TEMPLATE: Readonly<Record<string, readonly string[]>> = {
  '/api/services': ['operator-full'],
  // O ROMANEIO e a FILA (G4) nascem abertas aos dois templates de venda, e a
  // declaração é o que separa isso de inércia: as duas pedem `pedidos:editar`,
  // que `Vendedor` e `Operação completa` já têm, então elas abrem porque a linha
  // da matriz aponta para a permissão do DOCUMENTO — não porque ninguém pensou.
  //
  // A decisão é a assimetria da escada: liberar (o ato que compromete a peça)
  // fica fechado em `venda:liberar-entrega`; separar, carregar e fechar o
  // romaneio são execução do que já foi autorizado. Fechar estas duas poria a
  // expedição esperando um `admin` para dar baixa no que já está no caminhão.
  '/api/deliveries': ['operator-sales', 'operator-full'],
  '/api/picking-queue': ['operator-sales', 'operator-full'],
}

const DIFERENCA_DECLARADA: ReadonlySet<string> = new Set([
  'admin@/api/projects',
  'admin@/api/dashboard',
])

/** O poder do template, do jeito que a borda o monta a partir do banco. */
function poderDoTemplate(slug: string): Poder {
  const template = TEMPLATES.find((t) => t.slug === slug)
  if (!template) throw new Error(`sem template para ${slug}`)
  return { papel: slug, tudo: template.tudo, permissoes: new Set(template.permissoes) }
}

/** A ação que o caminho exige HOJE, pela matriz nova. */
function exigidaHoje(prefixo: string): Permissao {
  const linha = MATRIZ.find(([p]) => p === prefixo)
  if (!linha) throw new Error(`a matriz de hoje não tem linha para ${prefixo}`)
  return linha[1]
}

describe('1. compat — a conversão não mexeu no que os cinco papéis escrevem', () => {
  it('nenhuma família da matriz antiga sumiu, e as nascidas depois são declaradas', () => {
    // Se a matriz de hoje perdesse uma família, a varredura abaixo continuaria
    // passando sobre as que sobraram e a diferença passaria calada. Por isso o
    // conjunto ANTIGO é cobrado por igualdade contra o que sobreviveu.
    const deHoje = new Set(MATRIZ.map(([p]) => p))
    const sumiram = MATRIZ_ANTIGA.map(([p]) => p).filter((p) => !deHoje.has(p))
    expect(sumiram, 'família que a conversão perdeu — a compat abaixo não a cobriria').toEqual([])

    // Família NOVA não tem compat a provar: ela não existia quando a escala
    // existia, então não há "o que respondia antes". Mas também não pode entrar
    // calada — a lista abaixo é onde alguém declara que sabe da nova e decidiu o
    // acesso dela de propósito, e o caso seguinte é quem mede essa decisão.
    const antigas = new Set(MATRIZ_ANTIGA.map(([p]) => p))
    const novas = MATRIZ.map(([p]) => p).filter((p) => !antigas.has(p))
    expect(novas.sort(), 'família nova na matriz sem entrada em NASCIDAS_DEPOIS').toEqual(
      [...NASCIDAS_DEPOIS].sort(),
    )
  })

  it('as famílias nascidas depois: só papel de SISTEMA escreve nelas — salvo as declaradas', () => {
    // `/api/roles` e `/api/permissions` chegaram com a `web#292`. As duas ficam
    // fora do alcance de todo template de fábrica, e isso é decisão, não
    // acidente: quem monta papel monta PODER, e um Vendedor que pudesse criar
    // papéis se daria qualquer acesso em dois cliques.
    //
    // `/api/stock-locations` (api#79 fase 2) cai do mesmo lado por outro
    // caminho: `depositos:gerenciar` existe no catálogo e nenhum template de
    // fábrica a concede — nem `Operação completa`, que movimenta estoque. Mexer
    // no galpão não é o mesmo poder que lançar entrada e saída nele.
    // `/api/services` é a exceção DECLARADA, e o mesmo laço a cobra: onde
    // `ABERTAS_A_TEMPLATE` nomeia um template, ele tem de alcançar; onde não
    // nomeia, o de fábrica continua de fora. Sem isto, abrir uma família por
    // engano passaria como "template alcança, ora essa".
    for (const prefixo of NASCIDAS_DEPOIS) {
      const abertaPara = ABERTAS_A_TEMPLATE[prefixo] ?? []
      for (const papel of PAPEIS) {
        const poder = poderDoTemplate(papel)
        const escreve = poderPermite(poder, exigidaHoje(prefixo))
        const ehDeSistema = TEMPLATES.find((t) => t.slug === papel)?.tudo === true
        expect(escreve, `${papel} em ${prefixo}`).toBe(ehDeSistema || abertaPara.includes(papel))
      }
    }
  })

  it('toda família de `ABERTAS_A_TEMPLATE` está entre as nascidas depois', () => {
    // A lista de exceções não pode nomear família que a de cima não conhece —
    // seria exceção a uma regra que não a alcança, e ela envelheceria muda.
    const declaradas = new Set(NASCIDAS_DEPOIS)
    const soltas = Object.keys(ABERTAS_A_TEMPLATE).filter((p) => !declaradas.has(p))
    expect(soltas, 'exceção declarada para família que não está em NASCIDAS_DEPOIS').toEqual([])
  })

  it('cada um dos 5 × cada uma das 14 famílias responde igual ao que respondia', () => {
    const divergencias: string[] = []
    for (const papel of PAPEIS) {
      const poder = poderDoTemplate(papel)
      for (const [prefixo, papelAntigo] of MATRIZ_ANTIGA) {
        const antes = alcancava(papel, papelAntigo)
        const agora = poderPermite(poder, exigidaHoje(prefixo))
        if (antes === agora) continue
        if (DIFERENCA_DECLARADA.has(`${papel}@${prefixo}`)) continue
        divergencias.push(`${papel} em ${prefixo}: antes ${antes}, agora ${agora}`)
      }
    }
    expect(
      divergencias.sort(),
      'A conversão para permissões mudou o que um dos cinco papéis pode escrever. Diferença ' +
        'de propósito entra em `DIFERENCA_DECLARADA`, com o motivo escrito ao lado; sem isso, ' +
        'é regressão — e do tipo que só aparece como "essa tela parou de funcionar pra mim".',
    ).toEqual([])
  })

  it('`viewer` continua sem escrever em lugar nenhum', () => {
    const poder = poderDoTemplate('viewer')
    for (const [prefixo] of MATRIZ) {
      expect(poderPermite(poder, exigidaHoje(prefixo)), prefixo).toBe(false)
    }
  })

  it('`admin` e `owner` continuam escrevendo em tudo', () => {
    for (const slug of ['admin', 'owner']) {
      const poder = poderDoTemplate(slug)
      for (const permissao of PERMISSOES) {
        expect(poderPermite(poder, permissao), `${slug} / ${permissao}`).toBe(true)
      }
    }
  })

  it('a guarda de compat sabe reprovar — template mutilado acusa a família', () => {
    // Prova que a varredura acima mede alguma coisa: tirar `produtos:editar` do
    // Operação completa tem de aparecer como divergência em `/api/products`.
    const mutilado: Poder = { papel: 'operator-full', tudo: false, permissoes: new Set() }
    expect(poderPermite(mutilado, exigidaHoje('/api/products'))).toBe(false)
    expect(alcancava('operator-full', 'operator-full')).toBe(true)
  })
})

// --- o resto precisa de banco --------------------------------------------------

let banco: Banco
let app: FastifyInstance
/** Papel CUSTOM, criado como o admin criaria: nenhum dos cinco, um checkbox só. */
let financeiro: string
let visualizador: string
let administrador: string

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  esquecerOrganizacao()
  app = await construirServidor({ pool: banco.runtime, segredoDeSessao: SEGREDO })
  await app.ready()

  // O papel que o modelo novo torna possível e o antigo não: ele escreve
  // parceiro e NÃO escreve produto, sem estar em degrau nenhum entre os cinco.
  await banco.dono.query(
    `INSERT INTO org_roles (slug, name, description, kind)
     VALUES ('financeiro', 'Financeiro', 'Criado por checkbox, como o admin criaria.', 'custom')`,
  )
  await banco.dono.query(
    `INSERT INTO org_role_permissions (role_id, permission)
     SELECT id, 'parceiros:editar' FROM org_roles WHERE slug = 'financeiro'`,
  )

  const hash = await protegerSenha(SENHA)
  const entrarComo = async (rotulo: string, papel: string): Promise<string> => {
    const { rows } = await banco.dono.query<{ id: string; email: string }>(
      `INSERT INTO employees (email, name, password_hash, must_change_password)
       VALUES ($1, $2, $3, false) RETURNING id, email`,
      [`${rotulo}-${randomUUID().slice(0, 8)}@cabinet.test`, `Pessoa ${rotulo}`, hash],
    )
    const pessoa = rows[0]
    if (!pessoa) throw new Error(`seed não devolveu ${rotulo}`)
    await comEmpresa(banco.dono, banco.cenario.abacaxi, async (cliente) => {
      await vincular(cliente, banco.cenario.abacaxi, pessoa.id, papel)
    })
    const r = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: pessoa.email, password: SENHA },
    })
    expect(r.statusCode, r.body).toBe(200)
    const c = r.cookies.find((x) => x.name === 'cabinet_sessao')
    if (!c) throw new Error('login não devolveu cookie')
    return `${c.name}=${c.value}`
  }

  financeiro = await entrarComo('financeiro', 'financeiro')
  visualizador = await entrarComo('visualizador', 'viewer')
  administrador = await entrarComo('administrador', 'admin')
}, 120_000)

afterAll(async () => {
  await app?.close()
  await banco?.encerrar()
})

function documento(): string {
  return randomUUID().replace(/\D/g, '').padEnd(14, '0').slice(0, 14)
}

const parceiro = () => ({
  document: documento(),
  legalName: 'Fornecedor da Permissão LTDA',
  tradeName: 'Fornecedor da Permissão',
  email: 'contato@fornecedor.test',
  isCustomer: false,
  isSupplier: true,
  isProfessional: false,
  code: null,
  paymentTerms: null,
  active: true,
})

const produto = () => ({
  code: `P-${randomUUID().slice(0, 8)}`,
  description: 'Produto da permissão',
  active: true,
})

function escrever(cookie: string, url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as never })
}

function esperarRecusaPorPapel(resposta: { statusCode: number; json: () => never; body: string }) {
  expect(resposta.statusCode, resposta.body).toBe(403)
  expect(resposta.json()).toMatchObject({
    status: 403,
    type: 'urn:cabinet:erro:papel-insuficiente',
  })
}

// --- 2. o banco tem o que o código afirma que ele tem --------------------------

describe('2. a `0031` semeia exatamente os templates declarados no código', () => {
  it('os papéis, com o mesmo `slug`, o mesmo NOME, o mesmo tipo e o mesmo `grants_all`', async () => {
    // O `name` entra na comparação, e ele custou uma medição para entrar: o
    // piloto de mutation testing (#85) mostrou CINCO sobreviventes aqui, um por
    // template, todos trocando o nome por `''`. Nada reprovava — porque nada
    // olhava.
    //
    // Não é detalhe cosmético: `name` é o texto que a tela de papéis desenha
    // (`RoleDto.name` no contrato), e é o único campo do template que o admin
    // reconhece. Divergir entre a `0031` e o código deixaria a lista com um nome
    // e o código afirmando outro, sem nada acusar até alguém abrir a tela.
    const { rows } = await banco.dono.query<{
      slug: string
      name: string
      kind: string
      grants_all: boolean
    }>("SELECT slug, name, kind, grants_all FROM org_roles WHERE kind <> 'custom' ORDER BY slug")

    expect(rows).toEqual(
      [...TEMPLATES]
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .map((t) => ({ slug: t.slug, name: t.nome, kind: t.tipo, grants_all: t.tudo })),
    )
  })

  it('as permissões de cada template, uma a uma', async () => {
    for (const template of TEMPLATES) {
      const { rows } = await banco.dono.query<{ permission: string }>(
        `SELECT rp.permission
           FROM org_role_permissions rp
           JOIN org_roles r ON r.id = rp.role_id
          WHERE r.slug = $1 ORDER BY rp.permission`,
        [template.slug],
      )
      expect(
        rows.map((r) => r.permission),
        `template ${template.slug}: a \`0031\` e \`permissoes.ts\` divergiram`,
      ).toEqual([...template.permissoes].sort())
    }
  })

  it('nenhuma linha do banco concede permissão que o catálogo não conhece', async () => {
    // A coluna é texto livre por desenho — o catálogo mora no código, e um CHECK
    // aqui seria a segunda cópia da lista. Esta é a guarda que substitui o CHECK:
    // linha órfã não vira poder nenhum na borda (o `filter` de `poderNoVinculo` a
    // descarta), então ela só existiria para enganar quem lê a tabela.
    const { rows } = await banco.dono.query<{ permission: string }>(
      'SELECT DISTINCT permission FROM org_role_permissions ORDER BY permission',
    )
    const orfas = rows
      .map((r) => r.permission)
      .filter((p) => !(PERMISSOES as readonly string[]).includes(p))
    expect(orfas).toEqual([])
  })

  it('a ação reservada não é concedida a ninguém, nem em `custom`', async () => {
    const { rows } = await banco.dono.query<{ n: string }>(
      'SELECT count(*) AS n FROM org_role_permissions WHERE permission = $1',
      [PERMISSAO_RESERVADA],
    )
    expect(rows[0]?.n).toBe('0')
  })
})

// --- 3. o vínculo aponta para a identidade estável do papel ------------------

describe('3. a `0054` troca o texto solto pela identidade do papel', () => {
  it('vínculo com identificador que não existe em `org_roles` é RECUSADO pelo banco', async () => {
    const { rows } = await banco.dono.query<{ id: string }>(
      `INSERT INTO employees (email, name, password_hash)
       VALUES ($1, 'Pessoa do papel inventado', 'x') RETURNING id`,
      [`inventado-${randomUUID().slice(0, 8)}@cabinet.test`],
    )
    const id = rows[0]?.id
    await expect(
      comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
        cliente.query(
          'INSERT INTO employee_company (tenant_id, employee_id, role_id) VALUES ($1, $2, $3)',
          [banco.cenario.abacaxi, id, randomUUID()],
        ),
      ),
    ).rejects.toThrow(/role_id_fkey|foreign key/i)
  })

  it('papel CUSTOM é aceito no vínculo — coisa que o CHECK dos cinco recusava', async () => {
    // A prova de que a fase 3 (CRUD de papéis) não vai esbarrar no schema: o
    // vínculo do `financeiro` já existe, e ele fez login no `beforeAll`.
    const { rows } = await banco.dono.query<{ kind: string }>(
      "SELECT kind FROM org_roles WHERE slug = 'financeiro'",
    )
    expect(rows[0]?.kind).toBe('custom')
  })
})

// --- 4. o enforcement é por CONJUNTO, e dá para ver ---------------------------

describe('4. um papel criado por checkbox escreve numa família e não na outra', () => {
  it('`/auth/tenants` publica o slug do papel ligado por `role_id`', async () => {
    // Quebra se `vinculosDe` voltar a ler `ec.role`: desde a 0054 a coluna não
    // existe, e o contrato continua publicando a chave humana do papel.
    const r = await app.inject({
      method: 'GET',
      url: '/auth/tenants',
      headers: { cookie: financeiro },
    })

    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toContainEqual(
      expect.objectContaining({ tenantId: banco.cenario.abacaxi, role: 'financeiro' }),
    )
  })

  it('`Financeiro` escreve parceiro — a única ação que ele tem', async () => {
    const r = await escrever(financeiro, '/api/partners', parceiro())
    expect(r.statusCode, r.body).toBe(201)
  })

  it('`Financeiro` é recusado em produto — e não há degrau que explique isso', async () => {
    // Sob a escala linear, um papel que escreve parceiro (`operator-sales`) e não
    // escreve produto (`operator-full`) existia; o que NÃO existia era um papel
    // fora dos cinco. Este caso só passa porque o poder virou conjunto.
    esperarRecusaPorPapel(await escrever(financeiro, '/api/products', produto()))
  })

  it('`Financeiro` LÊ produto mesmo sem poder escrever — leitura não passa por permissão', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/products',
      headers: { cookie: financeiro },
    })
    expect(r.statusCode, r.body).toBe(200)
  })
})

describe('4.1. papel inativo mantém o vínculo, mas esvazia o poder', () => {
  it('publica o vínculo, lê e perde escrita depois de desativado', async () => {
    // O cenário controla seu próprio estado: se `active` for ignorado, a última
    // escrita continua 201; se `vinculosDe` filtrar o papel, a lista perde o
    // vínculo. A restauração impede que falha no meio contamine os outros casos.
    try {
      await banco.dono.query("UPDATE org_roles SET active = true WHERE slug = 'financeiro'")

      const ativa = await escrever(financeiro, '/api/partners', parceiro())
      expect(ativa.statusCode, ativa.body).toBe(201)

      await banco.dono.query("UPDATE org_roles SET active = false WHERE slug = 'financeiro'")

      const vinculos = await app.inject({
        method: 'GET',
        url: '/auth/tenants',
        headers: { cookie: financeiro },
      })
      expect(vinculos.statusCode, vinculos.body).toBe(200)
      expect(vinculos.json()).toContainEqual(
        expect.objectContaining({ tenantId: banco.cenario.abacaxi, role: 'financeiro' }),
      )

      const leitura = await app.inject({
        method: 'GET',
        url: '/api/products',
        headers: { cookie: financeiro },
      })
      expect(leitura.statusCode, leitura.body).toBe(200)

      esperarRecusaPorPapel(await escrever(financeiro, '/api/partners', parceiro()))
    } finally {
      await banco.dono.query("UPDATE org_roles SET active = true WHERE slug = 'financeiro'")
    }
  })
})

describe('5. compat medida no HTTP, não só na tabela', () => {
  it('`viewer` lê e não escreve — o papel continua sendo o que era', async () => {
    const leitura = await app.inject({
      method: 'GET',
      url: '/api/partners',
      headers: { cookie: visualizador },
    })
    expect(leitura.statusCode, leitura.body).toBe(200)
    esperarRecusaPorPapel(await escrever(visualizador, '/api/partners', parceiro()))
  })

  it('`admin` escreve nas três famílias de exigência diferente', async () => {
    // Uma de cada faixa da escala antiga: venda, cadastro-mestre e quem dá
    // acesso. Papel de sistema alcança as três porque alcança tudo — e é isso
    // que "acesso completo" quer dizer.
    const naVenda = await escrever(administrador, '/api/partners', parceiro())
    expect(naVenda.statusCode, naVenda.body).toBe(201)

    const noMestre = await escrever(administrador, '/api/products', produto())
    expect(noMestre.statusCode, noMestre.body).toBe(201)

    const noAcesso = await escrever(administrador, '/api/employees', {
      name: 'Pessoa criada pelo administrador',
      document: null,
      email: `novo-${randomUUID().slice(0, 8)}@cabinet.test`,
      phone: null,
      active: true,
    })
    expect(noAcesso.statusCode, noAcesso.body).toBe(201)
  })
})
