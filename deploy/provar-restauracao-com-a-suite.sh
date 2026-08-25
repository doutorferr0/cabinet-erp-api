#!/usr/bin/env bash
# A terceira prova de backup, e a única em que o veredicto é a APLICAÇÃO.
#
#   ./deploy/provar-restauracao-com-a-suite.sh
#
# ---------------------------------------------------------------------------
# POR QUE UMA TERCEIRA
#
#   provar-restauracao.sh          | provar-restauracao-agendada.sh | ESTA
#   -------------------------------|--------------------------------|--------------------------
#   bancada, MinIO                 | VPS, R2 de verdade             | bancada, o par local
#   dados sintéticos de 2 empresas | o dump que subiu ontem         | o banco em que se desenvolve
#   prova o CICLO                  | prova o ARQUIVO                | prova que a APLICAÇÃO roda
#   asserções SQL                  | asserções SQL                  | `pnpm test` inteiro
#
# As duas primeiras conferem linhas, flags de RLS e recorte por GUC. Nenhuma
# pergunta se o Fastify sobe contra o banco que voltou. É uma pergunta diferente:
# um dump preserva linhas e ainda assim pode voltar sem um `GRANT`, sem um
# `DEFAULT`, sem um índice único, ou com um papel que ninguém mais consegue
# administrar — e nada disso aparece numa contagem. Aparece na bateria.
#
# Foi assim que a linha `GRANT cabinet_app, cabinet_runtime TO cabinet_owner`
# entrou no restaurar.sh: as contagens estavam todas certas, e `pnpm db:runtime`
# morria com `permission denied to alter role` no banco restaurado.
# ---------------------------------------------------------------------------
#
# O CICLO
#   1. origem   — o par local (`:5433`), conferido migração a migração
#   2. imagem   — Dockerfile.backup, sem alteração
#   3. backup   — o backup.sh do compose, sem modo de teste, contra dados reais
#   4. destino  — Postgres CRU, como no dia do desastre
#   5. restore  — o restaurar.sh do compose, sem alteração
#   6. confere  — tabela a tabela, políticas, e o isolamento FUNCIONANDO
#   7. poda     — os dados de aplicação saem; o schema restaurado fica
#   8. suíte    — `pnpm test` contra o banco que voltou do backup
#
# Variáveis:
#   PROVA_ORIGEM_URL=postgres://...  outro banco de origem (superusuário)
#   PROVA_ORIGEM=efemera             sobe a origem do zero (migrate + seed:dev),
#                                    para quem não quer depender do banco da máquina
#   PROVA_SUITE='tests/a.test.ts'    roda só parte da bateria (padrão: tudo)
#   PROVA_MANTER=1                   deixa containers e imagem de pé
set -euo pipefail

AQUI="$(cd "$(dirname "$0")" && pwd)"
RAIZ="$(dirname "$AQUI")"
COFRE="${PROVA_COFRE:-${TMPDIR:-/tmp}/cabinet-prova-suite}"
IMAGEM_BACKUP=cabinet-backup:prova-suite
IMAGEM_RESTAURADA=cabinet-restaurado:prova-suite
# Estas três são o que `tests/apoio/banco.ts` espera encontrar no container: o
# superusuário/banco que o Testcontainers cria, e as senhas dos papéis do repo.
PG_SUPER=test
PG_BASE=test
SENHA_OWNER=cabinet_owner
SENHA_RUNTIME=cabinet_runtime
SENHA_BACKUP=prova-de-backup

azul()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
ok()    { printf '  \033[32mok\033[0m   %s\n' "$*"; }
falha() { printf '  \033[31mFALHA\033[0m %s\n' "$*" >&2; exit 1; }

limpar() {
  docker rm -f prova-suite-origem prova-suite-destino >/dev/null 2>&1 || true
  [ -n "${PROVA_MANTER:-}" ] || docker rmi -f "$IMAGEM_RESTAURADA" >/dev/null 2>&1 || true
  # O dump é escrito pelo root do container de backup: um `rm` daqui leva
  # "Permission denied", e no trap de saída isso transformaria uma prova VERDE em
  # código de saída != 0. Quem criou apaga — outro container, mesmo volume.
  if [ -d "$COFRE" ]; then
    docker run --rm -v "${COFRE}:/cofre" postgres:17-alpine \
      sh -c 'rm -rf /cofre/..?* /cofre/.[!.]* /cofre/*' >/dev/null 2>&1 || true
  fi
  rm -rf "$COFRE" 2>/dev/null || true
}
if [ -z "${PROVA_MANTER:-}" ]; then trap limpar EXIT; fi
limpar
mkdir -p "$COFRE"

