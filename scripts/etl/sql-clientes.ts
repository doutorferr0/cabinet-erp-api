/**
 * ESTÁGIO 3 — CARREGAR. O SQL de clientes que pode rodar duas vezes.
 *
 * Mesmo princípio de `sql.ts`, que este arquivo não toca e do qual reaproveita só
 * o `texto()`: **idempotente por PROCURA, não por `ON CONFLICT`**. `DO UPDATE`
 * reescreveria, a cada execução, o que o operador ajustou pela tela; `DO NOTHING`
 * esconderia que houve conflito. `WHERE NOT EXISTS` diz o que se quer dizer.
 *
 * O que muda em relação aos papéis é que aqui a procura tem DOIS caminhos, e a
 * ordem entre eles é uma decisão:
 *
 * 1. **O vínculo** — `partner_tenant` com este `code` nesta empresa. É a âncora
 *    própria da carga: se ela existe, esta linha já entrou numa execução anterior.
 * 2. **O documento** — `partners` com este CPF/CNPJ. `uq_partners_document` diz
 *    que documento é identidade no ORG, então o parceiro pode já existir por
 *    outro caminho: cadastrado pela tela, ou trazido como FORNECEDOR numa fase
 *    seguinte. Inserir um segundo pararia a carga inteira num erro de chave.
 *
 * O vínculo vem primeiro porque é o mais específico. Quando os dois casam e
 * apontam para parceiros DIFERENTES, o vínculo vence e o documento não é
 * reescrito: um parceiro que já tem código nesta empresa é o desta linha, e
 * mexer no documento dele seria a reescrita que este ETL promete não fazer.
 *
 * ## O `code` é um espaço de nomes SÓ, e a primeira porta tem de dizer o PAPEL
 *
 * Acrescentado pela fase 4 (fornecedor e profissional), e o motivo é que ela
 * tornou o defeito alcançável — enquanto só havia cliente, ele não existia.
 *
 * O legado tem TRÊS numerações independentes: `Cli_Codigo`, `For_codigo` e
 * `Ind_codigo`. O cliente 1, o fornecedor 1 e o profissional 1 são três pessoas
 * diferentes, e as três disputam a mesma coluna `partner_tenant.code`.
 *
 * Medido contra Postgres real com as 59 migrações, carregando cliente →
 * fornecedor → profissional e repetindo a rodada: a SEGUNDA execução do cliente
 * casava o `Cli_Codigo` com o vínculo de um FORNECEDOR de mesmo número e lhe dava
 * `is_customer`. Dois fornecedores viraram clientes por repetir a carga —
 * `partners` não crescia, nada dava erro, e a listagem de clientes passava a
 * mostrar gente que nunca comprou.
 *
 * `AND pp.is_customer` fecha a porta. Ele não muda nada na primeira execução (não
 * há outro papel ainda) e não muda nada quando só cliente é carregado — que é a
 * razão de o defeito ter passado despercebido até aqui. `ix_partner_tenant_code`
 * é NÃO-ÚNICO, o `code` só serve de filtro e busca, e a listagem já recorta por
 * `role`: dois parceiros com `code = '1'`, um cliente e um fornecedor, é
 * exatamente o que a operação quer dizer.
 *
 * A segunda porta continua larga: DOCUMENTO é identidade e não tem papel.
 *
 * ## `cli_situacao` é o `Ativo` do VÍNCULO, não o do cadastro
 *
 * `partners` e `partner_tenant` têm cada um a sua coluna `active`, e a migração
 * 0004 diz por quê: `partner_tenant.active` é "o `Ativo` que o operador vê na
 * listagem" e `partners.active` é o `registrationActive` do grupo — "colapsar os
 * dois num só faria desativar o fornecedor numa empresa apagá-lo da outra".
 *
 * `cli_situacao` é o estado do cliente NAQUELA loja, então ele vai para o vínculo.
 * Escrevê-lo em `partners.active`, que foi a primeira versão disto, errava duas
 * vezes na mesma linha: o cliente inativo no Softlux aparecia ATIVO na listagem
 * (o vínculo nascia com o `DEFAULT true`) e ficava desativado na organização
 * INTEIRA, alcançando empresa que nunca ouviu falar dele.
 *
 * `partners.active` fica com o `DEFAULT true` da tabela e não é escrito aqui —
 * nem no cadastro novo, nem no reaproveitado.
 *
 * ## O ÚNICO `UPDATE` do arquivo, e por que ele não fere o "aditivo"
 *
 * Quando o parceiro já existe pelo documento, ele pode existir com OUTRO papel:
 * a Iluminatti é fornecedora no Cabinet e cliente no Softlux — o mesmo CNPJ, os
 * dois papéis. Reaproveitar o parceiro e parar aí deixaria o cadastro `is_customer
 * = false`, e um cliente que não aparece na lista de clientes não foi importado.
 * Foi medido contra Postgres real, com o banco semeado: 2 dos 8 da amostra caem
 * nesse caso.
 *
 * Então há um `UPDATE`, e ele é MONOTÔNICO: `is_customer` só vai de `false` para
 * `true`, e nenhuma outra coluna é tocada. Isso não é reescrita — é o acréscimo de
 * um papel que o legado afirma e o banco ainda não sabia. `active`, nome, endereço
 * e documento continuam intocados: aqueles o operador pode ter corrigido pela
 * tela, e ali quem está certo é o banco. O autoteste prende a forma exata deste
 * `UPDATE` para que ninguém o alargue depois.
 *
 * ## O código do legado se perde quando o vínculo já existe, e isso é do SCHEMA
 *
 * `partner_tenant` tem UMA coluna `code` por `(empresa, parceiro)`. Se o parceiro
 * reaproveitado já tem vínculo com esta empresa sob outro código — `FOR-001`, do
 * cadastro de fornecedor —, o `Cli_Codigo` não tem onde entrar. Sobrescrever o
 * código existente apagaria o que a empresa já usa; criar um segundo vínculo é o
 * que a chave primária recusa. O cliente entra, o código não, e por isso o
 * `--aplicar` CONFERE depois de aplicar e nomeia cada caso: o dano de descobrir
 * isso pela ausência, meses depois, é maior que o de ler uma lista agora.
 *
 * ## `SET LOCAL` da empresa, e por que não é conveniência
 *
 * `partner_tenant` tem `FORCE ROW LEVEL SECURITY` (migração 0002) — a política
 * vale até para o DONO do schema, que é quem roda isto. Sem a empresa declarada,
 * o `SELECT` de dentro do `NOT EXISTS` não enxergaria as linhas que já entraram:
 * a segunda execução acharia que nada entrou, tentaria inserir tudo de novo e
 * morreria na chave primária `(tenant_id, partner_id)`. A idempotência aqui
 * DEPENDE de a conexão dizer em qual empresa está — o mesmo que o runtime faz a
 * cada request.
 *
 * O arquivo chama `current_setting('app.current_tenant')` SEM o segundo argumento,
 * e isso é escolha: assim, um parâmetro não declarado aborta com
 * `unrecognized configuration parameter` em vez de devolver NULL. A política usa
 * a forma tolerante (`, true`) porque ela precisa recusar em silêncio; uma carga
 * de instalação precisa do oposto — parar alto. Na prática o preâmbulo sempre o
 * declara; a forma estrita é o que garante que ninguém rode os blocos avulsos,
 * fora do arquivo, e leve 9 mil clientes para lugar nenhum.
 *
 * O uuid da empresa não é escrito no arquivo: ele é resolvido pelo `code` dentro
 * da transação. Gravar o uuid tornaria o `.sql` válido só naquele banco, e a
 * primeira vez que alguém o rodasse noutro, ele carregaria 9 mil clientes para a
 * empresa errada — ou para empresa nenhuma, o que é pior, porque não dá erro.
 *
 * ## Uma transação só
 *
 * Metade dos clientes é pior que nenhum: a operação abriria a listagem, veria
 * gente de menos e não teria como saber quem faltou. Ou entram todos, ou nenhum.
 */

