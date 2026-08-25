/**
 * ESTÁGIO 3 — CARREGAR. O `INSERT` do perfil de custo e o do índice de venda.
 *
 * Mesma forma das duas fases anteriores: `WHERE NOT EXISTS`, uma transação, e
 * ADITIVO — perfil que já existe não é reescrito. A fonte é um dump congelado de
 * 2026-08-11; o banco é onde a operação vive, e quando os dois divergem quem está
 * certo é o banco.
 *
 * ## O fornecedor é procurado, nunca criado
 *
 * `cost_profiles.supplier_id` é `NOT NULL` e aponta para `partners`. **O cadastro
 * de `Fornecedores` do Softlux não está em `docs/legado/config/`** — o que está
 * ali são as condições comerciais, e o nome que elas carregam (`Cus_Nome` =
 * "BLUMENOX NADIR", `Ipr_descricao` = "BLUMENOX  IMPOSTO AP", truncado em 20) é o
 * nome da NEGOCIAÇÃO, não o da pessoa jurídica. Criar `partners` a partir dele
 * encheria o cadastro real da organização de razões sociais que ninguém digitou.
 *
 * Então a carga procura, por `partner_tenant.code`, e o perfil cujo fornecedor
 * não estiver no banco simplesmente não entra — e sai nomeado na conferência. É a
 * mesma regra de "nada é truncado" da fase 2: em branco é melhor que pela metade.
 *
 * ## E a procura desempata por `is_supplier`, com contagem
 *
 * `partner_tenant` tem `PRIMARY KEY (tenant_id, partner_id)` e um índice comum em
 * `code` — **`code` NÃO é único na empresa**. Os códigos do legado são por TABELA:
 * o cliente 26 e o fornecedor 26 são pessoas diferentes, e a fase 2 já carrega
 * clientes por `Cli_Codigo` cru. Casar só por `code` penduraria a negociação de um
 * fornecedor no cadastro de um cliente homônimo — silenciosamente, e com o
 * sintoma aparecendo como preço errado meses depois.
 *
 * Duas defesas: `partners.is_supplier` no `JOIN` (o contrato diz "o fornecedor
 * (`partners` com `isSupplier`)") e `(SELECT count(*) FROM alvo) = 1` no `WHERE`.
 * Empate não escolhe: insere zero linhas e a conferência do `--aplicar` o nomeia.
 * Por isso também existe `--prefixo-fornecedor`: quem carregar o cadastro de
 * fornecedores sob `FOR-26` diz isso aqui, em vez de este arquivo adivinhar uma
 * convenção que ninguém escreveu ainda.
 */

import type { IndiceTraduzido, PerfilTraduzido } from './mapa-precos.ts'
import { texto } from './sql.ts'

/** A empresa sai de `current_setting`, posto pelo preâmbulo. */
const EMPRESA = `current_setting('app.current_tenant')::uuid`

function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/** O código do fornecedor como ele aparece em `partner_tenant.code`. */
export function codigoDoFornecedor(prefixo: string, forCodigo: string): string {
  return `${prefixo}${forCodigo}`
}

/**
 * O corpo do CTE que acha o fornecedor — sem o `WITH` e sem o fecha-parênteses,
 * porque o bloco do índice encadeia um segundo CTE depois dele.
 *
 * Repetido nos dois blocos de propósito: cada `INSERT` é independente e roda
 * sozinho se alguém copiar só ele do arquivo gerado.
 */
function corpoDoAlvo(prefixo: string, forCodigo: string): string[] {
  return [
    '  SELECT pt.partner_id AS id',
    '  FROM partner_tenant pt',
    '  JOIN partners p ON p.id = pt.partner_id',
    `  WHERE pt.tenant_id = ${EMPRESA}`,
    `    AND pt.code = ${texto(codigoDoFornecedor(prefixo, forCodigo))}`,
    '    AND p.is_supplier',
  ]
}

function blocoDoPerfil(perfil: PerfilTraduzido, prefixo: string): string {
  // Colunas e valores saem do MESMO percurso: montar as duas listas em passadas
  // separadas (`keys()` e depois `get()`) confiaria na ordem de iteração para
  // manter o par alinhado, e um desalinhamento ali grava o IPI na coluna do
  // frete — sem erro, porque os dois são inteiros na mesma faixa.
  const pares = [...perfil.valores]
  const colunas = pares.map(([coluna]) => coluna)
  // Número e booleano do TypeScript já são literais válidos do Postgres nesta
  // posição: `97500` e `true`. Nenhum deles vem de texto do legado — a conversão
  // aconteceu no mapa, e o que chega aqui é o inteiro escalado.
  const valores = pares.map(([, valor]) => String(valor))

  return [
    comentar([`Cus_codigo ${perfil.codigo} — ${perfil.nome} (for_codigo ${perfil.fornecedor})`]),
    'WITH alvo AS (',
    ...corpoDoAlvo(prefixo, perfil.fornecedor),
    ')',
    `INSERT INTO cost_profiles (tenant_id, supplier_id, name, active${colunas.length ? `, ${colunas.join(', ')}` : ''})`,
    `SELECT ${EMPRESA}, alvo.id, ${texto(perfil.nome)}, ${perfil.ativo}${valores.length ? `, ${valores.join(', ')}` : ''}`,
    'FROM alvo',
    'WHERE (SELECT count(*) FROM alvo) = 1',
    '  AND NOT EXISTS (',
    '    SELECT 1 FROM cost_profiles c',
    `    WHERE c.tenant_id = ${EMPRESA} AND c.supplier_id = alvo.id AND c.name = ${texto(perfil.nome)}`,
    '  );',
  ].join('\n')
}