esperar_pg() {
  for _ in $(seq 1 90); do
    docker exec "$1" pg_isready -h 127.0.0.1 -U "$2" -d "$3" >/dev/null 2>&1 && return 0
    sleep 1
  done
  falha "$1 não abriu a porta"
}

# ---------------------------------------------------------------------------
azul '1/8  a origem: o par local'
# ---------------------------------------------------------------------------
# O `docker compose` de desenvolvimento, que é o banco em que o par local roda.
# Este é o ponto da prova: dados reais de quem desenvolve, não um seed escrito
# para o backup passar.
if [ "${PROVA_ORIGEM:-}" = 'efemera' ]; then
  docker run -d --name prova-suite-origem -p 5599:5432 \
    -e POSTGRES_PASSWORD=prova -e POSTGRES_DB=cabinet \
    -v "$RAIZ/scripts/preparar-banco.sql:/docker-entrypoint-initdb.d/10.sql:ro" \
    postgres:17-alpine >/dev/null
  esperar_pg prova-suite-origem postgres cabinet
  ORIGEM_URL='postgres://postgres:prova@localhost:5599/cabinet'
  ( cd "$RAIZ" \
    && DATABASE_URL_MIGRACAO="postgres://cabinet_owner:cabinet_owner@localhost:5599/cabinet" \
       node src/core/db/migrar.ts >/dev/null \
    && DATABASE_URL_MIGRACAO="postgres://cabinet_owner:cabinet_owner@localhost:5599/cabinet" \
       DATABASE_URL="postgres://cabinet_runtime:cabinet_runtime@localhost:5599/cabinet" \
       node src/core/db/runtime.ts >/dev/null \
    && DATABASE_URL_MIGRACAO="postgres://cabinet_owner:cabinet_owner@localhost:5599/cabinet" \
       DATABASE_URL="postgres://cabinet_runtime:cabinet_runtime@localhost:5599/cabinet" \
       node src/core/db/semear-dev.ts >/dev/null ) \
    || falha 'não consegui montar a origem efêmera'
  ok 'origem efêmera: migrations do repo + seed:dev'
else
  ORIGEM_URL="${PROVA_ORIGEM_URL:-postgres://postgres:postgres@localhost:5433/cabinet}"
fi

# Um psql descartável na rede do host, para não exigir cliente instalado aqui.
psql_origem() {
  docker run --rm --network host -e PGCONNECT_TIMEOUT=5 postgres:17-alpine \
    psql "$ORIGEM_URL" -tAX -c "$1" 2>/dev/null | tr -d ' '
}
[ -n "$(psql_origem 'SELECT 1')" ] || falha \
  "não conectei em ${ORIGEM_URL} — suba o par local com 'pnpm setup:dev', ou use PROVA_ORIGEM=efemera"

# --- A origem está em dia com o repositório? --------------------------------
# Dump de banco atrasado passa em TODA guarda de backup (linhas, RLS, índice
# legível) e reprova a suíte, que fala com o schema de hoje. O erro apareceria
# no passo 8, a vinte minutos daqui, parecendo defeito da bateria.
APLICADAS="$(psql_origem 'SELECT count(*) FROM schema_migrations')"
NO_REPO="$(find "$RAIZ/migrations" -name '*.sql' | wc -l | tr -d ' ')"
[ "$APLICADAS" = "$NO_REPO" ] || falha \
  "a origem tem ${APLICADAS} migrações aplicadas e o repositório tem ${NO_REPO} — rode 'pnpm migrate' contra ela antes (ou PROVA_ORIGEM=efemera)"
ok "origem em dia: ${APLICADAS} migrações"

# --- Ela tem o papel de backup? ---------------------------------------------
# `scripts/preparar-banco.sql` (dev) cria cabinet_owner e mais nada;
# `deploy/preparar-banco.sh` (produção) cria também o cabinet_backup. Então o
# banco de dev NÃO tem a quarta identidade, e o backup recusaria por BYPASSRLS
# — que é a guarda funcionando, não um empecilho. Criar aqui é o equivalente da
# seção "Papel de backup num banco já em pé" do README.
if [ "$(psql_origem "SELECT count(*) FROM pg_roles WHERE rolname='cabinet_backup'")" != '1' ]; then
  docker run --rm --network host postgres:17-alpine psql "$ORIGEM_URL" -v ON_ERROR_STOP=1 -q \
    -c "CREATE ROLE cabinet_backup LOGIN PASSWORD '${SENHA_BACKUP}' NOSUPERUSER BYPASSRLS" \
    -c 'GRANT pg_read_all_data TO cabinet_backup' \
    || falha 'não consegui criar o papel de backup na origem'
  ok 'papel cabinet_backup criado na origem (dev nasce sem ele)'