import type { ParceiroTraduzido } from './mapa-clientes.ts'
import { texto } from './sql.ts'

/** Comenta as linhas de um bloco para o SQL continuar sendo SQL. */
function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/** A empresa sai de `current_setting`, posto pelo cabeçalho. Ver acima. */
const EMPRESA = `current_setting('app.current_tenant')::uuid`

/**
 * O `INSERT` de um cliente: o parceiro, se ainda não houver, e o vínculo.
 *
 * `existente` usa `UNION ALL` com uma coluna de ordem, e não `UNION`, porque
 * `UNION` deduplicaria ids iguais e continuaria devolvendo DOIS quando o vínculo
 * e o documento apontam para parceiros diferentes — e aí o vínculo seria criado
 * para os dois. `ORDER BY ordem LIMIT 1` resolve o empate onde ele é uma decisão,
 * não onde é um efeito colateral de operador de conjunto.
 *
 * `novo` é CTE que escreve: o Postgres a executa uma vez e até o fim, seja ou não
 * lida — a guarda dela é o `WHERE NOT EXISTS` dela mesma, não o fato de alguém
 * consultá-la.
 */
function bloco(parceiro: ParceiroTraduzido): string {
  const colunas = ['legal_name', ...parceiro.valores.keys()].filter(
    (c, i, todas) => todas.indexOf(c) === i,
  )
  const valorDe = (coluna: string): string =>
    coluna === 'legal_name' ? texto(parceiro.legalName) : texto(parceiro.valores.get(coluna) ?? '')

  const partes: string[] = []
  partes.push(
    comentar([
      `Cli_Codigo ${parceiro.codigo} — ${parceiro.legalName}`,
      parceiro.documento ? `documento ${parceiro.documento}` : 'sem documento no legado',
    ]),
  )

  const porVinculo = [
    '  SELECT pt.partner_id AS id, 0 AS ordem',
    '  FROM partner_tenant pt',
    '  JOIN partners pp ON pp.id = pt.partner_id',
    `  WHERE pt.tenant_id = ${EMPRESA} AND pt.code = ${texto(parceiro.codigo)}`,
    // Ver "O `code` é um espaço de nomes SÓ" no cabeçalho.
    '    AND pp.is_customer',
  ]
  const porDocumento = parceiro.documento
    ? [
        '  UNION ALL',
        '  SELECT p.id, 1',
        '  FROM partners p',
        `  WHERE p.document = ${texto(parceiro.documento)}`,
      ]
    : []

  partes.push(
    [
      'WITH existente AS (',
      ...porVinculo,
      ...porDocumento,
      // `id` desempata: sem critério estável, a escolha entre duas linhas de mesmo
      // `code` mudaria entre execuções — idempotência quebrada por ordenação.
      '  ORDER BY ordem, id',
      '  LIMIT 1',
      '), novo AS (',
      `  INSERT INTO partners (${colunas.join(', ')}, is_customer)`,
      `  SELECT ${colunas.map(valorDe).join(', ')}, true`,
      '  WHERE NOT EXISTS (SELECT 1 FROM existente)',
      '  RETURNING id',
      '), alvo AS (',
      '  SELECT id FROM existente',
      '  UNION ALL',
      '  SELECT id FROM novo',
      '), papel AS (',
      '  UPDATE partners SET is_customer = true',
      '  WHERE id IN (SELECT id FROM alvo) AND NOT is_customer',
      '  RETURNING id',
      ')',
      'INSERT INTO partner_tenant (tenant_id, partner_id, code, active)',
      `SELECT ${EMPRESA}, alvo.id, ${texto(parceiro.codigo)}, ${parceiro.ativo}`,
      'FROM alvo',
      'WHERE NOT EXISTS (',
      '  SELECT 1 FROM partner_tenant pt',
      `  WHERE pt.tenant_id = ${EMPRESA} AND pt.partner_id = alvo.id`,
      ');',
    ].join('\n'),
  )

  return partes.join('\n')
}

