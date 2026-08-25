#!/usr/bin/env bash
# A prova de que o backup é backup. Roda na máquina de quem desenvolve, contra
# containers descartáveis, e não toca em nada de produção.
#
#   ./deploy/provar-restauracao.sh
#
# É a prova de BANCADA. A irmã dela, `provar-restauracao-agendada.sh`, roda na
# VPS por crond, todo dia, contra o R2 de verdade — e os dois últimos passos
# daqui existem para que ela não estreie em produção: o script que vai vigiar o
# backup é exercitado aqui antes, verde E vermelho.
#
# O ciclo inteiro, sem atalho em nenhuma ponta:
#   1-2. MinIO + imagem  — S3 de verdade (a mesma API do R2), para o envio não
#                          ser simulado com cópia de arquivo local
#   3.   Postgres A      — as migrations REAIS do repo, RLS forçado, DUAS empresas
#   4.   backup.sh       — o script do compose de produção, sem modo de teste
#   5.   prova negativa  — com a credencial errada, o backup tem de RECUSAR
#   6.   9 execuções     — para a retenção 7+4 ser medida, não prometida
#   7.   agendador       — o crond disparando sozinho, com log visível
#   8.   Postgres B      — CRU, como no dia do desastre: nem papéis, nem schema
#   9.   conferência     — linhas iguais, RLS de volta, e o isolamento
#                          FUNCIONANDO (não só as flags ligadas)
#   10.  manifesto        — adulterado no destino, o restore tem de RECUSAR o
#                          banco e dizer em qual tabela falta linha
#   10.  vigia VERDE     — a prova agendada da VPS, contra este mesmo bucket
#   11.  vigia VERMELHO  — e ela sabe BERRAR quando o backup fica velho
#
# PROVA_MANTER=1 deixa os containers de pé para inspeção.
set -euo pipefail

# ---------------------------------------------------------------------------
# POR QUE AS ASSERÇÕES USAM `grep -q PADRÃO <<<"$VAR"` E NÃO `echo | grep -q`
#
# `grep -q` sai no PRIMEIRO casamento. Num cano, quem escreve do outro lado leva
# SIGPIPE, sai != 0, e o `pipefail` lá de cima transforma um casamento
# BEM-SUCEDIDO em falha da asserção. É corrida: depende de quem o escalonador
# acorda primeiro, então passa muitas vezes e reprova sem ninguém ter mudado
# nada. Medido em 25/08/2026, no passo 5 — a guarda recusou com a mensagem
# certa, e a prova disse "recusou, mas por outro motivo", imprimindo a mensagem
# certa junto.
#
# A here-string não tem cano: o bash entrega o texto por arquivo temporário e
# ninguém toma SIGPIPE. Mesma semântica de regex, sem a corrida.
# ---------------------------------------------------------------------------

AQUI="$(cd "$(dirname "$0")" && pwd)"
RAIZ="$(dirname "$AQUI")"
REDE=cabinet-prova-restauracao
ESTADO=cabinet-prova-estado   # o volume que leva a marca do backup até o vigia
SENHA=provaprova
BUCKET=cabinet-backups
DESTINO="R2:${BUCKET}/prova"

azul()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
ok()    { printf '  \033[32mok\033[0m   %s\n' "$*"; }
falha() { printf '  \033[31mFALHA\033[0m %s\n' "$*" >&2; exit 1; }

limpar() {
  docker rm -f prova-minio prova-pg-a prova-pg-b prova-cron >/dev/null 2>&1 || true
  docker network rm "$REDE" >/dev/null 2>&1 || true
  docker volume rm "$ESTADO" >/dev/null 2>&1 || true
}

# Esperar pelo TCP, não pelo socket. Durante o init (o momento em que
# preparar-banco.sh roda), o Postgres aceita só o socket unix: um
# `pg_isready` sem -h fica VERDE antes de a porta existir, e o passo seguinte
# leva "Connection refused". Medido nesta prova em 22/08/2026.
esperar_pg() {
  for _ in $(seq 1 60); do
    docker exec "$1" pg_isready -h 127.0.0.1 -U postgres -d cabinet >/dev/null 2>&1 && return 0
    sleep 1
  done
  falha "$1 não abriu a porta"
}
# PROVA_MANTER=1 deixa os containers de pé para inspeção depois de uma falha —
# sem isso, o trap apaga a cena do crime junto com o erro.
if [ -z "${PROVA_MANTER:-}" ]; then trap limpar EXIT; fi
limpar

