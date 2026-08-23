#!/bin/sh
# pg_dump diário → Cloudflare R2 (S3), com retenção 7 diários + 4 semanais.
# Roda e sai — o mesmo formato do serviço `migrate`. Quem o chama todo dia é o
# `crond` do serviço `backup-cron`; à mão, é
# `docker compose -f docker-compose.prod.yml run --rm backup`.
#
# ---------------------------------------------------------------------------
# POR QUE ESTE SCRIPT É CHEIO DE GUARDA (medido, não suposto)
#
# Toda tabela por empresa deste banco tem FORCE ROW LEVEL SECURITY. Um `pg_dump`
# com a credencial errada NÃO dá erro: devolve um dump sintaticamente válido e
# VAZIO, com código de saída 0. Medido em 22/08/2026, tabela com FORCE RLS e
# duas linhas de tenants diferentes:
#
#   pg_dump como dono do schema (cabinet_owner)  → 0 linhas, exit 0
#   pg_dump como runtime        (cabinet_runtime)→ 0 linhas, exit 0
#   pg_dump com BYPASSRLS       (cabinet_backup) → 2 linhas, exit 0
#
# FORCE RLS submete até o DONO da tabela às políticas — é o ponto dele. E as
# políticas daqui comparam com `app.current_tenant`, um GUC que o pg_dump nunca
# seta. Logo: sem BYPASSRLS o backup mede nada e parece saudável, que é a pior
# combinação possível num backup. Daí as guardas 1 e 2.
# ---------------------------------------------------------------------------
set -eu

log() { echo "[backup $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"; }
morrer() { echo "[backup ERRO] $*" >&2; exit 1; }

: "${DATABASE_URL_BACKUP:?defina no .env (papel cabinet_backup)}"
: "${BACKUP_DESTINO:?defina no .env (ex: R2:cabinet-backups/producao)}"
RETENCAO_DIARIA="${BACKUP_RETENCAO_DIARIA:-7}"
RETENCAO_SEMANAL="${BACKUP_RETENCAO_SEMANAL:-4}"
DIA_SEMANAL="${BACKUP_DIA_SEMANAL:-0}"   # 0 = domingo, como em `date +%w`
TRABALHO="${BACKUP_TRABALHO:-/tmp/cabinet-backup}"
# shellcheck source=comum.sh
. "${BACKUP_COMUM:-/usr/local/lib/cabinet/comum.sh}"

CARIMBO="$(date -u '+%Y%m%dT%H%M%SZ')"
ARQUIVO="cabinet-${CARIMBO}.dump"
LOCAL="${TRABALHO}/${ARQUIVO}"
mkdir -p "$TRABALHO"
# O dump traz os dados de todas as empresas: não pode sobrar em disco na VM.
trap 'rm -f "$LOCAL"' EXIT INT TERM

# --- Guarda 1: a credencial ignora RLS? -------------------------------------
# Primeiro de tudo, porque é a falha que passa despercebida. Sem isto o ciclo
# roda verde e sobe para o R2 um arquivo sem uma única linha.
BYPASS="$(psql "$DATABASE_URL_BACKUP" -tAc \
  "SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")" \
  || morrer 'não consegui conectar com DATABASE_URL_BACKUP'
[ "$BYPASS" = 't' ] || morrer \
  'o papel do backup não tem BYPASSRLS — o dump sairia VAZIO com exit 0. Ver a
   seção "Papel de backup num banco já em pé" do deploy/README.md.'

# --- Guarda 2: o banco tem dados? -------------------------------------------
# Distingue "vazio porque o banco está vazio" de "vazio porque o RLS comeu tudo".
# Este número viaja no log e é o que a restauração confere do outro lado.
LINHAS="$(psql "$DATABASE_URL_BACKUP" -tAc "$SQL_CONTAR_LINHAS" | tr -d ' ')"
[ "${LINHAS:-0}" -gt 0 ] || morrer \
  'o banco somou 0 linhas — recuso subir um arquivo vazio como se fosse backup'
log "banco com ${LINHAS} linhas em tabelas base"

# --- Dump -------------------------------------------------------------------
# -Fc (custom): comprimido, e o único formato que o pg_restore lê seletivamente
# — voltar UMA tabela num desastre parcial não deve exigir voltar o banco todo.
log "gerando ${ARQUIVO}"
pg_dump --format=custom --compress=9 --file="$LOCAL" "$DATABASE_URL_BACKUP" \
  || morrer 'pg_dump falhou'

