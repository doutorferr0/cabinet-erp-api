/**
 * ESTÁGIO 3 — CARREGAR. O SQL de perfis e índices que pode rodar duas vezes.
 *
 * Mesmo princípio de `sql.ts` e `sql-clientes.ts`, dos quais este arquivo
 * reaproveita só o `texto()`: **idempotente por PROCURA, não por `ON CONFLICT`**.
 * `DO UPDATE` reescreveria a cada execução a negociação que o comprador ajustou
 * pela tela; `DO NOTHING` esconderia que houve conflito.
 *
 * ## O que muda em relação ao cliente: o fornecedor é RESOLVIDO, não criado
 *
 * `cost_profiles.supplier_id` é FK para `partners`, e este trilho **não cadastra
 * fornecedor** — isso é a fase 3 do cadastro (`fornecedor`, 868 linhas, dump de
 * negócio fora da árvore). Aqui o `for_codigo` do legado é procurado em
 * `partner_tenant.code` DENTRO da empresa, e o que não for achado simplesmente não
 * entra: o `JOIN` não casa e a linha some do `INSERT`.
 *
 * Some em silêncio, e é por isso que o `--aplicar` CONFERE depois de aplicar e
 * nomeia o que faltou. Carga que entra pela metade sem dizer nada é a que se
 * descobre meses depois, pela ausência.
 *
 * ## Uma tabela temporária, e não 761 subconsultas
 *
 * Os 385 perfis e os índices se penduram nos MESMOS ~219 fornecedores. Repetir a
 * procura por linha faria a mesma resolução centenas de vezes e — o que importa
 * mais — deixaria a ambiguidade invisível: `partner_tenant.code` **não é único**
 * (a `0004` cria `ix_partner_tenant_code`, um índice, não uma restrição). Cliente
 * `5` e fornecedor `5` podem coexistir na mesma empresa.
 *
 * `etl_fornecedores_de_preco` resolve uma vez, filtrando por `partners.is_supplier`,
 * e um bloco `DO` **aborta** se algum código casar com mais de um parceiro. Escolher
 * um pelo `LIMIT 1` penduraria a negociação de um fornecedor no cadastro de um
 * cliente homônimo — e o preço sairia certo na tela e errado na origem.
 *
 * ## `SET LOCAL` da empresa: as três tabelas têm FORCE RLS
 *
 * `cost_profiles`, `price_indexes` e `partner_tenant` têm `FORCE ROW LEVEL
 * SECURITY` — a política vale até para o DONO do schema, que é quem roda isto. Sem
 * a empresa declarada, o `SELECT` de dentro do `NOT EXISTS` não enxergaria o que já
 * entrou: a segunda execução acharia que nada entrou e morreria em
 * `uq_cost_profiles_nome`. A idempotência DEPENDE do GUC.
 *
 * `current_setting('app.current_tenant')` vai sem o segundo argumento, como em
 * `sql-clientes.ts`: assim um parâmetro não declarado aborta com
 * `unrecognized configuration parameter` em vez de devolver NULL e carregar tudo
 * para lugar nenhum.
 *
 * ## Uma transação só, e o índice DEPOIS do perfil
 *
 * `price_indexes.cost_profile_id` tem FK COMPOSTA para `cost_profiles` — o índice
 * precisa que o perfil dele já esteja lá. Os dois `INSERT` no mesmo `BEGIN`
 * resolvem isso e, de quebra, garantem o inverso do meio-termo: um banco com
 * perfis e sem índices calcularia custo e não calcularia preço.
 */

import type { IndiceTraduzido, PerfilTraduzido, RelatorioDePrecos } from './mapa-precos.ts'
import { PERCENTUAIS_DO_PERFIL } from './mapa-precos.ts'
import { texto } from './sql.ts'

/** Comenta as linhas de um bloco para o SQL continuar sendo SQL. */
function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/** A empresa sai de `current_setting`, posto pelo preâmbulo. Ver acima. */
const EMPRESA = `current_setting('app.current_tenant')::uuid`

/** As colunas de percentual de `cost_profiles`, na ordem do mapa — fonte única. */
const COLUNAS_DE_PERCENTUAL = [...PERCENTUAIS_DO_PERFIL.values()]

/** O nome da temporária. Prefixo `etl_` para não colidir com nada do domínio. */
const TEMPORARIA = 'etl_fornecedores_de_preco'

/**
 * A empresa vira `app.current_tenant`, e não existir é motivo para parar.
 *
 * Idêntico ao de `sql-clientes.ts`, e de propósito: são dois arquivos gerados que
 * podem rodar no mesmo `psql`, e um preâmbulo que se comporta diferente do outro
 * seria a diferença que ninguém procura quando um dos dois não carrega.
 */