# O ambiente de rclone que o compose monta a partir do .env, apontado para o
# MinIO. Fora o endpoint e o provider, é a MESMA configuração da produção.
ENV_RCLONE=(
  -e RCLONE_CONFIG_R2_TYPE=s3
  -e RCLONE_CONFIG_R2_PROVIDER=Minio
  -e RCLONE_CONFIG_R2_REGION=auto
  -e RCLONE_CONFIG_R2_ENDPOINT=http://prova-minio:9000
  -e RCLONE_CONFIG_R2_ACCESS_KEY_ID=provaminio
  -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=provaminio123
  -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
)

azul '1/12 rede + MinIO (S3)'
docker network create "$REDE" >/dev/null
docker run -d --name prova-minio --network "$REDE" \
  -e MINIO_ROOT_USER=provaminio -e MINIO_ROOT_PASSWORD=provaminio123 \
  minio/minio:latest server /data >/dev/null
for _ in $(seq 1 40); do
  docker run --rm --network "$REDE" curlimages/curl:latest \
    -sf http://prova-minio:9000/minio/health/live >/dev/null 2>&1 && break
  sleep 1
done
ok 'MinIO no ar'

azul '2/12 imagem de backup (Dockerfile.backup, sem alteração)'
docker build -q -t cabinet-backup:prova -f "$AQUI/Dockerfile.backup" "$AQUI" >/dev/null
ok 'cabinet-backup:prova construída'
# O `no_check_bucket=true` do ambiente de produção não só pula a verificação: ele
# também impede a CRIAÇÃO do bucket, e o `mkdir` vira no-op silencioso — o erro
# só aparece depois, como NoSuchBucket no primeiro PutObject. Aqui ele é
# desligado só neste passo, o que também é fiel ao R2: lá o bucket nasce no
# painel da Cloudflare, e o backup nunca o cria.
docker run --rm --network "$REDE" "${ENV_RCLONE[@]}" \
  -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=false cabinet-backup:prova \
  rclone mkdir "R2:${BUCKET}" >/dev/null 2>&1
ok "bucket ${BUCKET} criado (fora do backup, como no R2)"

azul '3/12 Postgres A com as migrations reais e duas empresas'
docker run -d --name prova-pg-a --network "$REDE" \
  -e POSTGRES_PASSWORD="$SENHA" -e POSTGRES_DB=cabinet \
  -e CABINET_OWNER_PASSWORD="$SENHA" -e CABINET_BACKUP_PASSWORD="$SENHA" \
  -v "$AQUI/preparar-banco.sh:/docker-entrypoint-initdb.d/10-preparar-banco.sh:ro" \
  -v "$RAIZ/migrations:/migrations:ro" \
  postgres:17-alpine >/dev/null
esperar_pg prova-pg-a

# `schema_migrations` ANTES do loop, e isto não é detalhe de ordenação: a 0003
# faz `GRANT SELECT ON schema_migrations TO cabinet_app`, então a tabela é
# pré-requisito das migrations, não subproduto delas. O migrar.ts a cria antes
# de aplicar o primeiro arquivo; aplicar os .sql "na mão" sem isso reprova na
# 0003 com "relation does not exist" — medido nesta prova, em 22/08/2026.
docker exec -e PGPASSWORD="$SENHA" -i prova-pg-a \
  psql -q -v ON_ERROR_STOP=1 -U cabinet_owner -h 127.0.0.1 -d cabinet \
  -c 'CREATE TABLE IF NOT EXISTS schema_migrations (versao text PRIMARY KEY, sha256 text NOT NULL, aplicada_em timestamptz NOT NULL DEFAULT now())' \
  >/dev/null || falha 'não criei schema_migrations'