else
  docker run --rm --network host postgres:17-alpine psql "$ORIGEM_URL" -q \
    -c "ALTER ROLE cabinet_backup PASSWORD '${SENHA_BACKUP}'" >/dev/null \
    || falha 'não consegui ajustar a senha do papel de backup'
  ok 'papel cabinet_backup já existia na origem'
fi

# A URL do backup, derivada da de origem: mesmo host e porta, outra identidade.
ORIGEM_HOSTPORTA="$(printf '%s' "$ORIGEM_URL" | sed -E 's#^[^@]+@##')"
URL_BACKUP="postgres://cabinet_backup:${SENHA_BACKUP}@${ORIGEM_HOSTPORTA}"

# ---------------------------------------------------------------------------
azul '2/8  imagem de backup (Dockerfile.backup, sem alteração)'
# ---------------------------------------------------------------------------
docker build -q -t "$IMAGEM_BACKUP" -f "$AQUI/Dockerfile.backup" "$AQUI" >/dev/null \
  || falha 'a imagem de backup não construiu'
ok "$IMAGEM_BACKUP construída"

# O remote `R2` aqui é o backend `local` do rclone: um diretório da bancada. O
# S3 de verdade é exercitado por provar-restauracao.sh, contra MinIO; repetir
# aquilo aqui só somaria minutos. O que ESTA prova mede começa depois do envio.
ENV_COFRE=(
  --network host -v "${COFRE}:/cofre"
  -e RCLONE_CONFIG_R2_TYPE=local
  -e BACKUP_DESTINO='R2:/cofre/prova'
  -e CABINET_OWNER_PASSWORD="$SENHA_OWNER"
  -e CABINET_RUNTIME_PASSWORD="$SENHA_RUNTIME"
  -e CABINET_BACKUP_PASSWORD="$SENHA_BACKUP"
)

# ---------------------------------------------------------------------------
azul '3/8  backup.sh contra o par local'
# ---------------------------------------------------------------------------
SAIDA="$(docker run --rm "${ENV_COFRE[@]}" -e DATABASE_URL_BACKUP="$URL_BACKUP" \
  "$IMAGEM_BACKUP" backup.sh 2>&1)" || { echo "$SAIDA"; falha 'backup.sh falhou'; }
echo "$SAIDA" | grep -v '^[0-9]\{4\}/' | sed 's/^/      /'
LINHAS_ORIGEM="$(echo "$SAIDA" | sed -n 's/.*banco com \([0-9]*\) linhas.*/\1/p')"
[ -n "$LINHAS_ORIGEM" ] && [ "$LINHAS_ORIGEM" -gt 0 ] || falha 'o backup não relatou linhas'
ok "dump gerado a partir do par local (${LINHAS_ORIGEM} linhas)"

# ---------------------------------------------------------------------------
azul '4/8  destino: Postgres CRU'
# ---------------------------------------------------------------------------
# Sem preparar-banco: no dia do desastre a máquina é nova e não tem papel nenhum.
#
# PGDATA fora de /var/lib/postgresql/data DE PROPÓSITO: aquele caminho é um
# VOLUME declarado na imagem oficial, e o conteúdo de um volume NÃO entra num
# `docker commit`. Sem esta linha o passo 7 produziria uma imagem de banco vazio,
# e a suíte do passo 8 migraria do zero sem tocar no que voltou do backup.
docker run -d --name prova-suite-destino -p 5600:5432 \
  -e POSTGRES_USER="$PG_SUPER" -e POSTGRES_PASSWORD="$PG_SUPER" -e POSTGRES_DB="$PG_BASE" \
  -e PGDATA=/pgdata postgres:17-alpine >/dev/null
esperar_pg prova-suite-destino "$PG_SUPER" "$PG_BASE"
psql_destino() {
  docker exec prova-suite-destino psql -tAX -U "$PG_SUPER" -d "$PG_BASE" -c "$1" | tr -d ' '
}
ok 'Postgres cru de pé, sem papéis e sem schema'

