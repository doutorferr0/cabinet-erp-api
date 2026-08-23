#!/bin/sh
# O "cron dentro do compose": monta o crontab a partir do ambiente e entrega o
# processo ao crond. Fica de pé; quem roda e SAI é o backup que ele dispara.
#
# ---------------------------------------------------------------------------
# DUAS ARMADILHAS DO CRON EM CONTAINER, as duas medidas em 22/08/2026
#
# 1. AMBIENTE. O cron do Debian/Vixie roda o job com um ambiente quase vazio, e
#    a receita conhecida é despejar o env num arquivo e dar `source` nele. O
#    `crond` do BusyBox (que é o do Alpine, o desta imagem) NÃO faz isso: ele
#    herda o ambiente do próprio processo. Medido com uma variável do container
#    lida de dentro do job. Por isso não há despejo de env aqui — e por isso
#    trocar a imagem base por uma Debian quebraria o backup em silêncio.
#
# 2. SAÍDA. O crond captura stdout/stderr do job e tenta MANDAR POR E-MAIL. Sem
#    sendmail no container, a saída é descartada: `docker logs` mostraria o
#    crond acordando e nunca o resultado. Daí o redirecionamento explícito para
#    os descritores do PID 1, que é o próprio crond — é o que faz o log do
#    backup aparecer em `docker compose logs backup-cron`.
# ---------------------------------------------------------------------------
set -eu

AGENDA="${BACKUP_CRON:-17 3 * * *}"   # 03:17 UTC. Minuto quebrado de propósito:
                                      # a hora cheia é quando todo mundo agenda.

mkdir -p /etc/crontabs
printf '%s /usr/local/bin/backup.sh >/proc/1/fd/1 2>/proc/1/fd/2\n' "$AGENDA" > /etc/crontabs/root

echo "[agendador] crontab: ${AGENDA} (UTC — o container não tem TZ local por escolha)"
echo '[agendador] o primeiro backup só sai no horário; para um agora:'
echo '[agendador]   docker compose -f docker-compose.prod.yml run --rm backup'

# -f primeiro plano (o container morre com ele, como deve), -l 8 loga o disparo.
exec crond -f -l 8