# Aplicar como cabinet_owner, que é quem aplica migração em produção. As
# migrations são SQL cru: psql basta e a prova não depende de Node.
for arquivo in "$RAIZ"/migrations/*.sql; do
  nome="$(basename "$arquivo")"
  docker exec -e PGPASSWORD="$SENHA" -i prova-pg-a \
    psql -q -v ON_ERROR_STOP=1 -U cabinet_owner -h 127.0.0.1 -d cabinet \
    -f "/migrations/${nome}" >/dev/null || falha "migration ${nome} não aplicou"
done
ok "$(ls "$RAIZ"/migrations/*.sql | wc -l | tr -d ' ') migrations aplicadas"

# Registrar as versões como o migrar.ts as deixa: nome + sha256 do conteúdo. Sem
# isso, o banco restaurado reaplicaria tudo no próximo deploy.
{
  for arquivo in "$RAIZ"/migrations/*.sql; do
    printf "INSERT INTO schema_migrations (versao, sha256) VALUES ('%s', '%s');\n" \
      "$(basename "$arquivo" .sql)" "$(sha256sum "$arquivo" | cut -d' ' -f1)"
  done
} | docker exec -e PGPASSWORD="$SENHA" -i prova-pg-a \
      psql -q -v ON_ERROR_STOP=1 -U cabinet_owner -h 127.0.0.1 -d cabinet >/dev/null
ok 'schema_migrations registrada'

# Dados da prova: DUAS empresas, para que "os dados voltaram" e "as empresas
# continuam separadas" sejam duas perguntas diferentes.
#
# Como SUPERUSUÁRIO, e não é preguiça: com FORCE RLS, o INSERT do próprio dono da
# tabela é recusado pela política WITH CHECK enquanto `app.current_tenant` não
# estiver setado — a mensagem parece defeito de schema e não é.
#
# O schema é o de DEPOIS da 0005: `products` e `product_variants` viraram mestre
# da ORGANIZAÇÃO (perderam `tenant_id` e o RLS junto). Quem é por empresa é
# `product_tenant` — preço e estoque daquela variante NAQUELA empresa. É ela a
# sentinela do isolamento nesta prova.
#
# (Heredoc, e não um `.sql` ao lado: `tests/drizzle.test.ts` reprova `.sql` fora
# de `migrations/`, para o repositório nunca ter dois lugares de onde vem schema.)
docker exec -i prova-pg-a psql -q -v ON_ERROR_STOP=1 -U postgres -d cabinet >/dev/null <<'SQL' \
  || falha 'seed não entrou'
-- `organization_id` é NOT NULL desde a 0003, e a organização padrão tem id fixo.
INSERT INTO tenants (id, code, name, cnpj, organization_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 'EMP-A', 'Empresa A da Prova', '11111111111111',
   '0197c1a0-0000-7000-8000-000000000001'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'EMP-B', 'Empresa B da Prova', '22222222222222',
   '0197c1a0-0000-7000-8000-000000000001');

INSERT INTO employees (id, email, name, password_hash) VALUES
  ('eeeeeeee-0000-4000-8000-000000000001', 'prova@cabinet.local', 'Pessoa da Prova',
   '$argon2id$v=19$m=65536,t=3,p=4$naoImportaAqui$naoImportaAqui');

-- Catálogo da organização: um produto só, visto pelas duas empresas.
INSERT INTO products (id, code, description) VALUES
  ('11110000-0000-4000-8000-000000000001', 'PROD-1', 'Chapa MDF 18mm');

INSERT INTO product_variants (id, product_id, finish, size) VALUES
  ('1111aaaa-0000-4000-8000-000000000001', '11110000-0000-4000-8000-000000000001',
   'Branco TX', '2750x1850');

-- É AQUI que as empresas se separam: a mesma variante, preço e estoque
-- diferentes em cada uma. Dinheiro em centavos, quantidade com 3 casas — se o
-- restore mexesse no tipo, apareceria nestas duas linhas.
INSERT INTO product_tenant (tenant_id, variant_id, price_cents, stock_qty, min_stock) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', '1111aaaa-0000-4000-8000-000000000001',
   18990, 42.500, 10.000),
  ('bbbbbbbb-0000-4000-8000-000000000002', '1111aaaa-0000-4000-8000-000000000001',
   20150, 7.250, 5.000);
SQL
ok 'duas empresas semeadas'

# A medição que dá sentido a tudo: o que cada papel VÊ na tabela por empresa. Se
# estes números não divergirem, o banco da prova não tem RLS e a prova não vale.
contar_como() {
  docker exec -e PGPASSWORD="$SENHA" prova-pg-a psql -tA -U "$1" -h 127.0.0.1 -d cabinet \
    -c 'SELECT count(*) FROM product_tenant' 2>/dev/null | tr -d ' '
}
VE_OWNER="$(contar_como cabinet_owner)"
VE_BACKUP="$(contar_como cabinet_backup)"
[ "$VE_OWNER" = '0' ] || falha "cabinet_owner viu ${VE_OWNER} linhas — o FORCE RLS não está valendo"
[ "$VE_BACKUP" = '2' ] || falha "cabinet_backup viu ${VE_BACKUP} linhas, esperava 2"
ok 'sob FORCE RLS: cabinet_owner vê 0 linhas em product_tenant, cabinet_backup vê 2'

ENV_BACKUP=(
  --network "$REDE" "${ENV_RCLONE[@]}"
  -e DATABASE_URL_BACKUP="postgres://cabinet_backup:${SENHA}@prova-pg-a:5432/cabinet"
  -e BACKUP_DESTINO="$DESTINO"
  -e BACKUP_RETENCAO_DIARIA=7 -e BACKUP_RETENCAO_SEMANAL=4
  -e CABINET_OWNER_PASSWORD="$SENHA" -e CABINET_RUNTIME_PASSWORD="$SENHA"
  -e CABINET_BACKUP_PASSWORD="$SENHA"
)

azul '4/12 backup.sh (o do compose, sem modo de teste)'
SAIDA="$(docker run --rm "${ENV_BACKUP[@]}" cabinet-backup:prova backup.sh 2>&1)" \
  || { echo "$SAIDA"; falha 'backup.sh falhou'; }
echo "$SAIDA" | sed 's/^/      /'
LINHAS_ORIGEM="$(echo "$SAIDA" | sed -n 's/.*banco com \([0-9]*\) linhas.*/\1/p')"
[ -n "$LINHAS_ORIGEM" ] && [ "$LINHAS_ORIGEM" -gt 0 ] || falha 'backup não relatou linhas'
ok "origem com ${LINHAS_ORIGEM} linhas"

