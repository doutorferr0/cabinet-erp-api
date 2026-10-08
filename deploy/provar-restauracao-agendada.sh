#!/bin/sh
# A prova de restauração que roda TODO DIA, na VPS, contra o R2 de verdade.
#
# É a irmã de `provar-restauracao.sh`, e a diferença entre as duas é o ponto:
#
#   provar-restauracao.sh          | provar-restauracao-agendada.sh (este)
#   -------------------------------|--------------------------------------
#   bancada de quem desenvolve     | VPS de produção
#   MinIO (S3 de mentira, honesto) | Cloudflare R2 (o bucket real)
#   migrations do repositório      | o dump que o backup de ontem subiu
#   `docker run` a cada passo      | roda DENTRO do container de backup
#   à mão, antes de mudar o backup | por crond, todo dia, sem ninguém pedir
#
# Ela não substitui a de bancada: aquela prova o CICLO (retenção, cron, guarda
# negativa) com containers descartáveis. Esta prova o ARQUIVO — o que está no R2
# neste momento volta, e volta com a fronteira entre empresas no lugar.
#
# Por que este script roda dentro do container e não no host da VPS: o serviço
# do cron não monta o socket do Docker de propósito (container que fala com o
# daemon é root na VM). Então quem prova o backup usa o que já existe na imagem
# — psql, pg_restore e rclone — e nunca precisa mandar em container nenhum.
#
# ---------------------------------------------------------------------------
# AS DUAS PERGUNTAS, E POR QUE SÃO DUAS
#
# 1. O backup ESTÁ SAINDO?  O objeto mais novo em diario/ tem menos de 24h?
#    Backup que parou de rodar não avisa: some do log, e silêncio parece
#    sossego. O healthcheck do `backup-cron` olha uma marca no disco da VM —
#    prova que o script rodou, não que o arquivo chegou. Esta pergunta é feita
#    do outro lado, no R2, que é o único lugar que interessa no dia do desastre.
#
# 2. O backup VOLTA?  O dump mais novo restaura num banco descartável, com as
#    linhas todas e o RLS forçado de volta? Arquivo que nunca voltou não é
#    backup, é despesa de armazenamento. "As linhas todas" é medido TABELA A
#    TABELA, contra o manifesto que subiu junto com o dump — assim o alarme já
#    vem com o nome da tabela em vez de um total que não diz onde doeu.
#
# As duas são medidas na MESMA rodada e as duas alarmam, mas a primeira não
# aborta a segunda: backup velho que ainda restaura é um problema diferente de
# backup velho que também não volta, e quem for acordado precisa saber qual dos
# dois tem na mão.
# ---------------------------------------------------------------------------
#
# Uso, à mão (o cron chama exatamente isto):
#   docker compose -f docker-compose.prod.yml run --rm prova
#
# PROVA_MANTER=1 deixa o banco restaurado de pé para inspeção.
set -eu

log()   { echo "[prova $(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"; }
aviso() { echo "[prova AVISO] $*" >&2; }

# Alarme em voz alta: bloco visível no `docker compose logs`, texto que diz o
# que fazer, e exit != 0 — que é o que faz o cron não escrever a marca de
# sucesso e o healthcheck do serviço virar `unhealthy`.
berrar() {
  echo '' >&2
  echo '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' >&2
  echo '!!  A PROVA DE RESTAURAÇÃO FALHOU — O BACKUP NÃO ESTÁ PROVADO      !!' >&2
  echo '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' >&2
  printf '%s\n' "$@" | sed 's/^/!!  /' >&2
  echo '!!' >&2
  echo '!!  O que fazer, em ordem:' >&2
  echo '!!    docker compose -f docker-compose.prod.yml logs --tail=100 prova-cron' >&2
  echo '!!    docker compose -f docker-compose.prod.yml run --rm backup restaurar.sh --listar' >&2
  echo '!!    docker compose -f docker-compose.prod.yml run --rm backup   # forçar um backup agora' >&2
  echo '!!  E a seção "Provar a restauração todo dia" do deploy/README.md.' >&2
  echo '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!' >&2
  echo '' >&2
  exit 1
}
# Falha estrutural: não dá nem para começar a medir. Berra e sai na hora.
morrer() { berrar "$@"; }

