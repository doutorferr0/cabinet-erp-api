# Imagem de produção. Sem passo de build: Node 24 executa TypeScript por type
# stripping, o mesmo modo do `pnpm start` em dev — uma forma de rodar, não duas.
FROM node:24-slim

ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /app

RUN corepack enable

# O Chromium do motor de impressão (api#163, ADR-014 opção B).
#
# **Vem do apt, e não do `playwright install`.** O download do Playwright traz
# 262 MB de browser MAIS as libs de sistema que ele exige; o pacote da
# distribuição já resolve as duas coisas e é atualizado com o resto da imagem.
# `playwright-core` (a dependência) não baixa browser nenhum — é o ponto dele —,
# e `CHROMIUM_PATH` diz ao motor onde o executável está.
#
# **Esta camada vale também para o serviço `migrate`, que usa a MESMA imagem**, e
# isso é dívida declarada: aplicar SQL não precisa de browser. Separar em dois
# estágios é o próximo passo, e ele só compensa quando alguém medir o custo real
# da imagem — hoje o que existe é a estimativa da ADR §1, que segue sendo
# estimativa.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium \
    && rm -rf /var/lib/apt/lists/*
ENV CHROMIUM_PATH=/usr/bin/chromium

# Camada de dependências separada: mudar src não reinstala node_modules.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# O runtime precisa dos três: código, contrato (fastify-openapi-glue lê no boot)
# e migrações (o serviço `migrate` do compose usa esta MESMA imagem).
COPY src ./src
COPY contracts ./contracts
COPY migrations ./migrations

# O CARIMBO da imagem — quem está no ar.
#
# **Fica aqui embaixo, e o lugar é a decisão.** `ARG`/`ENV` invalidam todas as
# camadas abaixo deles, e o commit muda a cada deploy: colocado lá em cima, todo
# `up -d --build` reinstalaria `node_modules` e reinstalaria o Chromium — minutos
# de build para carimbar duas strings. Depois do último `COPY`, ele só invalida
# o que já ia mudar.
#
# Vem por `ARG` (tempo de build) e não por variável do `.env` da VM (tempo de
# execução) porque a imagem É a versão: variável de runtime responderia o que
# alguém escreveu, não o que está rodando. Quem preenche é `deploy/atualizar.sh`.
#
# O padrão `desconhecido` é resposta legítima: quer dizer "construíram esta
# imagem sem passar pelo script". `/health` devolve isso em vez de mentir.
ARG CABINET_VERSAO=desconhecido
ARG CABINET_COMMIT=desconhecido
ENV CABINET_VERSAO=$CABINET_VERSAO \
    CABINET_COMMIT=$CABINET_COMMIT

USER node
# 3000 é o contrato, e é a única que o `cloudflared` alcança. 9464 é a porta de
# OPERAÇÃO (`/metrics`), publicada só no loopback do host pelo compose — ver
# `src/core/observabilidade/operacao.ts`.
EXPOSE 3000 9464
CMD ["node", "src/main.ts"]