azul '5/12 a guarda sabe ficar VERMELHA?'
# Guarda que nunca reprovou não é guarda. Aqui o MESMO backup.sh recebe a
# credencial do dono do schema — a escolha natural de quem não sabe do FORCE RLS
# — e tem de RECUSAR. Sem esta guarda, o que subiria para o R2 seria um dump
# válido, com zero linha e exit 0.
if SAIDA_RUIM="$(docker run --rm "${ENV_BACKUP[@]}" \
     -e DATABASE_URL_BACKUP="postgres://cabinet_owner:${SENHA}@prova-pg-a:5432/cabinet" \
     cabinet-backup:prova backup.sh 2>&1)"; then
  falha 'backup.sh ACEITOU a credencial sem BYPASSRLS — subiria um dump vazio'
fi
grep -q 'BYPASSRLS' <<<"$SAIDA_RUIM" \
  || falha "recusou, mas por outro motivo: ${SAIDA_RUIM}"
ok 'com cabinet_owner, backup.sh recusa antes de gerar o dump (exit != 0)'

azul '6/12 retenção 7 + 4 (9 execuções, todo dia é dia semanal aqui)'
# BACKUP_DIA_SEMANAL com o %w de hoje força a cópia semanal em toda execução —
# é o jeito de medir a poda das DUAS pastas sem esperar quatro domingos.
HOJE="$(date -u '+%w')"
for i in $(seq 2 9); do
  sleep 1   # o nome carrega o segundo; sem isto duas execuções colidiriam
  docker run --rm "${ENV_BACKUP[@]}" -e BACKUP_DIA_SEMANAL="$HOJE" \
    cabinet-backup:prova backup.sh >/dev/null 2>&1 || falha "execução ${i} falhou"