/**
 * O índice resolve o perfil pelo NOME, dentro do mesmo fornecedor.
 *
 * Não por `Cus_codigo`: o id do legado não é guardado em lugar nenhum do Cabinet
 * (a fase 2 tomou a mesma decisão, e por isso a âncora dela é `partner_tenant.code`).
 * Nome + fornecedor é exatamente `uq_cost_profiles_nome`, então a resolução usa a
 * chave que o banco já garante ser única.
 *
 * Perfil ausente → o `FROM alvo, perfil` não produz linha e o `INSERT` grava zero.
 * A conferência é que fala.
 */
function blocoDoIndice(indice: IndiceTraduzido, prefixo: string): string {
  return [
    comentar([
      `Indice_preco do for_codigo ${indice.fornecedor} — perfil ${indice.perfil}, ${indice.indice} (4 casas)`,
    ]),
    'WITH alvo AS (',
    ...corpoDoAlvo(prefixo, indice.fornecedor),
    '), perfil AS (',
    '  SELECT c.id',
    '  FROM cost_profiles c, alvo',
    `  WHERE c.tenant_id = ${EMPRESA} AND c.supplier_id = alvo.id AND c.name = ${texto(indice.perfil)}`,
    ')',
    'INSERT INTO price_indexes (tenant_id, supplier_id, cost_profile_id, index_value, active)',
    `SELECT ${EMPRESA}, alvo.id, perfil.id, ${indice.indice}, ${indice.ativo}`,
    'FROM alvo, perfil',
    'WHERE (SELECT count(*) FROM alvo) = 1',
    '  AND NOT EXISTS (',
    '    SELECT 1 FROM price_indexes pi',
    `    WHERE pi.tenant_id = ${EMPRESA} AND pi.supplier_id = alvo.id`,
    '  );',
  ].join('\n')
}

export type CabecalhoDePrecos = {
  /** `tenants.code` da empresa que recebe os preços. */
  empresa: string
  fonte: string
  prefixo: string
  perfisNaFonte: number
  indicesNaFonte: number
  perfis: number
  indices: number
  recusas: number
  fornecedoresAmbiguos: number
}

/**
 * A empresa vira `app.current_tenant`, e não existir é motivo para parar.
 *
 * `cost_profiles` e `price_indexes` têm `FORCE ROW LEVEL SECURITY`: a política
 * vale até para o dono do schema, que é quem roda isto. Sem o GUC, todo
 * `NOT EXISTS` enxergaria zero linhas — a segunda execução tentaria inserir tudo
 * de novo e morreria na única, se é que o `WITH CHECK` a deixasse chegar lá.
 */
function preambulo(cabecalho: CabecalhoDePrecos): string {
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

export function gerarSqlDePrecos(
  perfis: readonly PerfilTraduzido[],
  indices: readonly IndiceTraduzido[],
  cabecalho: CabecalhoDePrecos,
): string {
  return [
    comentar([
      'PERFIS DE CUSTO E ÍNDICES DE VENDA DO SOFTLUX — gerado por `scripts/etl/precos.ts`.',
      'Não editar à mão: a próxima execução reescreve o arquivo, não o banco.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `empresa: ${cabecalho.empresa} · fornecedor procurado como \`${cabecalho.prefixo}<for_codigo>\``,
      `${cabecalho.perfisNaFonte} perfil(is) e ${cabecalho.indicesNaFonte} índice(s) na fonte`,
      `${cabecalho.perfis} perfil(is) e ${cabecalho.indices} índice(s) neste arquivo · ${cabecalho.recusas} recusa(s)`,
      `${cabecalho.fornecedoresAmbiguos} fornecedor(es) com mais de um índice no legado — nenhum deles recebe índice`,
      '',
      'ADITIVO: nada existente é reescrito. O fornecedor é PROCURADO, nunca criado —',
      'perfil sem fornecedor no banco grava zero linhas, e o `--aplicar` nomeia cada um.',
    ]),
    '',
    'BEGIN;',
    '',
    preambulo(cabecalho),
    '',
    ...perfis.map((p) => `${blocoDoPerfil(p, cabecalho.prefixo)}\n`),
    ...indices.map((i) => `${blocoDoIndice(i, cabecalho.prefixo)}\n`),
    'COMMIT;',
    '',
  ].join('\n')
}