: "${BACKUP_DESTINO:?defina no .env (ex: R2:cabinet-backups/producao)}"
: "${DATABASE_URL_PROVA_ADMIN:?url de SUPERUSUÁRIO no banco de manutenção (ex: .../postgres)}"
: "${DATABASE_URL_PROVA_RESTAURACAO:?url de SUPERUSUÁRIO no banco DESCARTÁVEL da prova}"

# 24h por padrão: o backup é diário, então um ciclo perdido já é notícia. O
# healthcheck do `backup-cron` usa 48h de propósito (duas noites) — ali a
# pergunta é "o serviço morreu?"; aqui é "o arquivo de ontem existe?".
IDADE_MAXIMA="${PROVA_IDADE_MAXIMA:-86400}"
ESTADO="${BACKUP_ESTADO:-/var/lib/cabinet}"
RESTAURAR="${PROVA_RESTAURAR:-/usr/local/bin/restaurar.sh}"

# O nome do banco descartável NÃO é uma variável à parte: ele é lido da própria
# URL de restauração. Duas fontes para o mesmo nome divergiriam em silêncio, e
# a divergência aqui significa criar um banco e restaurar em outro.
BANCO="${DATABASE_URL_PROVA_RESTAURACAO##*/}"
BANCO="${BANCO%%\?*}"
case "$BANCO" in
  ''|cabinet|postgres|template*) morrer "recuso restaurar em '${BANCO}': a prova precisa de um banco DESCARTÁVEL." ;;
esac

# psql do banco de manutenção. Nunca toca no banco vivo — só cria e derruba o
# descartável, e faz as contas de data (que o `date` do BusyBox faria com
# formato ambíguo, e uma conta de idade errada aqui é alarme falso ou, pior,
# silêncio falso).
admin() { psql "$DATABASE_URL_PROVA_ADMIN" -v ON_ERROR_STOP=1 -tAX -c "$1"; }

# WITH (FORCE) derruba as conexões penduradas: sem isso, uma rodada interrompida
# deixa o banco de prova de pé e a rodada seguinte falha ao criá-lo. É o que
# torna este script repetível — rodar duas vezes seguidas dá o mesmo resultado.
derrubar_banco() {
  admin "DROP DATABASE IF EXISTS \"${BANCO}\" WITH (FORCE)" >/dev/null 2>&1 || true
}
limpar() {
  if [ -n "${PROVA_MANTER:-}" ]; then
    aviso "PROVA_MANTER=1: o banco ${BANCO} ficou de pé para inspeção"
  else
    derrubar_banco
  fi
}
trap limpar EXIT INT TERM

ALARMES=''
alarmar() {
  ALARMES="${ALARMES}${ALARMES:+
}$*"
  echo "[prova ALARME] $*" >&2
  return 0   # nunca deixar o `set -e` matar a rodada no meio: alarme ACUMULA,
             # porque quem for acordado precisa da lista inteira, não do primeiro.
}

log "destino: ${BACKUP_DESTINO} · banco de prova: ${BANCO} · idade máxima: ${IDADE_MAXIMA}s"

# --- 1. O backup está saindo? -----------------------------------------------
# O nome carrega carimbo ISO em UTC, então ordem alfabética == ordem
# cronológica. Medir por nome, e não pelo metadado de data do objeto, é
# deliberado: a cópia semanal reescreve o metadado e mentiria sobre a idade.
ULTIMO="$(rclone lsf "${BACKUP_DESTINO}/diario/" 2>/dev/null | grep '\.dump$' | sort | tail -1 || true)"
[ -n "$ULTIMO" ] || morrer \
  "não há NENHUM .dump em ${BACKUP_DESTINO}/diario/ — ou o backup nunca rodou," \
  "ou a credencial do R2 não enxerga o bucket."