done
listar() {
  docker run --rm --network "$REDE" "${ENV_RCLONE[@]}" cabinet-backup:prova \
    rclone lsf "${DESTINO}/$1/" 2>/dev/null | grep -c "$2" || true
}
N_DIARIO="$(listar diario '\.dump$')"; N_SEMANAL="$(listar semanal '\.dump$')"
[ "$N_DIARIO" = '7' ]  || falha "diario/ ficou com ${N_DIARIO} arquivos, esperava 7"
[ "$N_SEMANAL" = '4' ] || falha "semanal/ ficou com ${N_SEMANAL} arquivos, esperava 4"
# A poda tem de levar o manifesto do arquivo podado junto. Manifesto órfão não
# quebra restauração nenhuma — e é exatamente por isso que ele se acumularia
# para sempre sem ninguém notar, até a pasta virar um arquivo de nomes de dumps
# que já não existem.
M_DIARIO="$(listar diario '\.manifest$')"; M_SEMANAL="$(listar semanal '\.manifest$')"
[ "$M_DIARIO" = '7' ]  || falha "diario/ ficou com ${M_DIARIO} manifestos, esperava 7"
[ "$M_SEMANAL" = '4' ] || falha "semanal/ ficou com ${M_SEMANAL} manifestos, esperava 4"
ok "9 backups enviados → diario/ com 7+7, semanal/ com 4+4 (dump + manifesto)"

azul '7/12 o cron do compose dispara sozinho?'
# O agendador é o único pedaço que o `run --rm backup` nunca exercita: ele roda o
# backup por CRON, com o ambiente que o crond repassa. Aqui ele sobe com agenda
# de minuto em minuto e a prova é o arquivo NOVO aparecendo no bucket sem
# ninguém chamar nada.
#
# `grep '\.dump$'` não é enfeite: o manifesto sobe ANTES do dump e ordena depois
# dele ('...dump.manifest' > '...dump'), então sem o filtro este passo daria por
# disparado o backup enquanto o dump ainda estava em voo — mediria o irmão, não
# o arquivo. Medido nesta prova em 25/08/2026, com o passo anunciando o
# .manifest como se fosse o dump.
ULTIMO_ANTES="$(docker run --rm --network "$REDE" "${ENV_RCLONE[@]}" cabinet-backup:prova \
  rclone lsf "${DESTINO}/diario/" 2>/dev/null | grep '\.dump$' | sort | tail -1)"
docker run -d --name prova-cron "${ENV_BACKUP[@]}" -e BACKUP_CRON='* * * * *' \
  cabinet-backup:prova agendador.sh >/dev/null
DISPAROU=''
for _ in $(seq 1 100); do
  sleep 2
  AGORA="$(docker run --rm --network "$REDE" "${ENV_RCLONE[@]}" cabinet-backup:prova \
    rclone lsf "${DESTINO}/diario/" 2>/dev/null | grep '\.dump$' | sort | tail -1)"
  if [ -n "$AGORA" ] && [ "$AGORA" != "$ULTIMO_ANTES" ]; then DISPAROU="$AGORA"; break; fi
done
[ -n "$DISPAROU" ] || { docker logs prova-cron 2>&1 | tail -20; falha 'o crond não disparou o backup'; }
# E o log do backup TEM de aparecer no `docker logs` — sem o redirecionamento
# para os descritores do PID 1, o crond mandaria a saída para um sendmail que
# não existe e o container ficaria mudo.
grep -q 'concluído' <<<"$(docker logs prova-cron 2>&1)" \
  || falha 'o backup rodou mas o log não chegou no docker logs'
docker rm -f prova-cron >/dev/null
ok "crond disparou sozinho (${DISPAROU}) e o log apareceu em docker logs"

azul '8/12 Postgres B, CRU — restaurar.sh'
# Sem preparar-banco.sh de propósito: no dia do desastre a VM é nova e não tem
# papel nenhum. Quem os recria é o restaurar.sh, a partir do .env.
docker run -d --name prova-pg-b --network "$REDE" \
  -e POSTGRES_PASSWORD="$SENHA" -e POSTGRES_DB=cabinet postgres:17-alpine >/dev/null
