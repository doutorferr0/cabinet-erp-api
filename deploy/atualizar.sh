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

# A PROVA, e ela é o motivo de o script existir: pergunta ao processo que acabou
# de subir qual código ele é. Se isto imprimir o commit anterior, o `up` não
# trocou o container — e é melhor descobrir agora do que durante um incidente.
#
# O laço espera o servidor subir; sem ele, o `curl` bate antes do `listen` e o
# script termina dizendo que falhou quando só chegou cedo.
echo 'conferindo /health do container que subiu...'
i=0
while [ "$i" -lt 30 ]; do
  if $COMPOSE exec -T api node -e '
      fetch("http://127.0.0.1:3000/health")
        .then((r) => r.json())
        .then((c) => { console.log(JSON.stringify(c)); process.exit(0) })
        .catch(() => process.exit(1))
    '; then
    exit 0
  fi
  i=$((i + 1))
  sleep 2
done

echo 'ATENÇÃO: /health não respondeu em 60s. Ver: docker compose -f docker-compose.prod.yml logs api' >&2
exit 1
