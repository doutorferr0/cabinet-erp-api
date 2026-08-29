/**
 * ESTÁGIO 3 — CARREGAR. O SQL de fornecedor e profissional que roda duas vezes.
 *
 * Mesmo princípio de `sql.ts` e `sql-clientes.ts`, do qual este arquivo
 * reaproveita só o `texto()`: **idempotente por PROCURA, não por `ON CONFLICT`**.
 * `DO UPDATE` reescreveria, a cada execução, o que o operador ajustou pela tela;
 * `DO NOTHING` esconderia que houve conflito. `WHERE NOT EXISTS` diz o que se
 * quer dizer.
 *
 * ## As DUAS portas de procura, e por que a ordem entre elas é uma decisão
 *
 * 1. **O vínculo** — `partner_tenant` com este `code` nesta empresa. É a âncora
 *    própria da carga: se ela existe, esta linha já entrou antes.
 * 2. **O documento** — `partners` com este CPF/CNPJ. `uq_partners_document` diz
 *    que documento é identidade no ORG, então o parceiro pode já existir por
 *    outro caminho: cadastrado pela tela, ou trazido pela FASE 2 como cliente.
 *    Inserir um segundo pararia a carga inteira num erro de chave.
 *
 * O vínculo vem primeiro por ser o mais específico. Quando os dois casam e
 * apontam para parceiros DIFERENTES, o vínculo vence e o documento não é
 * reescrito.
 *
 * **É a segunda porta que faz a fase 4 valer a pena.** A Iluminatti tem o mesmo
 * CNPJ em `Clientes` e em `fornecedor`; o arquiteto que compra para a própria
 * casa está nas três tabelas. Sem ela, o Cabinet teria três cadastros para a
 * mesma pessoa, cada um com um pedaço da verdade — que é exatamente o que o
 * padrão Party/Role do OFBiz (o `NOTICE` cita a linha) existe para evitar.
 *
 * ## O ACHADO QUE MUDOU A PRIMEIRA PORTA: `code` é um espaço de nomes SÓ
 *
 * O legado tem TRÊS numerações independentes — `Cli_Codigo`, `For_codigo` e
 * `Ind_codigo` — e o cliente 1, o fornecedor 1 e o profissional 1 são três
 * pessoas diferentes. `partner_tenant.code` é UMA coluna por empresa, então as
 * três disputam o mesmo espaço.
 *
 * A primeira versão disto procurava só por `pt.code`, e foi medida contra
 * Postgres real com as 59 migrações: carregar fornecedor e depois profissional
 * fez **os 13 profissionais serem absorvidos pelos fornecedores de mesmo número**
 * — `partners` não cresceu uma linha, e treze fornecedores ganharam
 * `is_professional` sem serem profissionais. O relatório dizia "13 aplicados" e o
 * banco tinha zero profissionais novos. Não é erro de chave, não é exceção: é o
 * caso NORMAL, porque as duas numerações começam em 1.
 *
 * O conserto é estreitar a porta pelo PAPEL, e não inventar um prefixo
 * (`FOR-1`, `PRO-1`): o operador nunca digitou prefixo nenhum, e a fase 2 já
 * gravou `Cli_Codigo` cru. `ix_partner_tenant_code` é NÃO-ÚNICO de propósito, o
 * `code` só é usado como filtro e busca (`src/modules/parceiros/consulta.ts`), e
 * a listagem já recorta por `role` — então dois parceiros com `code = '1'`, um
 * fornecedor e um profissional, é exatamente o que a operação quer dizer quando
 * fala "fornecedor 1" e "profissional 1".
 *
 * A segunda porta continua larga: DOCUMENTO é identidade e não tem papel. É ela
 * que junta a Iluminatti cliente com a Iluminatti fornecedora.
 *
 * ## O ÚNICO `UPDATE` do arquivo, e por que ele não fere o "aditivo"
 *
 * Herdado da fase 2, com a coluna do papel PARAMETRIZADA. Quando o parceiro já
 * existe pelo documento, ele existe com OUTRO papel — cliente, no caso mais
 * comum. Reaproveitá-lo e parar aí deixaria `is_supplier = false`, e um
 * fornecedor que não aparece na lista de fornecedores não foi importado.
 *
 * Então há um `UPDATE`, e ele é MONOTÔNICO: a flag do papel só vai de `false`
 * para `true`, e **nenhuma outra coluna é tocada**. Isso não é reescrita — é o
 * acréscimo de um papel que o legado afirma e o banco ainda não sabia. Nome,
 * endereço, documento e `active` continuam intocados: aqueles o operador pode ter
 * corrigido pela tela, e ali quem está certo é o banco.
 *
 * A coluna vem de `PerfilDeMapa.papel`, que é um dos dois literais do tipo — não
 * há caminho por onde texto de fora chegue até aqui. A guarda mesmo assim existe
 * (`PAPEIS`), porque o dia em que alguém alargar o tipo é o dia em que este
 * `UPDATE` viraria injeção com cara de configuração.
 *
 * ## `for_situacao`/`Ind_situacao` são o `Ativo` do VÍNCULO
 *
 * `partners.active` e `partner_tenant.active` não são o mesmo campo, e a `0004`
 * diz por quê: um é o `registrationActive` do grupo, o outro é "o `Ativo` que o
 * operador vê na listagem". Colapsá-los faria desativar o parceiro numa empresa
 * apagá-lo da outra.
 *
 * A situação do legado é o estado NAQUELA loja, então vai para o vínculo.
 * `partners.active` fica com o `DEFAULT true` e não é escrito aqui — nem no
 * cadastro novo, nem no reaproveitado. A fase 2 pagou esse caso: escrever em
 * `partners.active` errava duas vezes na mesma linha.
 *
 * ## `SET LOCAL` da empresa, e por que não é conveniência
 *
 * `partner_tenant` tem `FORCE ROW LEVEL SECURITY` (migração 0002) — a política
 * vale até para o DONO do schema, que é quem roda isto. Sem a empresa declarada,
 * o `SELECT` de dentro do `NOT EXISTS` não enxergaria as linhas que já entraram:
 * a segunda execução acharia que nada entrou e morreria na chave primária
 * `(tenant_id, partner_id)`. **A idempotência DEPENDE disto.**
 *
 * `current_setting('app.current_tenant')` vai SEM o segundo argumento, e isso é
 * escolha: assim um parâmetro não declarado aborta em vez de devolver NULL. A
 * política usa a forma tolerante porque precisa recusar em silêncio; uma carga de
 * instalação precisa do oposto — parar alto.
 *
 * O uuid da empresa não é escrito no arquivo: ele é resolvido pelo `code` dentro
 * da transação. Gravá-lo tornaria o `.sql` válido só naquele banco, e rodá-lo
 * noutro carregaria o cadastro inteiro para a empresa errada — sem dar erro, que
 * é o pior jeito.
 *
 * ## Uma transação só
 *
 * Metade dos fornecedores é pior que nenhum: a operação abriria a listagem, veria
 * gente de menos e não teria como saber quem faltou. Ou entram todos, ou nenhum.
 */