function preambulo(empresa: string): string {
  return [
    'DO $etl$',
    'DECLARE',
    '  empresa uuid;',
    'BEGIN',
    `  SELECT id INTO empresa FROM tenants WHERE code = ${texto(empresa)};`,
    '  IF empresa IS NULL THEN',
    `    RAISE EXCEPTION 'Empresa % nao existe em tenants. Rode o semeador antes.', ${texto(empresa)};`,
    '  END IF;',
    "  PERFORM set_config('app.current_tenant', empresa::text, true);",
    'END',
    '$etl$;',
  ].join('\n')
}

/**
 * `for_codigo` → `partners.id`, resolvido UMA vez e conferido.
 *
 * `ON COMMIT DROP` porque a temporária é do carregamento, não do banco: deixá-la
 * viva faria a segunda execução na mesma sessão herdar a resolução da primeira, e
 * um fornecedor cadastrado no meio do caminho não seria visto.
 */
function resolucaoDeFornecedores(codigos: readonly string[]): string {
  const valores = codigos.map((c) => `    (${texto(c)})`).join(',\n')
  return [
    comentar([
      `os ${codigos.length} fornecedores do legado, procurados em partner_tenant.code`,
      '',
      '`is_supplier` no filtro porque `code` NAO e unico por empresa: o mesmo numero',
      'pode ser cliente e fornecedor. O bloco DO abaixo aborta se ainda assim empatar.',
      '',
      'Codigo que nao for achado NAO entra — o cadastro de fornecedor e outro trilho.',
      'Quantos faltaram sai na conferencia do `--aplicar`.',
    ]),
    `CREATE TEMP TABLE ${TEMPORARIA} (`,
    '  codigo     text NOT NULL,',
    '  partner_id uuid NOT NULL',
    ') ON COMMIT DROP;',
    '',
    `INSERT INTO ${TEMPORARIA} (codigo, partner_id)`,
    'SELECT v.codigo, pt.partner_id',
    'FROM (VALUES',
    valores,
    ') AS v(codigo)',
    'JOIN partner_tenant pt',
    `  ON pt.tenant_id = ${EMPRESA}`,
    ' AND pt.code = v.codigo',
    'JOIN partners p',
    '  ON p.id = pt.partner_id',
    ' AND p.is_supplier;',
    '',
    'DO $etl$',
    'DECLARE',
    '  empatados text;',
    '  achados   integer;',
    'BEGIN',
    "  SELECT string_agg(codigo, ', ' ORDER BY codigo) INTO empatados",
    `  FROM (SELECT codigo FROM ${TEMPORARIA} GROUP BY codigo HAVING count(*) > 1) AS x;`,
    '  IF empatados IS NOT NULL THEN',
    '    RAISE EXCEPTION',
    "      'Codigo(s) de fornecedor casando com mais de um parceiro nesta empresa: %. Escolher um penduraria a negociacao no cadastro errado.',",
    '      empatados;',
    '  END IF;',
    `  SELECT count(*) INTO achados FROM ${TEMPORARIA};`,
    `  RAISE NOTICE '% de ${codigos.length} fornecedor(es) resolvido(s).', achados;`,
    'END',
    '$etl$;',
  ].join('\n')
}

/** Uma linha de `VALUES` do perfil, na ordem exata do `INSERT`. */
function linhaDePerfil(perfil: PerfilTraduzido): string {
  const percentuais = COLUNAS_DE_PERCENTUAL.map((c) => String(perfil.percentuais.get(c) ?? 0))
  return `  (${[
    texto(perfil.fornecedor),
    texto(perfil.nome),
    ...percentuais,
    String(perfil.freteNaCompra),
    String(perfil.ativo),
  ].join(', ')})`
}

function insercaoDePerfis(perfis: readonly PerfilTraduzido[]): string {
  const colunas = ['name', ...COLUNAS_DE_PERCENTUAL, 'freight_in_purchase', 'active']
  const nomesDoValues = ['codigo', ...colunas]
  return [
    comentar([
      `${perfis.length} perfil(is) de custo — \`Custo\` do Softlux.`,
      '',
      'Percentuais na escala de 4 casas SOBRE 100%: `655100` = 65,51%. Nao e a escala',
      'do indice, que e sobre 1 — ver o cabecalho de `mapa-precos.ts`.',
      '',
      'ADITIVO: perfil com este nome neste fornecedor ja existente nao e reescrito.',
    ]),
    `INSERT INTO cost_profiles (tenant_id, supplier_id, ${colunas.join(', ')})`,
    `SELECT ${EMPRESA}, f.partner_id, ${colunas.map((c) => `v.${c}`).join(', ')}`,
    'FROM (VALUES',
    perfis.map(linhaDePerfil).join(',\n'),
    `) AS v(${nomesDoValues.join(', ')})`,
    `JOIN ${TEMPORARIA} f ON f.codigo = v.codigo`,
    'WHERE NOT EXISTS (',
    '  SELECT 1 FROM cost_profiles c',
    `  WHERE c.tenant_id = ${EMPRESA}`,
    '    AND c.supplier_id = f.partner_id',
    '    AND c.name = v.name',
    ');',
  ].join('\n')
}

