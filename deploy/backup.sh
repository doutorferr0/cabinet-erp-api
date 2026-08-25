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
MANIFESTO="${LOCAL}.manifest"
CONTAGEM="${TRABALHO}/contagem-${CARIMBO}.tsv"
FIFO="${TRABALHO}/medicao-${CARIMBO}.fifo"
CONVERSA="${TRABALHO}/medicao-${CARIMBO}.log"
PSQL_PID=''

# O dump traz os dados de todas as empresas: não pode sobrar em disco na VM. O
# manifesto e os arquivos da medição saem junto — o que interessa deles já está
# no destino. E o `kill` fecha a sessão que segura o instantâneo: rodada morta
# no meio não pode deixar transação aberta segurando o vacuum do banco vivo.
limpar() {
  if [ -n "$PSQL_PID" ]; then kill "$PSQL_PID" 2>/dev/null || true; fi
  rm -f "$LOCAL" "$MANIFESTO" "$CONTAGEM" "$FIFO" "$CONVERSA"
}
trap limpar EXIT INT TERM

# --- Guarda 1: a credencial ignora RLS? -------------------------------------
# Primeiro de tudo, porque é a falha que passa despercebida. Sem isto o ciclo
# roda verde e sobe para o R2 um arquivo sem uma única linha.
BYPASS="$(psql "$DATABASE_URL_BACKUP" -tAc \
  "SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")" \
  || morrer 'não consegui conectar com DATABASE_URL_BACKUP'
[ "$BYPASS" = 't' ] || morrer \
  'o papel do backup não tem BYPASSRLS — o dump sairia VAZIO com exit 0. Ver a
   seção "Papel de backup num banco já em pé" do deploy/README.md.'

# --- Guarda 2 + medição: quantas linhas, TABELA A TABELA --------------------
# Distingue "vazio porque o banco está vazio" de "vazio porque o RLS comeu tudo",
# e produz o MANIFESTO que viaja junto com o dump: uma linha por tabela, que é o
# que a restauração confere do outro lado.
#
# Por que por tabela e não o total de antes: um número só diz QUE alguma coisa
# se perdeu. No dia do desastre a pergunta é QUAL — "esperava 84, vieram 71"
# manda abrir 101 tabelas na mão. E soma tem compensação: tabela que perde ao
# lado de tabela que ganha desaparece no total.
#
# ---------------------------------------------------------------------------
# POR QUE A CONTAGEM RODA DENTRO DO MESMO INSTANTÂNEO DO DUMP
#
# `pg_dump` lê o banco num instante congelado. Contar por fora — antes ou
# depois — é olhar OUTRO instante: uma escrita no meio faz dois números
# legítimos discordarem. Com um total só, isso era uma chance de alarme falso
# por noite; por tabela seriam ~100 chances por noite, e guarda que berra à toa
# é guarda que alguém desliga.
#
# `pg_export_snapshot()` fecha o buraco: esta sessão abre a transação, exporta o
# instantâneo, conta LÁ DENTRO, e o `pg_dump` recebe `--snapshot` para ler
# exatamente o mesmo instante. A sessão precisa continuar ABERTA enquanto o dump
# roda (fechar invalida o instantâneo) — daí o fifo, que é como se mantém um
# psql esperando comando sem `sleep` adivinhado.
# ---------------------------------------------------------------------------
INSTANTANEO=sim
rm -f "$FIFO" "$CONTAGEM" "$CONVERSA"
mkfifo "$FIFO" || morrer 'não consegui criar o fifo da medição'
: > "$CONVERSA"