# ---------------------------------------------------------------------------
azul '5/8  restaurar.sh (o do compose, sem alteração)'
# ---------------------------------------------------------------------------
# O banco de destino se chama `test` e não `cabinet` porque é ele que a suíte vai
# usar no passo 8, e é esse o nome que o Testcontainers cria. O dump no formato
# custom não carrega nome de banco: restaurar em `cabinet` ou em `test` é o mesmo
# arquivo, e provar-restauracao.sh já exercita o nome de produção.
SAIDA="$(docker run --rm "${ENV_COFRE[@]}" \
  -e DATABASE_URL_RESTAURACAO="postgres://${PG_SUPER}:${PG_SUPER}@localhost:5600/${PG_BASE}" \
  -e BACKUP_LINHAS_ESPERADAS="$LINHAS_ORIGEM" \
  "$IMAGEM_BACKUP" restaurar.sh ultimo 2>&1)" || { echo "$SAIDA"; falha 'restaurar.sh falhou'; }
echo "$SAIDA" | grep -v '^[0-9]\{4\}/' | sed 's/^/      /'
# O restaurar.sh confere sozinho contra o manifesto que subiu com o dump. O
# passo 6 confere de novo, contra o banco de ORIGEM que ainda está de pé aqui —
# são fontes diferentes de propósito: o manifesto prova que o arquivo se
# descreve direito, a origem prova que o manifesto não mentiu.
grep -q 'manifesto conferido' <<<"$SAIDA" \
  || falha 'o restaurar.sh não conferiu o manifesto tabela a tabela'
ok 'restaurado em banco cru, com o manifesto conferido'

# ---------------------------------------------------------------------------
azul '6/8  o banco restaurado é o banco de origem?'
# ---------------------------------------------------------------------------
# A soma de linhas o restaurar.sh já conferiu. Aqui é tabela A TABELA: a soma
# fecha mesmo quando duas tabelas trocam de tamanho na mesma medida, e o dia em
# que isso acontecer não pode ser o dia em que se descobre.
CONTAR_CADA="
SELECT table_name||'='||(xpath('/row/c/text()',
         query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name),
                      false, true, '')))[1]::text
FROM information_schema.tables
WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1;"
docker run --rm --network host postgres:17-alpine psql "$ORIGEM_URL" -tAX -c "$CONTAR_CADA" \
  | tr -d ' ' | grep -v '^$' > "${COFRE}/origem.txt"
psql_destino "$CONTAR_CADA" | grep -v '^$' > "${COFRE}/destino.txt"
diff "${COFRE}/origem.txt" "${COFRE}/destino.txt" >/dev/null \
  || { diff "${COFRE}/origem.txt" "${COFRE}/destino.txt" | head -20; falha 'contagem por tabela divergiu'; }
ok "$(wc -l < "${COFRE}/origem.txt" | tr -d ' ') tabelas com a MESMA contagem dos dois lados"

POL_ORIGEM="$(psql_origem "SELECT count(*) FROM pg_policies WHERE schemaname='public'")"
POL_DESTINO="$(psql_destino "SELECT count(*) FROM pg_policies WHERE schemaname='public'")"
[ "$POL_ORIGEM" = "$POL_DESTINO" ] || falha \
  "a origem tem ${POL_ORIGEM} políticas e o restaurado tem ${POL_DESTINO}"
ok "${POL_DESTINO} políticas de RLS de volta"

# --- O isolamento voltou FUNCIONANDO? ---------------------------------------
# Flag ligada é o mínimo; o que interessa é o recorte acontecendo. `cabinet_app`
# não loga, então quem exercita é `cabinet_runtime`, com o GUC de uma empresa por
# vez — o mesmo formato do ponto único em src/core/tenancy/contexto.ts.
docker exec prova-suite-destino psql -q -U "$PG_SUPER" -d "$PG_BASE" \
  -c "ALTER ROLE cabinet_runtime PASSWORD '${SENHA_RUNTIME}'" >/dev/null
como_runtime() {
  docker exec -e PGPASSWORD="$SENHA_RUNTIME" prova-suite-destino \
    psql -tAX -U cabinet_runtime -h 127.0.0.1 -d "$PG_BASE" -c "$1" 2>/dev/null \
    | grep -E '^[0-9]+$' | tail -1 | tr -d ' '
}
TOTAL="$(psql_destino 'SELECT count(*) FROM product_tenant')"
[ "${TOTAL:-0}" -gt 0 ] || falha 'product_tenant voltou vazia — nada a isolar, prova sem valor'
SEM_GUC="$(como_runtime 'SELECT count(*) FROM product_tenant')"
[ "$SEM_GUC" = '0' ] || falha "runtime sem GUC viu ${SEM_GUC} linhas — o isolamento NÃO voltou"
SOMA=0
for EMPRESA in $(psql_destino 'SELECT id FROM tenants ORDER BY code'); do
  VISTO="$(como_runtime "BEGIN; SELECT set_config('app.current_tenant','${EMPRESA}',true); SELECT count(*) FROM product_tenant; COMMIT;")"
  [ "${VISTO:-0}" -lt "$TOTAL" ] || falha "a empresa ${EMPRESA} enxergou as ${VISTO} linhas de todo mundo"
  SOMA=$((SOMA + VISTO))
