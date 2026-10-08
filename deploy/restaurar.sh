#!/bin/sh
# Restauração a partir do R2. É a metade do backup que costuma faltar: arquivo
# que nunca voltou não é backup, é despesa de armazenamento.
#
# Uso (dentro do compose de produção):
#   docker compose -f docker-compose.prod.yml run --rm \
#     -e DATABASE_URL_RESTAURACAO='postgres://postgres:SENHA@postgres:5432/cabinet_teste' \
#     backup restaurar.sh ultimo
#
#   ...restaurar.sh ultimo                     # o diário mais recente
#   ...restaurar.sh semanal                    # o semanal mais recente
#   ...restaurar.sh diario/cabinet-2026....dump  # um arquivo nomeado
#   ...restaurar.sh --listar                   # o que existe no R2
#
# ---------------------------------------------------------------------------
# QUEM RESTAURA PRECISA DE SUPERUSUÁRIO, E ISSO NÃO É DESLEIXO
#
# O dump traz `ALTER TABLE ... OWNER TO cabinet_owner`, `ENABLE/FORCE ROW LEVEL
# SECURITY` e os GRANTs para `cabinet_app`. Trocar o dono e recolocar RLS são
# atos de dono/superusuário, e o COPY dos dados precisa atravessar as políticas
# que o próprio dump está recriando. `cabinet_backup` (BYPASSRLS, leitura) NÃO
# serve aqui: ele lê tudo e não escreve nada, de propósito.
#
# Restauração é evento manual de desastre, com um humano olhando. O papel de
# leitura mora no serviço que roda sozinho todo dia; o de escrita, não.
# ---------------------------------------------------------------------------
set -eu

log() { echo "[restaurar $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"; }
morrer() { echo "[restaurar ERRO] $*" >&2; exit 1; }

: "${BACKUP_DESTINO:?defina no .env (ex: R2:cabinet-backups/producao)}"
TRABALHO="${BACKUP_TRABALHO:-/tmp/cabinet-backup}"
# shellcheck source=comum.sh
. "${BACKUP_COMUM:-/usr/local/lib/cabinet/comum.sh}"
ALVO="${1:-ultimo}"

if [ "$ALVO" = '--listar' ]; then
  for pasta in diario semanal; do
    echo "--- ${pasta} ---"
    rclone lsl "${BACKUP_DESTINO}/${pasta}/" 2>/dev/null || echo '(vazio ou inacessível)'
  done
  exit 0
fi

: "${DATABASE_URL_RESTAURACAO:?url do banco DESTINO (superusuário) — ver cabeçalho}"

# --- Que arquivo voltar -----------------------------------------------------
# O nome carrega carimbo ISO em UTC: `sort | tail -1` é "o mais recente" sem
# depender de metadado de data do objeto, que a cópia semanal reescreve.
case "$ALVO" in
  ultimo|diario)  CAMINHO="diario/$(rclone lsf "${BACKUP_DESTINO}/diario/" | grep '\.dump$' | sort | tail -1)" ;;
  semanal)        CAMINHO="semanal/$(rclone lsf "${BACKUP_DESTINO}/semanal/" | grep '\.dump$' | sort | tail -1)" ;;
  *)              CAMINHO="$ALVO" ;;
esac
case "$CAMINHO" in
  */)  morrer "nenhum arquivo em ${ALVO} — rode com --listar" ;;
esac
log "escolhido: ${CAMINHO}"

mkdir -p "$TRABALHO"
LOCAL="${TRABALHO}/$(basename "$CAMINHO")"
MANIFESTO="${LOCAL}.manifest"
ESPERADO="${TRABALHO}/esperado.tsv"
OBTIDO="${TRABALHO}/obtido.tsv"
BRUTO="${TRABALHO}/obtido-bruto.tsv"
trap 'rm -f "$LOCAL" "$MANIFESTO" "$ESPERADO" "$OBTIDO" "$BRUTO"' EXIT INT TERM