psql "$DATABASE_URL_BACKUP" -X -q -tA -v ON_ERROR_STOP=1 -f "$FIFO" > "$CONVERSA" 2>&1 &
PSQL_PID=$!
# O psql PRIMEIRO, o `exec 9>` depois: abrir um fifo só para escrita espera
# alguém abrir a leitura, e é esse encontro que sincroniza os dois sem `sleep`.
# O descritor 9 fica aberto porque é ele que segura a transação do instantâneo
# de pé; fechá-lo é o que manda EOF ao psql e o faz sair.
#
# A ordem inversa (`exec 9<> "$FIFO"` antes, que não bloqueia no open) foi
# TENTADA em 25/08/2026, para o backup não pendurar caso o psql morresse antes
# de abrir. Medida em fifo isolado e na prova de bancada: com `9<>` o leitor
# NUNCA recebe EOF quando o escritor fecha, e o `wait` fica eterno — a prova
# travou no passo 4, sem log, que é exatamente o sintoma que a mudança queria
# evitar. Fica a ordem que funciona; o psql que trava aqui é o mesmo que a
# guarda 1 acabou de usar com sucesso, dois comandos acima.
exec 9> "$FIFO"
printf 'BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT pg_export_snapshot();\n' >&9
# `\o` manda o resultado da contagem para arquivo, sem se misturar à conversa.
printf '\\o %s\n%s\n\\o\n' "$CONTAGEM" "$SQL_CONTAR_POR_TABELA" >&9
printf "SELECT 'MEDICAO-PRONTA';\n" >&9

# Esperar o sinal em vez de dormir um tempo chutado: contar ~100 tabelas leva o
# que levar, e o limite existe só para a rodada não pendurar o cron para sempre.
ESPERA="${BACKUP_MEDICAO_ESPERA:-900}"
i=0
while [ "$i" -lt "$ESPERA" ]; do
  grep -q '^MEDICAO-PRONTA$' "$CONVERSA" 2>/dev/null && break
  kill -0 "$PSQL_PID" 2>/dev/null || break
  sleep 1
  i=$((i + 1))
done
grep -q '^MEDICAO-PRONTA$' "$CONVERSA" 2>/dev/null || {
  sed 's/^/    /' "$CONVERSA" >&2
  morrer 'a contagem por tabela não terminou — veja a conversa do psql acima'
}

# O id do instantâneo é a primeira linha com cara de id ('00000003-0000001C-1').
SNAP="$(grep -m1 -E '^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$' "$CONVERSA" || true)"
if [ -z "$SNAP" ]; then
  # Não é motivo para não ter backup: um arquivo medido em outro instante é
  # infinitamente melhor que arquivo nenhum. Mas o manifesto diz que foi assim,
  # para quem restaurar saber se uma diferença de 2 linhas é perda ou é a
  # escrita que entrou no meio.
  INSTANTANEO=nao
  log 'AVISO: sem instantâneo exportado — a contagem e o dump são de instantes diferentes'
fi

LINHAS="$(awk -F'\t' '{ s += $2 } END { print s + 0 }' "$CONTAGEM")"
TABELAS="$(grep -c . "$CONTAGEM" || true)"
[ "${LINHAS:-0}" -gt 0 ] || morrer \
  'o banco somou 0 linhas — recuso subir um arquivo vazio como se fosse backup'
log "banco com ${LINHAS} linhas em ${TABELAS} tabelas base (instantâneo: ${INSTANTANEO})"

# --- Dump -------------------------------------------------------------------
# -Fc (custom): comprimido, e o único formato que o pg_restore lê seletivamente
# — voltar UMA tabela num desastre parcial não deve exigir voltar o banco todo.
log "gerando ${ARQUIVO}"
if [ "$INSTANTANEO" = sim ]; then
  pg_dump --format=custom --compress=9 --snapshot="$SNAP" --file="$LOCAL" \
    "$DATABASE_URL_BACKUP" || morrer 'pg_dump falhou'
else
  pg_dump --format=custom --compress=9 --file="$LOCAL" "$DATABASE_URL_BACKUP" \
    || morrer 'pg_dump falhou'
fi

# Instantâneo já consumido: fechar a sessão que o segurava. Transação aberta
# segura o `xmin` do cluster, e com ele o vacuum — não é para atravessar o
# envio, que é a parte demorada.
printf 'COMMIT;\n' >&9
exec 9>&-
wait "$PSQL_PID" || morrer 'a sessão da medição terminou com erro'
PSQL_PID=''

# --- Guarda 3: o arquivo é um dump legível? ---------------------------------
# `pg_restore --list` lê o índice do arquivo. Pega dump truncado por disco cheio
# ou por processo morto no meio — que também terminam em "arquivo existente".
pg_restore --list "$LOCAL" > /dev/null 2>&1 || morrer 'dump ilegível pelo pg_restore'
TAMANHO="$(wc -c < "$LOCAL" | tr -d ' ')"
log "dump com ${TAMANHO} bytes, índice legível"