esperar_pg prova-pg-b
SAIDA="$(docker run --rm "${ENV_BACKUP[@]}" \
  -e DATABASE_URL_RESTAURACAO="postgres://postgres:${SENHA}@prova-pg-b:5432/cabinet" \
  -e BACKUP_LINHAS_ESPERADAS="$LINHAS_ORIGEM" \
  cabinet-backup:prova restaurar.sh ultimo 2>&1)" || { echo "$SAIDA"; falha 'restaurar.sh falhou'; }
echo "$SAIDA" | sed 's/^/      /'
# O total já vai em BACKUP_LINHAS_ESPERADAS acima. Esta linha mede a outra
# conferência: a tabela a tabela, contra o manifesto que o backup subiu junto.
grep -q 'manifesto conferido' <<<"$SAIDA" \
  || falha 'o restaurar.sh não conferiu o manifesto tabela a tabela'
ok 'restauração concluída, e o manifesto bateu tabela a tabela'

azul '9/12 o banco restaurado é o banco de origem?'
psql_b() { docker exec -i prova-pg-b psql -tA -U postgres -d cabinet -c "$1" | tr -d ' '; }

[ "$(psql_b 'SELECT count(*) FROM tenants')" = '2' ] || falha 'as duas empresas não voltaram'
ok 'duas empresas de volta'

[ "$(psql_b "SELECT price_cents FROM product_tenant WHERE tenant_id = 'aaaaaaaa-0000-4000-8000-000000000001'")" = '18990' ] \
  || falha 'centavos não conferem'
[ "$(psql_b "SELECT stock_qty FROM product_tenant WHERE tenant_id = 'aaaaaaaa-0000-4000-8000-000000000001'")" = '42.500' ] \
  || falha 'quantidade perdeu as 3 casas'
[ "$(psql_b 'SELECT count(*) FROM product_tenant')" = '2' ] || falha 'as duas linhas por empresa não voltaram'
ok 'dinheiro em centavos e quantidade com 3 casas preservados'

[ "$(psql_b 'SELECT count(*) FROM schema_migrations')" = "$(ls "$RAIZ"/migrations/*.sql | wc -l | tr -d ' ')" ] \
  || falha 'schema_migrations não voltou inteira'
ok 'schema_migrations inteira — o próximo deploy não reaplica nada'

# As flags de RLS voltarem é o mínimo. O que interessa é o RLS FUNCIONAR: o
# runtime, com o GUC de UMA empresa, tem de enxergar só as linhas dela. Backup
# que devolve os dados sem devolver a fronteira é vazamento com cara de sucesso.
docker exec -i prova-pg-b psql -q -U postgres -d cabinet \
  -c "ALTER ROLE cabinet_runtime WITH PASSWORD '${SENHA}'" >/dev/null
preco_visto_por() {
  # Uma transação, o GUC ligado com `set_config(..., true)` — o mesmo formato do
  # ponto único em src/core/tenancy/contexto.ts.
  docker exec -e PGPASSWORD="$SENHA" -i prova-pg-b \
    psql -tAX -U cabinet_runtime -h 127.0.0.1 -d cabinet \
    -c "BEGIN; SELECT set_config('app.current_tenant', '$1', true); SELECT count(*)||':'||coalesce(max(price_cents)::text,'-') FROM product_tenant; COMMIT;" \
    2>/dev/null | grep -E '^[0-9]+:' | tr -d ' '
    # grep, não `sed -n '3p'`: o psql imprime as tags BEGIN e COMMIT como linhas,
    # então a posição do resultado depende de quantos comandos a transação tem.
}
[ "$(preco_visto_por aaaaaaaa-0000-4000-8000-000000000001)" = '1:18990' ] \
  || falha 'a Empresa A não vê exatamente a própria linha'
[ "$(preco_visto_por bbbbbbbb-0000-4000-8000-000000000002)" = '1:20150' ] \
  || falha 'a Empresa B não vê exatamente a própria linha'
SEM_GUC="$(docker exec -e PGPASSWORD="$SENHA" -i prova-pg-b \
  psql -tAX -U cabinet_runtime -h 127.0.0.1 -d cabinet \
  -c 'SELECT count(*) FROM product_tenant' 2>/dev/null | tr -d ' ')"