import type { ParceiroTraduzido, PerfilDeMapa } from './mapa-parceiros.ts'
import { texto } from './sql.ts'

/**
 * As duas colunas de papel que este carregador sabe acender.
 *
 * `is_customer` NÃO está aqui de propósito: quem o acende é a fase 2, e ter as
 * três num lugar só convidaria a rodar o carregador de fornecedor sobre o dump de
 * cliente. O tipo de `PerfilDeMapa.papel` já fecha essa porta; isto é o cadeado
 * do lado de dentro, para o caso de o tipo ser alargado sem que ninguém releia
 * este arquivo.
 */
const PAPEIS = new Set(['is_supplier', 'is_professional'])

/** Comenta as linhas de um bloco para o SQL continuar sendo SQL. */
function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/** A empresa sai de `current_setting`, posto pelo cabeçalho. Ver acima. */
const EMPRESA = `current_setting('app.current_tenant')::uuid`

/**
 * O `INSERT` de um parceiro: o cadastro, se ainda não houver, e o vínculo.
 *
 * `existente` usa `UNION ALL` com uma coluna de ordem, e não `UNION`, porque
 * `UNION` deduplicaria ids iguais e continuaria devolvendo DOIS quando o vínculo
 * e o documento apontam para parceiros diferentes — e aí o vínculo seria criado
 * para os dois. `ORDER BY ordem LIMIT 1` resolve o empate onde ele é uma decisão,
 * não onde é efeito colateral de operador de conjunto.
 *
 * `novo` é CTE que escreve: o Postgres a executa uma vez e até o fim, seja ou não
 * lida — a guarda dela é o `WHERE NOT EXISTS` dela mesma, não o fato de alguém
 * consultá-la.
 */