# --- O manifesto ------------------------------------------------------------
# A medida do backup tem de sobreviver ao MESMO desastre que o backup. A marca
# em /var/lib/cabinet mora no disco da VM: no dia em que a VM se perde — o único
# dia em que alguém precisa saber se o que voltou está inteiro — ela não existe
# mais, e a restauração roda sem nada com que comparar. Por isso a contagem
# viaja para fora junto com o arquivo, no irmão de mesmo nome.
{
  echo '# manifesto de backup do cabinet — v1'
  echo "# arquivo ${ARQUIVO}"
  echo "# instantaneo ${INSTANTANEO}"
  echo "# total ${LINHAS}"
  echo "# tabelas ${TABELAS}"
  echo "# bytes ${TAMANHO}"
  cat "$CONTAGEM"
} > "$MANIFESTO"
log "manifesto com ${TABELAS} tabelas"

# --- Envio para fora da VM --------------------------------------------------
# Fora da VM é o ponto todo: backup no mesmo disco do banco morre junto com ele.
#
# O MANIFESTO SOBE PRIMEIRO, e a ordem é a garantia: se a rodada morrer entre os
# dois envios, o que sobra lá é manifesto sem dump — visível e inofensivo. Na
# ordem inversa sobraria dump sem manifesto, que é dump sem conferência com cara
# de backup pronto.
log "enviando o manifesto para ${BACKUP_DESTINO}/diario/$(manifesto_de "$ARQUIVO")"
rclone copyto "$MANIFESTO" "${BACKUP_DESTINO}/diario/$(manifesto_de "$ARQUIVO")" \
  || morrer 'envio do manifesto falhou'

log "enviando para ${BACKUP_DESTINO}/diario/${ARQUIVO}"
rclone copyto "$LOCAL" "${BACKUP_DESTINO}/diario/${ARQUIVO}" || morrer 'envio falhou'

# --- Guarda 4: chegou do outro lado? ----------------------------------------
# `copyto` já confere checksum, mas não prova que o objeto ficou LISTÁVEL com a
# credencial que a restauração vai usar. Este `lsf` prova. Os DOIS objetos: dump
# sem manifesto volta sem conferência, e é a conferência que faz o backup ser
# backup em vez de arquivo grande.
for objeto in "${ARQUIVO}" "$(manifesto_de "$ARQUIVO")"; do
  [ -n "$(rclone lsf "${BACKUP_DESTINO}/diario/${objeto}" 2>/dev/null || true)" ] \
    || morrer "o objeto ${objeto} não aparece no destino depois do envio"
done

# --- Cópia semanal ----------------------------------------------------------
# Server-side: `copyto` entre dois caminhos do MESMO remote não baixa nem sobe de
# novo. E é cópia INTEIRA, não ponteiro — semanal apontando para um diário
# sumiria junto com ele na poda do sétimo dia.
if [ "$(date -u '+%w')" = "$DIA_SEMANAL" ]; then
  log "hoje é o dia semanal (%w=${DIA_SEMANAL}): copiando para semanal/"
  rclone copyto "${BACKUP_DESTINO}/diario/${ARQUIVO}" \
                "${BACKUP_DESTINO}/semanal/${ARQUIVO}" || morrer 'cópia semanal falhou'
  # O manifesto vai junto pelo mesmo motivo de a cópia ser inteira: o semanal
  # tem de restaurar sozinho quando os sete diários já foram podados.
  rclone copyto "${BACKUP_DESTINO}/diario/$(manifesto_de "$ARQUIVO")" \
                "${BACKUP_DESTINO}/semanal/$(manifesto_de "$ARQUIVO")" \
    || morrer 'cópia semanal do manifesto falhou'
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
        # O manifesto do arquivo podado vai junto — senão a pasta acumula
        # manifesto órfão para sempre. `|| true` porque dump anterior a esta
        # mudança não tem manifesto nenhum, e poda não pode morrer por isso.
        rclone deletefile "${BACKUP_DESTINO}/${pasta}/$(manifesto_de "$velho")" \
          >/dev/null 2>&1 || true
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
