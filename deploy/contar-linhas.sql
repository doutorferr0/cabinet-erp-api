-- Soma as linhas de TODAS as tabelas base do schema public, em uma consulta só.
-- Usado em três lugares (backup, restauração, prova) de propósito: é o número que
-- torna "o backup funcionou" uma medição em vez de uma impressão.
--
-- Quem roda isto PRECISA ter BYPASSRLS. Sem ele, cada count() é filtrado pelas
-- políticas e o total sai 0 sem erro nenhum — ver `backup.sh`, guarda nº 1.
--
-- query_to_xml executa o SQL montado por linha; é o jeito de contar sem saber a
-- lista de tabelas de antemão, e sem repetir aqui uma lista que envelheceria.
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