export type CabecalhoDeClientes = {
  /** `tenants.code` da empresa que recebe os clientes. */
  empresa: string
  fonte: string
  linhas: number
  importaveis: number
  rejeitadas: number
  colunasSemDestino: number
  documentosRepetidos: number
  valoresRecusados: number
}

/**
 * A empresa vira `app.current_tenant`, e não existir é motivo para parar.
 *
 * Sem o `RAISE`, `set_config` receberia `NULL`, todo `NOT EXISTS` do arquivo
 * enxergaria zero linhas e a carga inteira entraria com `tenant_id` nulo — que a
 * `NOT NULL` recusaria, mas só na primeira linha, com uma mensagem que não diz
 * "você errou o código da empresa".
 */
function preambulo(cabecalho: CabecalhoDeClientes): string {
  return [
    'DO $etl$',
    'DECLARE',
    '  empresa uuid;',
    'BEGIN',
    `  SELECT id INTO empresa FROM tenants WHERE code = ${texto(cabecalho.empresa)};`,
    '  IF empresa IS NULL THEN',
    `    RAISE EXCEPTION 'Empresa % não existe em tenants. Rode o semeador antes.', ${texto(
      cabecalho.empresa,
    )};`,
    '  END IF;',
    "  PERFORM set_config('app.current_tenant', empresa::text, true);",
    'END',
    '$etl$;',
  ].join('\n')
}

export function gerarSqlDeClientes(
  parceiros: readonly ParceiroTraduzido[],
  cabecalho: CabecalhoDeClientes,
): string {
  return [
    comentar([
      'CLIENTES DO SOFTLUX — gerado por `scripts/etl/negocio.ts`. Não editar à mão:',
      'a próxima execução reescreve o arquivo, não o banco.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `empresa: ${cabecalho.empresa}`,
      `${cabecalho.linhas} linha(s) no dump · ${cabecalho.importaveis} importável(is) · ${cabecalho.rejeitadas} rejeitada(s)`,
      `${cabecalho.colunasSemDestino} coluna(s) do legado sem destino no Cabinet`,
      `${cabecalho.documentosRepetidos} documento(s) repetido(s) · ${cabecalho.valoresRecusados} valor(es) recusado(s)`,
      '',
      'ADITIVO: nenhum parceiro existente é reescrito. Ver `sql-clientes.ts`.',
      'O relatório do `--relatorio` é parte do resultado, não enfeite.',
    ]),
    '',
    'BEGIN;',
    '',
    preambulo(cabecalho),
    '',
    ...parceiros.map((p) => `${bloco(p)}\n`),
    'COMMIT;',
    '',
  ].join('\n')
}
