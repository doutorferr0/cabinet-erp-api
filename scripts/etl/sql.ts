/**
 * ESTÁGIO 3 — CARREGAR. O SQL que pode rodar duas vezes.
 *
 * **Idempotente por PROCURA, não por `ON CONFLICT`** — o mesmo padrão de
 * `semear-dev.ts` e `semear-producao.ts`, e pela mesma razão. `ON CONFLICT DO
 * UPDATE` reescreveria, a cada execução, o que o operador ajustou pela tela;
 * `ON CONFLICT DO NOTHING` esconderia que houve conflito. `WHERE NOT EXISTS` diz
 * exatamente o que se quer dizer: se já está lá, não é comigo.
 *
 * ## O ETL é ADITIVO, e essa é a decisão que mais importa aqui
 *
 * Papel que já existe não tem nome nem estado reescrito, e permissão que está no
 * banco e não no legado **não é removida**. Um ETL que sincronizasse nos dois
 * sentidos apagaria, na segunda execução, toda permissão que o administrador
 * concedeu pela tela de papéis desde a primeira — e apagaria em silêncio, porque
 * do ponto de vista do script isso é "convergir para a fonte".
 *
 * A fonte aqui é um dump congelado de 2026-08-11; o banco é onde a operação vive.
 * Quando os dois divergem, quem está certo é o banco. O preço declarado: para
 * TIRAR uma permissão, alguém tira pela tela — o ETL não desfaz.
 *
 * ## Uma transação só
 *
 * Papel sem as permissões dele é pior do que papel nenhum: é um papel que existe,
 * aparece na tela, pode ser atribuído a alguém e não alcança nada. `BEGIN` e
 * `COMMIT` no arquivo garantem que ou os sete entram inteiros, ou nenhum entra.
 */

import type { PapelTraduzido } from './papeis.ts'

/**
 * Literal de texto para SQL.
 *
 * Este ETL monta SQL por concatenação porque a saída É um arquivo `.sql` — não há
 * `$1` para ligar num arquivo que alguém vai rodar no `psql`. Isso põe a
 * responsabilidade do escape aqui, então ela é tratada como tal: aspas dobradas,
 * e recusa (não sanitização) para o que não deveria existir num nome de papel.
 * Sanitizar em silêncio gravaria um nome diferente do que a fonte tem, que é a
 * falha mais difícil de rastrear depois.
 */
export function texto(valor: string): string {
  if (valor.includes('\0')) {
    throw new Error(`Valor com byte nulo, recusado: ${JSON.stringify(valor)}`)
  }
  if (/[\r\n]/.test(valor)) {
    throw new Error(`Valor com quebra de linha, recusado: ${JSON.stringify(valor)}`)
  }
  return `'${valor.replaceAll("'", "''")}'`
}

/** Comenta as linhas de um bloco para o SQL continuar sendo SQL. */
function comentar(linhas: readonly string[]): string {
  return linhas.map((l) => `-- ${l}`).join('\n')
}

/**
 * O `INSERT` de um papel e das permissões dele.
 *
 * As permissões entram num `INSERT` só, com `VALUES` cruzado contra o papel: uma
 * ida ao banco por papel em vez de uma por permissão, e — o que importa mais — o
 * `role_id` sai de um `SELECT` pelo `slug`, nunca de um id que o script tenha
 * guardado. O papel pode já existir de uma execução anterior, e aí o id é o dele.
 */
function bloco(papel: PapelTraduzido): string {
  const partes: string[] = []

  const rastro = [...papel.origem.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([permissao, telas]) => `${permissao}  ←  ${[...new Set(telas)].sort().join(', ')}`)

  partes.push(
    comentar([
      `${papel.nome} (${papel.slug})`,
      `escrevia em ${papel.telasComEscrita} tela(s) do Softlux; ${papel.permissoes.length} permissão(ões) daqui`,
      ...(papel.semDestino.length > 0
        ? [`${papel.semDestino.length} tela(s) sem destino no Cabinet — ver o relatório`]
        : []),
      '',
      ...rastro,
    ]),
  )

  partes.push(
    [
      'INSERT INTO org_roles (slug, name, description, kind, grants_all, active)',
      `SELECT ${texto(papel.slug)}, ${texto(papel.nome)}, ${texto(`Importado do grupo "${papel.nome}" do Softlux.`)}, 'factory', false, ${papel.ativo}`,
      `WHERE NOT EXISTS (SELECT 1 FROM org_roles WHERE slug = ${texto(papel.slug)});`,
    ].join('\n'),
  )

  if (papel.permissoes.length === 0) {
    // Acontece: um grupo pode escrever só em telas que o Cabinet não tem. O papel
    // entra assim mesmo — papel sem permissão é `viewer`, que é um papel legítimo
    // e o único jeito de a pessoa desse grupo entrar e LER.
    partes.push(comentar(['sem permissão traduzível — entra como papel de leitura']))
    return partes.join('\n')
  }

  const valores = papel.permissoes.map((p) => `    (${texto(p)})`).join(',\n')
  partes.push(
    [
      'INSERT INTO org_role_permissions (role_id, permission)',
      'SELECT r.id, v.permission',
      'FROM org_roles r',
      'CROSS JOIN (VALUES',
      valores,
      ') AS v(permission)',
      `WHERE r.slug = ${texto(papel.slug)}`,
      '  AND NOT EXISTS (',
      '    SELECT 1 FROM org_role_permissions p',
      '    WHERE p.role_id = r.id AND p.permission = v.permission',
      '  );',
    ].join('\n'),
  )

  return partes.join('\n')
}

export type Cabecalho = {
  fonte: string
  telasSemDestino: number
  idsAmbiguos: number
}

export function gerarSql(papeis: readonly PapelTraduzido[], cabecalho: Cabecalho): string {
  const blocos = papeis.map(bloco)
  return [
    comentar([
      'SEEDS DE PAPÉIS — gerado por `scripts/etl/onboarding.ts`. Não editar à mão:',
      'a próxima execução sobrescreve o arquivo. Para mudar o resultado, mude o',
      'mapa em `scripts/etl/mapa-rbac.ts`.',
      '',
      `fonte: ${cabecalho.fonte}`,
      `telas do legado sem destino no Cabinet: ${cabecalho.telasSemDestino}`,
      `ids ambíguos no legado (sisopcoes sem PK): ${cabecalho.idsAmbiguos}`,
      '',
      'ADITIVO: não reescreve papel existente e não remove permissão que o',
      'administrador tenha concedido pela tela. Ver o cabeçalho de `sql.ts`.',
    ]),
    '',
    'BEGIN;',
    '',
    blocos.join('\n\n'),
    '',
    'COMMIT;',
    '',
  ].join('\n')
}