done
[ "$SOMA" = "$TOTAL" ] || falha "as empresas somam ${SOMA} linhas e a tabela tem ${TOTAL} — linha órfã ou contada duas vezes"
ok "isolamento vivo: sem GUC 0 linhas; as empresas somam ${SOMA} de ${TOTAL}"

# ---------------------------------------------------------------------------
azul '7/8  podar os dados de aplicação, guardar o schema restaurado'
# ---------------------------------------------------------------------------
# A bateria conta linhas ("esta lista tem 4 itens"), então ela precisa do banco
# no estado em que uma migração o deixa: sem dado de aplicação, COM o que as
# próprias migrações inserem. A lista do que fica é DERIVADA, não escrita à mão:
#
#   fica = tabela citada em INSERT INTO nas migrations, sem coluna tenant_id
#          (+ schema_migrations, que o migrador escreve)
#
# Sem o filtro de `tenant_id` entrariam `stock_locations` e `stock_balances` — a
# 0030 as povoa para as empresas que já existirem, e no par local isso é dado de
# dev. Lista à mão envelheceria na primeira migração que semear tabela nova.
MANTER="'schema_migrations'$(grep -hoiE 'INSERT +INTO +"?([a-z_][a-z0-9_]*)"?' "$RAIZ"/migrations/*.sql \
  | awk '{print tolower($3)}' | tr -d '"' | sort -u | sed "s/^/, '/;s/$/'/" | tr -d '\n')"
LISTA="$(psql_destino "
  SELECT string_agg(format('%I', c.relname), ', ')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname='public' AND c.relkind='r'
    AND NOT (c.relname IN (${MANTER})
             AND NOT EXISTS (SELECT 1 FROM pg_attribute a
                             WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND a.attnum>0))")"
docker exec prova-suite-destino psql -q -v ON_ERROR_STOP=1 -U "$PG_SUPER" -d "$PG_BASE" \
  -c "TRUNCATE TABLE ${LISTA} RESTART IDENTITY" >/dev/null || falha 'a poda falhou'
SOBROU="$(psql_destino "$CONTAR_CADA" | grep -v '=0$' | grep -v '^$' | tr '\n' ' ')"
ok "sobrou o que a migração semeia: ${SOBROU}"

# `docker commit` para que cada arquivo de teste suba o SEU container a partir
# deste banco. A alternativa — todos os arquivos contra um Postgres só — faria o
# resíduo de um arquivo virar a falha do seguinte, e a suíte mediria a ordem em
# que os testes rodaram. Aqui o isolamento entre arquivos continua sendo o mesmo
# de todo dia; o que muda é de onde vem o schema.
docker stop prova-suite-destino >/dev/null
docker commit --change 'ENV PGDATA=/pgdata' prova-suite-destino "$IMAGEM_RESTAURADA" >/dev/null \
  || falha 'não consegui empacotar o banco restaurado'
ok "$IMAGEM_RESTAURADA empacotada ($(docker image inspect -f '{{.Size}}' "$IMAGEM_RESTAURADA" | awk '{printf "%.0f MB", $1/1048576}'))"

# ---------------------------------------------------------------------------
azul '8/8  a suíte, por cima do banco que voltou do backup'
# ---------------------------------------------------------------------------
# `migrar()` roda normalmente na subida de cada teste. Ele lê `schema_migrations`,
# confere os sha256 e não reaplica nada — então esta bateria também prova que o
# banco restaurado é reconhecido como EM DIA pelo primeiro deploy depois do
# desastre. Se o dump tivesse perdido a tabela de versões, a suíte reaplicaria
# tudo por cima e falharia alto, aqui.
echo "      CABINET_IMAGEM_PG=${IMAGEM_RESTAURADA} pnpm test ${PROVA_SUITE:-}"
( cd "$RAIZ" && CABINET_IMAGEM_PG="$IMAGEM_RESTAURADA" pnpm test ${PROVA_SUITE:-} ) \
  || falha 'a suíte reprovou contra o banco restaurado — o backup NÃO está provado'
ok 'bateria verde contra o banco restaurado'

printf '\n\033[1;32mPROVA COMPLETA — o par local volta do backup, e a aplicação roda em cima dele.\033[0m\n'