[ "$SEM_GUC" = '0' ] || falha "runtime sem GUC viu ${SEM_GUC} linhas — o isolamento NÃO voltou"
ok 'isolamento funcionando: A vê só 18990, B vê só 20150, sem GUC não vê nada'

azul '10/12 o manifesto reprova falta de linha — e diz em QUAL tabela'
# Guarda que nunca reprovou não é guarda — o mesmo raciocínio do passo 5. Aqui o
# manifesto do arquivo mais novo é adulterado NO DESTINO para pedir uma linha a
# mais em product_tenant: é a cara exata de uma tabela que voltou incompleta. O
# restaurar.sh tem de recusar o banco E nomear a tabela — alarme que só diz "não
# bate" manda o operador abrir 101 tabelas na mão, no pior dia possível.
ULT="$(docker run --rm --network "$REDE" "${ENV_RCLONE[@]}" cabinet-backup:prova \
  rclone lsf "${DESTINO}/diario/" | grep '\.dump$' | sort | tail -1)"
MANIFESTO_BOM="$(docker run --rm "${ENV_BACKUP[@]}" cabinet-backup:prova \
  rclone cat "${DESTINO}/diario/${ULT}.manifest")"
[ -n "$MANIFESTO_BOM" ] || falha 'o backup não subiu manifesto nenhum'
grep -q '^# instantaneo sim$' <<<"$MANIFESTO_BOM" \
  || falha 'o manifesto não foi medido dentro do instantâneo do dump'
ok "manifesto de ${ULT} no bucket, medido no instantâneo do dump"

echo "$MANIFESTO_BOM" \
  | awk -F'\t' 'BEGIN { OFS = "\t" } $1 == "product_tenant" { $2 = $2 + 1 } { print }' \
  | docker run --rm -i "${ENV_BACKUP[@]}" cabinet-backup:prova \
      rclone rcat "${DESTINO}/diario/${ULT}.manifest" >/dev/null \
  || falha 'não consegui adulterar o manifesto no destino'

if SAIDA_RUIM="$(docker run --rm "${ENV_BACKUP[@]}" \
     -e DATABASE_URL_RESTAURACAO="postgres://postgres:${SENHA}@prova-pg-b:5432/cabinet" \
     cabinet-backup:prova restaurar.sh "diario/${ULT}" 2>&1)"; then
  echo "$SAIDA_RUIM"; falha 'o restaurar.sh ACEITOU um banco que não bate com o manifesto'
fi
grep -q 'product_tenant: esperava' <<<"$SAIDA_RUIM" \
  || { echo "$SAIDA_RUIM" | tail -20; falha 'reprovou sem nomear a tabela que faltou'; }
grep -q 'não libere este banco' <<<"$SAIDA_RUIM" \
  || falha 'reprovou sem dizer o que fazer com o banco restaurado'
ok 'manifesto adulterado: recusou o banco e nomeou product_tenant'

# Devolver o manifesto verdadeiro: os passos seguintes restauram este MESMO
# arquivo, e um bucket deixado mentiroso reprovaria o vigia pelo motivo errado.
echo "$MANIFESTO_BOM" | docker run --rm -i "${ENV_BACKUP[@]}" cabinet-backup:prova \
  rclone rcat "${DESTINO}/diario/${ULT}.manifest" >/dev/null
DEPOIS="$(docker run --rm "${ENV_BACKUP[@]}" cabinet-backup:prova \
  rclone cat "${DESTINO}/diario/${ULT}.manifest")"
[ "$DEPOIS" = "$MANIFESTO_BOM" ] || falha 'não consegui devolver o manifesto verdadeiro ao bucket'
ok 'manifesto verdadeiro de volta no bucket'

azul '11/12 o vigia da VPS aprova este bucket? (provar-restauracao-agendada.sh)'
# O script que vai rodar por crond na VPS, exercitado aqui contra o MESMO MinIO.
# Ele não é chamado por `docker run` a cada passo como o resto desta prova: ele
# roda DENTRO do container de backup, com psql/pg_restore/rclone e nada mais —
# porque na VPS o serviço do cron não monta o socket do Docker, de propósito.
#
# Um backup com o volume de estado montado primeiro, para a marca `ultimo-sucesso`
# existir do lado de lá: é ela que faz o vigia exigir contagem de linhas IDÊNTICA
# em vez de só "veio alguma coisa".
sleep 1
docker run --rm "${ENV_BACKUP[@]}" -v "${ESTADO}:/var/lib/cabinet" \
  cabinet-backup:prova backup.sh >/dev/null 2>&1 || falha 'backup com marca falhou'