function insercaoDeIndices(indices: readonly IndiceTraduzido[]): string {
  const valores = indices
    .map(
      (i) =>
        `  (${[texto(i.fornecedor), texto(i.perfilNome), String(i.valor), String(i.ativo)].join(', ')})`,
    )
    .join(',\n')
  return [
    comentar([
      `${indices.length} indice(s) de venda — \`Indice_preco\` do Softlux.`,
      '',
      '`index_value` e MULTIPLICADOR com 4 casas SOBRE 1: `25600` = 2,5600. O CHECK do',
      'banco e `> 0`, e `10000` (1,0000) passa de proposito — sao 11 fornecedores reais',
      'cuja tabela ja sai com margem embutida.',
      '',
      'O `cost_profile_id` sai do JOIN, nao de um id gravado no arquivo: o perfil pode',
      'ter entrado agora ou numa execucao anterior, e nos dois casos o id e o do banco.',
      'JOIN e nao LEFT JOIN — `cost_profile_id` nulo e legitimo (fornecedor sem cascata)',
      'e por isso nao pode ser TAMBEM o sintoma de um perfil que nao foi achado.',
      '',
      'UM por fornecedor (`uq_price_indexes_supplier`). Fornecedor com mais de um indice',
      'no legado nao entra com nenhum — ver o relatorio e `mapa-precos.ts`.',
    ]),
    'INSERT INTO price_indexes (tenant_id, supplier_id, cost_profile_id, index_value, active)',
    `SELECT ${EMPRESA}, f.partner_id, c.id, v.index_value, v.active`,
    'FROM (VALUES',
    valores,
    ') AS v(codigo, perfil, index_value, active)',
    `JOIN ${TEMPORARIA} f ON f.codigo = v.codigo`,
    'JOIN cost_profiles c',
    `  ON c.tenant_id = ${EMPRESA}`,
    ' AND c.supplier_id = f.partner_id',
    ' AND c.name = v.perfil',
    'WHERE NOT EXISTS (',
    '  SELECT 1 FROM price_indexes i',
    `  WHERE i.tenant_id = ${EMPRESA} AND i.supplier_id = f.partner_id`,
    ');',
  ].join('\n')
}

export type CabecalhoDePrecos = {
  /** `tenants.code` da empresa que recebe a negociação. */
  empresa: string
  fonte: string
}

export function gerarSqlDePrecos(
  relatorio: RelatorioDePrecos,
  cabecalho: CabecalhoDePrecos,
): string {
  const partes = [
    comentar([
      'PRECO DO SOFTLUX — gerado por `scripts/etl/precos.ts`. Nao editar a mao:',
      'a proxima execucao reescreve o arquivo, nao o banco.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `empresa: ${cabecalho.empresa}`,
      `${relatorio.perfisLidos} perfil(is) lido(s) · ${relatorio.perfis.length} importavel(is)`,
      `${relatorio.indicesLidos} indice(s) lido(s) · ${relatorio.indices.length} importavel(is)`,
      `${relatorio.indicesForaPorAmbiguidade} indice(s) fora: ${relatorio.ambiguos.length} fornecedor(es)`,
      '  com mais de um indice, e `price_indexes` guarda um por fornecedor.',
      `${relatorio.rejeitadas.length} linha(s) rejeitada(s) — nada entra pela metade.`,
      '',
      'ADITIVO: nada existente e reescrito. Ver `sql-precos.ts`.',
      'O relatorio do `--relatorio` e parte do resultado, nao enfeite.',
    ]),
    '',
    'BEGIN;',
    '',
    preambulo(cabecalho.empresa),
    '',
    resolucaoDeFornecedores(relatorio.fornecedores),
    '',
    insercaoDePerfis(relatorio.perfis),
  ]

  if (relatorio.indices.length > 0) {
    partes.push('', insercaoDeIndices(relatorio.indices))
  } else {
    partes.push(
      '',
      comentar(['nenhum indice importavel — ver o relatorio; nada a inserir em price_indexes']),
    )
  }

  partes.push('', 'COMMIT;', '')
  return partes.join('\n')
}