log "mais recente no R2: ${ULTIMO}"

CARIMBO="$(echo "$ULTIMO" | sed -n 's/^cabinet-\([0-9]\{8\}T[0-9]\{6\}Z\)\.dump$/\1/p')"
[ -n "$CARIMBO" ] || morrer \
  "o arquivo '${ULTIMO}' não tem o carimbo cabinet-AAAAMMDDTHHMMSSZ.dump." \
  "Sem carimbo no nome não dá para medir idade nem escolher o mais recente."
# AAAAMMDDTHHMMSSZ -> 'AAAA-MM-DD HH:MM:SS+00', que o Postgres lê sem ambiguidade.
QUANDO="$(echo "$CARIMBO" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3 \4:\5:\6+00/')"
IDADE="$(admin "SELECT floor(extract(epoch FROM now() - timestamptz '${QUANDO}'))::bigint")" \
  || morrer "não consegui falar com o Postgres por DATABASE_URL_PROVA_ADMIN."
IDADE="$(echo "$IDADE" | tr -d ' ')"
HORAS="$(( IDADE / 3600 ))"

if [ "$IDADE" -gt "$IDADE_MAXIMA" ]; then
  alarmar "o backup mais recente no R2 tem ${HORAS}h (${IDADE}s), acima do limite de ${IDADE_MAXIMA}s."
  alarmar "o arquivo é ${ULTIMO}: o backup diário parou de chegar no destino."
else
  log "idade: ${IDADE}s (${HORAS}h) — dentro do limite"
fi

# --- 2. O backup volta? -----------------------------------------------------
# Restaura o arquivo MEDIDO acima pelo caminho exato, não por `ultimo`: entre a
# listagem e a restauração o backup diário pode entrar, e aí a prova diria ter
# aprovado um arquivo que não é o que ela mediu.
log "recriando o banco descartável ${BANCO}"
derrubar_banco
admin "CREATE DATABASE \"${BANCO}\"" >/dev/null || morrer "não consegui criar o banco ${BANCO}."

# A marca do último backup guarda a contagem de linhas da ORIGEM. Quando ela é
# do mesmo arquivo que estamos restaurando, vira exigência de contagem
# IDÊNTICA — a diferença entre "voltou alguma coisa" e "voltou tudo".
ESPERADAS=''
if [ -r "${ESTADO}/ultimo-sucesso" ]; then
  MARCA_ARQUIVO="$(awk '{print $2}' "${ESTADO}/ultimo-sucesso")"
  if [ "$MARCA_ARQUIVO" = "$ULTIMO" ]; then
    ESPERADAS="$(awk '{print $3}' "${ESTADO}/ultimo-sucesso")"
    log "a marca local é deste mesmo arquivo: vou exigir ${ESPERADAS} linhas exatas"
  else
    log "a marca local é de ${MARCA_ARQUIVO}, outro arquivo: contagem exata não exigida"
  fi
fi

log "restaurando diario/${ULTIMO} em ${BANCO}"
if SAIDA="$(DATABASE_URL_RESTAURACAO="$DATABASE_URL_PROVA_RESTAURACAO" \
            BACKUP_LINHAS_ESPERADAS="$ESPERADAS" \
            "$RESTAURAR" "diario/${ULTIMO}" 2>&1)"; then
  echo "$SAIDA" | sed 's/^/      /'
  LINHAS="$(echo "$SAIDA" | sed -n 's/.*restaurado: \([0-9]*\) linhas.*/\1/p' | tail -1)"
  log "restauração concluída com ${LINHAS:-?} linhas"
  # Quem confere tabela a tabela é o restaurar.sh, contra o manifesto do próprio
  # arquivo — se as contagens divergissem, o `if` acima já teria caído no else.
  # O que se mede AQUI é se a conferência aconteceu: dump sem manifesto volta
  # sem ela, e um "PROVA OK" sem conferência valeria menos do que parece.
  if echo "$SAIDA" | grep -q 'manifesto conferido'; then
    log "$(echo "$SAIDA" | sed -n 's/.*\(manifesto conferido[^"]*\)/\1/p' | tail -1)"
  else
    # Aviso, não alarme: na primeira rodada depois de estrear o manifesto, o
    # dump mais novo ainda é de antes dele, e acordar alguém por isso seria
    # alarme falso na estreia. Duas rodadas assim, aí sim é notícia — o backup
    # está subindo arquivo sem a medida junto.
    aviso "o dump provado não tinha manifesto: voltou SEM conferência por tabela"
  fi