function bloco(parceiro: ParceiroTraduzido, papel: string, ancora: string): string {
  const colunas = ['legal_name', ...parceiro.valores.keys()].filter(
    (c, i, todas) => todas.indexOf(c) === i,
  )
  const valorDe = (coluna: string): string =>
    coluna === 'legal_name' ? texto(parceiro.legalName) : texto(parceiro.valores.get(coluna) ?? '')

  const partes: string[] = []
  partes.push(
    comentar([
      `${ancora} ${parceiro.codigo} — ${parceiro.legalName}`,
      parceiro.documento ? `documento ${parceiro.documento}` : 'sem documento no legado',
    ]),
  )

  const porVinculo = [
    '  SELECT pt.partner_id AS id, 0 AS ordem',
    '  FROM partner_tenant pt',
    '  JOIN partners pp ON pp.id = pt.partner_id',
    `  WHERE pt.tenant_id = ${EMPRESA} AND pt.code = ${texto(parceiro.codigo)}`,
    // O papel ESTREITA a porta. Ver o cabeçalho: sem isto, o profissional 1 é
    // absorvido pelo fornecedor 1, que é outra pessoa.
    `    AND pp.${papel}`,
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
      // `id` desempata: duas linhas com o mesmo `code` e o mesmo papel só nascem
      // pela tela, e sem o critério a escolha mudaria entre execuções — que é
      // idempotência quebrada por ordenação instável, o pior jeito de quebrá-la.
      '  ORDER BY ordem, id',
      '  LIMIT 1',
      '), novo AS (',
      `  INSERT INTO partners (${colunas.join(', ')}, ${papel})`,
      `  SELECT ${colunas.map(valorDe).join(', ')}, true`,
      '  WHERE NOT EXISTS (SELECT 1 FROM existente)',
      '  RETURNING id',
      '), alvo AS (',
      '  SELECT id FROM existente',
      '  UNION ALL',
      '  SELECT id FROM novo',
      '), papel AS (',
      `  UPDATE partners SET ${papel} = true`,
      `  WHERE id IN (SELECT id FROM alvo) AND NOT ${papel}`,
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

export type CabecalhoDeParceiros = {
  /** `tenants.code` da empresa que recebe o cadastro. */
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
 * enxergaria zero linhas e a carga entraria com `tenant_id` nulo — que a
 * `NOT NULL` recusaria, mas só na primeira linha, com uma mensagem que não diz
 * "você errou o código da empresa".
 */
function preambulo(empresa: string): string {
  return [
    'DO $etl$',
    'DECLARE',
    '  empresa uuid;',
    'BEGIN',
    `  SELECT id INTO empresa FROM tenants WHERE code = ${texto(empresa)};`,
    '  IF empresa IS NULL THEN',
    `    RAISE EXCEPTION 'Empresa % não existe em tenants. Rode o semeador antes.', ${texto(
      empresa,
    )};`,
    '  END IF;',
    "  PERFORM set_config('app.current_tenant', empresa::text, true);",
    'END',
    '$etl$;',
  ].join('\n')
}

export function gerarSqlDeParceiros(
  parceiros: readonly ParceiroTraduzido[],
  perfil: PerfilDeMapa,
  cabecalho: CabecalhoDeParceiros,
): string {
  if (!PAPEIS.has(perfil.papel)) {
    throw new Error(
      `\`${perfil.papel}\` não é uma coluna de papel que este carregador acende. ` +
        `As que ele conhece: ${[...PAPEIS].join(', ')}. Ver \`sql-parceiros.ts\`.`,
    )
  }

  return [
    comentar([
      `${perfil.rotulo.toUpperCase()} DO SOFTLUX — gerado por \`scripts/etl/parceiros.ts\`.`,
      'Não editar à mão: a próxima execução reescreve o arquivo, não o banco.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `empresa: ${cabecalho.empresa}`,
      `papel aceso: partners.${perfil.papel}`,
      `${cabecalho.linhas} linha(s) no dump · ${cabecalho.importaveis} importável(is) · ${cabecalho.rejeitadas} rejeitada(s)`,
      `${cabecalho.colunasSemDestino} coluna(s) do legado sem destino no Cabinet`,
      `${cabecalho.documentosRepetidos} documento(s) repetido(s) · ${cabecalho.valoresRecusados} valor(es) recusado(s)`,
      '',
      'ADITIVO: nenhum parceiro existente é reescrito. Ver `sql-parceiros.ts`.',
      'O relatório do `--relatorio` é parte do resultado, não enfeite.',
    ]),
    '',
    'BEGIN;',
    '',
    preambulo(cabecalho.empresa),
    '',
    ...parceiros.map((p) => `${bloco(p, perfil.papel, perfil.ancora)}\n`),
    'COMMIT;',
    '',
  ].join('\n')
}
