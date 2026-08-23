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