else
  echo "$SAIDA" | sed 's/^/      /' >&2
  alarmar "a restauração de prova de diario/${ULTIMO} FALHOU (veja o bloco acima)."
  LINHAS=''
fi

# --- 3. E a fronteira entre empresas voltou junto? --------------------------
# O restaurar.sh já reprova tabela com tenant_id sem RLS forçado. Isso mede as
# FLAGS. Aqui a pergunta é se o isolamento FUNCIONA: o papel de runtime, sem o
# GUC de empresa nenhuma, tem de enxergar zero linha. Backup que devolve os
# dados sem devolver a fronteira é vazamento com cara de sucesso.
#
# `SET ROLE` em vez de uma quarta credencial: depois dele o papel corrente é
# cabinet_runtime, e RLS olha o papel corrente. Uma senha a menos no ambiente
# de um serviço que roda sozinho todo dia.
if [ -n "$LINHAS" ]; then
  prova() { psql "$DATABASE_URL_PROVA_RESTAURACAO" -v ON_ERROR_STOP=1 -tAX -c "$1" | tr -d ' '; }
  # A sentinela é a tabela por empresa COM LINHA: RLS numa tabela vazia não
  # distingue "isolou" de "não tem nada para ver".
  SENTINELA="$(prova "
    SELECT nome FROM (
      SELECT c.relname AS nome,
             (xpath('/row/c/text()',
                    query_to_xml(format('SELECT count(*) AS c FROM public.%I', c.relname),
                                 false, true, '')))[1]::text::bigint AS linhas
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND c.relrowsecurity AND c.relforcerowsecurity
        AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0)
    ) t WHERE linhas > 0 ORDER BY linhas DESC, nome LIMIT 1" 2>/dev/null || true)"
  if [ -z "$SENTINELA" ]; then
    aviso 'nenhuma tabela com tenant_id tem linha — o isolamento NÃO foi exercitado nesta rodada'
  else
    SEM_GUC="$(prova "BEGIN; SET ROLE cabinet_runtime; SELECT count(*) FROM public.\"${SENTINELA}\"; COMMIT;" \
      | grep -E '^[0-9]+$' | tail -1)"
    if [ "${SEM_GUC:-x}" = '0' ]; then
      log "isolamento de volta: cabinet_runtime sem GUC vê 0 linhas em ${SENTINELA}"
    else
      alarmar "o RLS NÃO voltou funcionando: cabinet_runtime sem empresa nenhuma viu ${SEM_GUC:-?} linhas em ${SENTINELA}."
    fi
  fi
fi

# --- Veredito ---------------------------------------------------------------
[ -z "$ALARMES" ] || berrar "$ALARMES"

# Marca de vida da PROVA, irmã da marca do backup. É o que o healthcheck do
# serviço `prova-cron` olha: prova que não roda há dias vira `unhealthy` no
# `docker compose ps`, em vez de sumir do log em silêncio.
mkdir -p "$ESTADO"
printf '%s %s %s %s\n' "$(date -u '+%Y%m%dT%H%M%SZ')" "$ULTIMO" "${LINHAS:-0}" "$IDADE" \
  > "${ESTADO}/ultima-prova-ok"

log "PROVA OK — diario/${ULTIMO} (${IDADE}s de idade) volta com ${LINHAS} linhas e o RLS no lugar"