# --- Guarda 3: o arquivo é um dump legível? ---------------------------------
# `pg_restore --list` lê o índice do arquivo. Pega dump truncado por disco cheio
# ou por processo morto no meio — que também terminam em "arquivo existente".
pg_restore --list "$LOCAL" > /dev/null 2>&1 || morrer 'dump ilegível pelo pg_restore'
TAMANHO="$(wc -c < "$LOCAL" | tr -d ' ')"
log "dump com ${TAMANHO} bytes, índice legível"

# --- Envio para fora da VM --------------------------------------------------
# Fora da VM é o ponto todo: backup no mesmo disco do banco morre junto com ele.
log "enviando para ${BACKUP_DESTINO}/diario/${ARQUIVO}"
rclone copyto "$LOCAL" "${BACKUP_DESTINO}/diario/${ARQUIVO}" || morrer 'envio falhou'

# --- Guarda 4: chegou do outro lado? ----------------------------------------
# `copyto` já confere checksum, mas não prova que o objeto ficou LISTÁVEL com a
# credencial que a restauração vai usar. Este `lsf` prova.
[ -n "$(rclone lsf "${BACKUP_DESTINO}/diario/${ARQUIVO}" 2>/dev/null || true)" ] \
  || morrer 'o objeto não aparece no destino depois do envio'

# --- Cópia semanal ----------------------------------------------------------
# Server-side: `copyto` entre dois caminhos do MESMO remote não baixa nem sobe de
# novo. E é cópia INTEIRA, não ponteiro — semanal apontando para um diário
# sumiria junto com ele na poda do sétimo dia.
if [ "$(date -u '+%w')" = "$DIA_SEMANAL" ]; then
  log "hoje é o dia semanal (%w=${DIA_SEMANAL}): copiando para semanal/"
  rclone copyto "${BACKUP_DESTINO}/diario/${ARQUIVO}" \
                "${BACKUP_DESTINO}/semanal/${ARQUIVO}" || morrer 'cópia semanal falhou'
fi

# --- Retenção ---------------------------------------------------------------
# Por CONTAGEM, não por idade. `--min-age 8d` parece equivalente e não é: depois
# de uma semana de falhas ele apaga o que sobrou e deixa a pasta VAZIA. "Manter
# os N mais recentes" nunca chega a zero enquanto existir um arquivo.
# O nome carrega carimbo ISO em UTC, então ordem alfabética == ordem cronológica.
podar() {
  pasta="$1"; manter="$2"
  total="$(rclone lsf "${BACKUP_DESTINO}/${pasta}/" 2>/dev/null | grep -c '\.dump$' || true)"
  if [ "${total:-0}" -le "$manter" ]; then
    log "${pasta}: ${total:-0} arquivo(s), nada a podar"
    return 0
  fi
  rclone lsf "${BACKUP_DESTINO}/${pasta}/" | grep '\.dump$' | sort \
    | head -n "$((total - manter))" \
    | while read -r velho; do
        log "${pasta}: apagando ${velho}"
        rclone deletefile "${BACKUP_DESTINO}/${pasta}/${velho}" || morrer "falha ao apagar ${velho}"
      done
  log "${pasta}: ${manter} mantido(s) de ${total}"
}
podar diario  "$RETENCAO_DIARIA"
podar semanal "$RETENCAO_SEMANAL"

# --- Marca de vida ----------------------------------------------------------
# Cron que para de rodar não avisa ninguém: some do log e o silêncio parece
# sossego. Este arquivo é o que o healthcheck do serviço `backup-cron` olha —
# passou de BACKUP_IDADE_MAXIMA sem sucesso, o container fica `unhealthy` e
# aparece no `docker compose ps`.
MARCA="${BACKUP_ESTADO:-/var/lib/cabinet}/ultimo-sucesso"
mkdir -p "$(dirname "$MARCA")"
printf '%s %s %s %s\n' "$CARIMBO" "$ARQUIVO" "$LINHAS" "$TAMANHO" > "$MARCA"

log "concluído: ${ARQUIVO} (${LINHAS} linhas, ${TAMANHO} bytes)"