log "baixando de ${BACKUP_DESTINO}/${CAMINHO}"
rclone copyto "${BACKUP_DESTINO}/${CAMINHO}" "$LOCAL" || morrer 'download falhou'
pg_restore --list "$LOCAL" > /dev/null 2>&1 || morrer 'o arquivo baixado não é um dump legível'
log "baixado: $(wc -c < "$LOCAL" | tr -d ' ') bytes"

# --- Papéis que o dump referencia mas não carrega ---------------------------
# `pg_dump` de UM banco não inclui papéis (são objetos do cluster). Sem eles, o
# pg_restore falha em cada ALTER OWNER e cada GRANT. Recriar aqui é melhor do
# que guardar hash de senha no backup: a senha vem do .env, que é a fonte de
# verdade viva, e um dump roubado não vira credencial.
# `cabinet_app` é NOLOGIN por construção — quem loga é `cabinet_runtime`.
log 'garantindo papéis (cabinet_owner, cabinet_app, cabinet_runtime, cabinet_backup)'
psql "$DATABASE_URL_RESTAURACAO" -v ON_ERROR_STOP=1 -q <<SQL || morrer 'falha ao criar papéis'
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_app') THEN
    CREATE ROLE cabinet_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_owner') THEN
    CREATE ROLE cabinet_owner LOGIN PASSWORD '${CABINET_OWNER_PASSWORD:-trocar}'
      NOSUPERUSER NOBYPASSRLS CREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_runtime') THEN
    CREATE ROLE cabinet_runtime LOGIN PASSWORD '${CABINET_RUNTIME_PASSWORD:-trocar}'
      NOSUPERUSER NOBYPASSRLS IN ROLE cabinet_app;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cabinet_backup') THEN
    CREATE ROLE cabinet_backup LOGIN PASSWORD '${CABINET_BACKUP_PASSWORD:-trocar}'
      NOSUPERUSER BYPASSRLS;
  END IF;
END
\$\$;
GRANT pg_read_all_data TO cabinet_backup;
GRANT CREATE, USAGE ON SCHEMA public TO cabinet_owner;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Quem cria os papéis aqui é o SUPERUSUÁRIO, e no dia a dia quem os cria é o
-- cabinet_owner (pnpm db:runtime, CREATEROLE). Desde o Postgres 16, CREATEROLE
-- só alcança papel que o próprio papel criou: sem esta linha, o banco restaurado
-- volta com os dados certos e o db:runtime do primeiro deploy depois do desastre
-- morre em permission denied to alter role — trocar a senha do runtime deixa de
-- ser possível justo no dia em que ela precisa ser trocada.
-- Medido em 25/08/2026, pela suíte rodando por cima do restore
-- (provar-restauracao-com-a-suite.sh); nenhuma conferência de linhas via isto.
-- ADMIN sem INHERIT e sem SET: poder de administrar o papel, nada de vestir o
-- papel — o dono do schema não ganha privilégio de runtime de brinde.
GRANT cabinet_app, cabinet_runtime TO cabinet_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
SQL

# --- Restauração ------------------------------------------------------------
# --clean --if-exists: derruba o que existir antes, para que restaurar duas
# vezes dê o mesmo banco. --exit-on-error para que erro no meio seja FALHA e não
# um banco pela metade que ninguém conferiu.
log 'restaurando (pg_restore --clean --if-exists --exit-on-error)'
pg_restore --dbname="$DATABASE_URL_RESTAURACAO" --clean --if-exists --no-comments \
  --exit-on-error "$LOCAL" || morrer 'pg_restore falhou'

# --- A prova: as linhas voltaram? -------------------------------------------
# Mesma consulta do backup, do outro lado. Rodada com superusuário, que ignora
# RLS — contar como runtime devolveria 0 e não significaria perda de dado.
LINHAS="$(psql "$DATABASE_URL_RESTAURACAO" -tAc "$SQL_CONTAR_LINHAS" | tr -d ' ')"
[ "${LINHAS:-0}" -gt 0 ] || morrer 'banco restaurado somou 0 linhas'
log "restaurado: ${LINHAS} linhas em tabelas base"

