# shellcheck shell=sh
# Trecho compartilhado por backup.sh e restaurar.sh. Não roda sozinho: é `.`.
#
# Por que o SQL mora aqui dentro e não num `.sql` ao lado, que seria o natural:
# `tests/drizzle.test.ts` reprova QUALQUER `.sql` fora de `migrations/` (fora uma
# allowlist curta). A guarda existe para o repositório nunca ter dois diretórios
# de migração — `drizzle-kit pull` escreve `NNNN_*.sql` onde estiver. Um arquivo
# de backup não é migração, mas a guarda não julga conteúdo, e ela está certa em
# não julgar: allowlist que cresce a cada exceção deixa de proteger. Então o SQL
# vem para o shell, e continua num lugar só.

# Soma as linhas de TODAS as tabelas base do schema public, numa consulta.
# É o número que torna "o backup funcionou" uma medição em vez de uma impressão:
# o backup o registra no log, a restauração o confere do outro lado.
#
# Quem roda isto PRECISA ter BYPASSRLS. Sem ele, cada count() é filtrado pelas
# políticas e o total sai 0 sem erro nenhum — ver a guarda 1 de backup.sh.
#
# query_to_xml executa o SQL montado por linha; é o jeito de contar sem saber a
# lista de tabelas de antemão, e sem repetir aqui uma lista que envelheceria.
SQL_CONTAR_LINHAS="
SELECT coalesce(sum(linhas), 0) AS total
FROM (
  SELECT (xpath(
            '/row/c/text()',
            query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
                         false, true, '')
          ))[1]::text::bigint AS linhas
  FROM information_schema.tables
  WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
) t;
"

# Contagem POR TABELA. Uma linha por tabela, "<tabela><TAB><linhas>", ordenada
# pelo nome.
#
# Por que não basta o total de SQL_CONTAR_LINHAS: um número só diz QUE alguma
# coisa se perdeu, e no dia do desastre a pergunta é QUAL. "Esperava 84, vieram
# 71" manda o operador abrir 101 tabelas na mão; "quotes: esperava 42, vieram
# 29" já é o diagnóstico. E soma tem compensação — tabela que perde linha ao
# lado de tabela que ganha some no total; por tabela, não some.
#
# A ordem é do Postgres aqui e do Postgres do outro lado, e as duas podem usar
# collation diferente (o banco restaurado nasce do template do cluster novo).
# Por isso quem compara reordena com `sort` em LC_ALL=C antes de olhar — a
# ordem daqui é conveniência de leitura, não contrato.
SQL_CONTAR_POR_TABELA="
SELECT table_name || E'\t' || coalesce(linhas, 0)
FROM (
  SELECT table_name,
         (xpath(
            '/row/c/text()',
            query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
                         false, true, '')
          ))[1]::text::bigint AS linhas
  FROM information_schema.tables
  WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
) t
ORDER BY table_name;
"

# O manifesto é o irmão do dump: mesmo nome, sufixo .manifest, MESMA pasta no
# destino. Viaja para fora da VM junto com o arquivo porque a medida do backup
# tem de sobreviver ao mesmo desastre que o backup — a marca em
# /var/lib/cabinet mede o backup de ontem e morre com a VM, que é justamente o
# dia em que alguém precisa saber se o que voltou está inteiro.
manifesto_de() { echo "${1}.manifest"; }

# Só as linhas de dado (tabela<TAB>linhas), sem os `# campo valor` do cabeçalho.
manifesto_dados() { grep -v '^#' "$1" | grep -v '^[[:space:]]*$'; }

# Um campo do cabeçalho: manifesto_campo arquivo total -> 84
manifesto_campo() { sed -n "s/^# $2 //p" "$1" | head -1; }

# Compara duas contagens por tabela e IMPRIME uma linha por divergência. Silêncio
# = idênticas. Não decide nada: quem chama é que resolve o que fazer com a lista.
#
# awk e não `diff`: diff diria "a linha mudou", e o que interessa é qual tabela,
# quanto se esperava e quanto veio — mais a distinção entre tabela que sumiu e
# tabela que apareceu, que são desastres diferentes.
comparar_contagens() {
  awk -F'\t' '
    NR == FNR { esperado[$1] = $2; ordem[++n] = $1; next }
    { obtido[$1] = $2 }
    END {
      for (i = 1; i <= n; i++) {
        t = ordem[i]
        if (!(t in obtido)) {
          print t ": a tabela do manifesto NÃO EXISTE no banco restaurado"
        } else if (obtido[t] != esperado[t]) {
          print t ": esperava " esperado[t] " linha(s), vieram " obtido[t]
        }
      }
      for (t in obtido) {
        if (!(t in esperado)) {
          print t ": existe no banco restaurado e NÃO está no manifesto"
        }
      }
    }
  ' "$1" "$2"
}