ENV_PROVA=(
  "${ENV_BACKUP[@]}" -v "${ESTADO}:/var/lib/cabinet"
  -e DATABASE_URL_PROVA_ADMIN="postgres://postgres:${SENHA}@prova-pg-b:5432/postgres"
  -e DATABASE_URL_PROVA_RESTAURACAO="postgres://postgres:${SENHA}@prova-pg-b:5432/cabinet_prova_restauracao"
)
SAIDA="$(docker run --rm "${ENV_PROVA[@]}" \
  cabinet-backup:prova provar-restauracao-agendada.sh 2>&1)" \
  || { echo "$SAIDA"; falha 'o vigia reprovou um backup que acabou de ser feito'; }
echo "$SAIDA" | sed 's/^/      /'
grep -q 'a marca local é deste mesmo arquivo' <<<"$SAIDA" \
  || falha 'o vigia não casou a marca do backup — não exigiu a contagem exata de linhas'
grep -q 'manifesto conferido' <<<"$SAIDA" \
  || falha 'o vigia não conferiu o manifesto tabela a tabela'
grep -q 'isolamento de volta' <<<"$SAIDA" \
  || falha 'o vigia não exercitou o isolamento (cabinet_runtime sem GUC)'
grep -q 'PROVA OK' <<<"$SAIDA" || falha 'o vigia terminou sem dizer PROVA OK'
# E o banco descartável tem de ter ido embora junto: prova que não deixa lixo é
# prova que pode rodar todo dia.
RESTOU="$(docker exec -e PGPASSWORD="$SENHA" prova-pg-b psql -tA -U postgres -h 127.0.0.1 -d postgres \
  -c "SELECT count(*) FROM pg_database WHERE datname = 'cabinet_prova_restauracao'" | tr -d ' ')"
[ "$RESTOU" = '0' ] || falha 'o banco descartável da prova ficou de pé'
ok 'vigia VERDE: mesmo arquivo, linhas idênticas, isolamento exercitado, banco derrubado'

azul '12/12 e o vigia sabe ficar VERMELHO?'
# Guarda que nunca reprovou não é guarda — o mesmo raciocínio do passo 5, agora
# para o alarme de idade. Com o limite em 1 segundo, o dump recém-criado JÁ está
# velho, e o vigia tem de berrar e sair != 0. Sem esta medição, "alarma se
# passar de 24h" seria uma promessa que ninguém viu acontecer.
sleep 2
if SAIDA_VELHO="$(docker run --rm "${ENV_PROVA[@]}" -e PROVA_IDADE_MAXIMA=1 \
     cabinet-backup:prova provar-restauracao-agendada.sh 2>&1)"; then
  echo "$SAIDA_VELHO"; falha 'o vigia ACEITOU um backup fora do limite de idade'
fi
grep -q 'acima do limite' <<<"$SAIDA_VELHO" \
  || falha "saiu != 0, mas por outro motivo: ${SAIDA_VELHO}"
grep -q 'A PROVA DE RESTAURAÇÃO FALHOU' <<<"$SAIDA_VELHO" \
  || falha 'reprovou em silêncio — o bloco de alarme não apareceu'
# O alarme de idade NÃO pode abortar a restauração: backup velho que ainda volta
# é um problema diferente de backup velho que também não volta, e quem for
# acordado precisa saber qual dos dois tem na mão.
grep -q 'restauração concluída' <<<"$SAIDA_VELHO" \
  || falha 'o alarme de idade abortou a prova de restauração no meio'
ok 'vigia VERMELHO: berra pela idade, exit != 0, e ainda assim prova a restauração'

printf '\n\033[1;32mPROVA COMPLETA — o backup volta, e volta com a fronteira no lugar.\033[0m\n'