if [ -n "${BACKUP_LINHAS_ESPERADAS:-}" ]; then
  [ "$LINHAS" = "$BACKUP_LINHAS_ESPERADAS" ] \
    || morrer "esperava ${BACKUP_LINHAS_ESPERADAS} linhas, vieram ${LINHAS}"
  log "confere com o esperado (${BACKUP_LINHAS_ESPERADAS})"
fi

# --- A prova TABELA A TABELA: o manifesto que veio junto com o arquivo -------
# O total acima responde "voltou tudo?" com um número. Este bloco responde
# "voltou tudo?" com um nome: qual tabela, quanto se esperava, quanto veio.
#
# E ele não depende de nada que more na VM. O manifesto viajou para o destino
# junto com o dump, então esta conferência funciona igual numa VM NOVA, no dia
# da perda total — que é o único dia em que ela importa de verdade.
CAMINHO_MANIFESTO="$(manifesto_de "$CAMINHO")"
if rclone copyto "${BACKUP_DESTINO}/${CAMINHO_MANIFESTO}" "$MANIFESTO" >/dev/null 2>&1; then
  INSTANTANEO="$(manifesto_campo "$MANIFESTO" instantaneo)"
  # LC_ALL=C dos dois lados: a ordem de `ORDER BY` sai da collation do banco, e
  # o banco restaurado nasce do template do cluster NOVO, que pode ordenar '_'
  # de outro jeito. Reordenar aqui torna a comparação independente disso.
  manifesto_dados "$MANIFESTO" | LC_ALL=C sort > "$ESPERADO"
  # Em dois tempos, e não `psql | sort`: num cano, a falha do psql se perde e a
  # contagem sai VAZIA — o que a comparação leria como "todas as 101 tabelas
  # sumiram". Erro de conexão tem de se anunciar como erro de conexão.
  psql "$DATABASE_URL_RESTAURACAO" -tAc "$SQL_CONTAR_POR_TABELA" > "$BRUTO" \
    || morrer 'não consegui contar as tabelas do banco restaurado'
  LC_ALL=C sort "$BRUTO" > "$OBTIDO"

  DIVERGENCIAS="$(comparar_contagens "$ESPERADO" "$OBTIDO")"
  if [ -n "$DIVERGENCIAS" ]; then
    echo "$DIVERGENCIAS" | sed 's/^/      /' >&2
    if [ "$INSTANTANEO" = nao ]; then
      echo '      (o manifesto foi medido FORA do instantâneo do dump: diferença' >&2
      echo '       pequena aqui pode ser escrita que entrou durante o backup)' >&2
    fi
    morrer "o banco restaurado NÃO bate com o manifesto de ${CAMINHO_MANIFESTO} \
(veja a lista acima) — não libere este banco"
  fi
  N_TABELAS="$(grep -c . "$ESPERADO" || true)"
  log "manifesto conferido: ${N_TABELAS} tabelas com a MESMA contagem dos dois lados"
else
  # Arquivo anterior ao manifesto (ou manifesto perdido). Não é motivo para
  # recusar a restauração — é motivo para dizer, em voz alta, que ela voltou sem
  # a conferência por tabela.
  log "AVISO: ${CAMINHO_MANIFESTO} não existe no destino — restaurado SEM conferência por tabela"
fi

# --- E o isolamento voltou junto? -------------------------------------------
# Restauração que devolve os dados sem devolver o RLS é vazamento entre empresas
# com aparência de sucesso. Tabela com tenant_id e sem relforcerowsecurity aqui
# é falha, não detalhe.
FROUXAS="$(psql "$DATABASE_URL_RESTAURACAO" -tAc "
  SELECT count(*) FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
    AND EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0)
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity)" | tr -d ' ')"
[ "${FROUXAS:-0}" = '0' ] || morrer \
  "${FROUXAS} tabela(s) com tenant_id voltaram SEM RLS forçado — não libere este banco"
log 'RLS forçado em todas as tabelas com tenant_id'

log 'concluído'
