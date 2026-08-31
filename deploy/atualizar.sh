#!/bin/sh
# Atualiza a instalação de produção CARIMBANDO a imagem com o commit publicado.
#
# Roda NA VM, como root, de qualquer diretório:
#
#     /opt/cabinet/deploy/atualizar.sh
#
# ## Por que existe, em vez de "git pull && up -d --build" no README
#
# Porque aquele par não carimba, e imagem sem carimbo responde `/health` com
# `commit: desconhecido`. O carimbo tem de sair do repositório NO MOMENTO do
# build e entrar na imagem por `ARG` — é o que faz `/health` medir o processo em
# vez de medir o diretório. Um `git pull` sem `up -d --build` deixa os dois
# discordando, e a discordância é o estado em que alguém acha que corrigiu um
# defeito que continua no ar; com o carimbo, `/health` denuncia isso na hora.
#
# ## O que ele NÃO faz
#
# Não migra banco (o serviço `migrate` do compose faz, com a credencial do dono)
# e não semeia nada. Atualizar é trocar código; o resto é evento próprio.
set -eu

RAIZ=${CABINET_RAIZ:-/opt/cabinet}
COMPOSE="docker compose -f docker-compose.prod.yml"

cd "$RAIZ"

# `--ff-only`: se a VM tiver commit local (alguém editou um arquivo ali dentro),
# é melhor parar e olhar do que criar merge na máquina de produção.
git pull --ff-only

# `--short=12` e não 7: 7 já colidiu em repositórios grandes, e o valor vai para
# dentro de log e de `audit_log`, onde ambiguidade custa caro depois.
CABINET_COMMIT=$(git rev-parse --short=12 HEAD)
# `--always` garante saída mesmo sem nenhuma tag; `--dirty` denuncia árvore suja,
# que numa VM de produção é informação, não detalhe.
CABINET_VERSAO=$(git describe --tags --always --dirty)
export CABINET_COMMIT CABINET_VERSAO

echo "carimbando: versao=$CABINET_VERSAO commit=$CABINET_COMMIT"

cd "$RAIZ/deploy"
$COMPOSE up -d --build

# A PROVA, e ela é o motivo de o script existir: pergunta ao PROCESSO que acabou
# de subir qual código ele é, e COMPARA. Sem isto, `up -d` que não trocou o
# container sai com status 0 e parece deploy — o defeito só aparece depois,
# quando alguém jura ter corrigido o que continua no ar.
#
# A pergunta vai para a porta de OPERAÇÃO (9464, publicada no loopback), e não
# para `/health`: `cabinet_build_info` existe hoje. Os campos `version`/`commit`
# de `/health` dependem de mudança de contrato que ainda não chegou aqui — ver
# OPERACAO.md §2.
#
# O laço espera o servidor subir; sem ele, o `curl` bate antes do `listen` e o
# script diria que falhou quando só chegou cedo.
echo 'conferindo qual commit o processo que subiu está servindo...'
i=0
no_ar=''
while [ "$i" -lt 30 ]; do
  no_ar=$(curl -s --max-time 3 http://127.0.0.1:9464/metrics 2>/dev/null \
    | sed -n 's/.*cabinet_build_info{[^}]*commit="\([^"]*\)".*/\1/p')
  [ -n "$no_ar" ] && break
  i=$((i + 1))
  sleep 2
done

if [ -z "$no_ar" ]; then
  echo 'ATENÇÃO: a porta de operação não respondeu em 60s.' >&2
  echo "  docker compose -f docker-compose.prod.yml logs api" >&2
  exit 1
fi

if [ "$no_ar" != "$CABINET_COMMIT" ]; then
  echo "ATENÇÃO: o processo serve $no_ar, e o repositório está em $CABINET_COMMIT." >&2
  echo '  O `up` NÃO trocou o container. Ver: docker compose ps' >&2
  exit 1
fi

echo "no ar: $CABINET_VERSAO ($no_ar)"
