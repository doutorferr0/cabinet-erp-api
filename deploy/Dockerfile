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

# O CARIMBO — quem está no ar, respondido por `/health` (contrato `web#365`).
#
# O handler já lia `APP_VERSION`/`APP_COMMIT` (api#245); o que faltava era
# alguém as DEFINIR. Sem estas quatro linhas a imagem de produção nasce sem
# carimbo e o `/health` responde `desconhecido` para sempre — a resposta certa
# para uma imagem mal construída, dada por todas.
#
# Fica no FIM de propósito: `ENV` invalida toda camada seguinte, e o carimbo muda
# a cada commit. Aqui em cima ele refaria o `pnpm install` a cada build.
ARG APP_VERSION=desconhecido
ARG APP_COMMIT=desconhecido
ENV APP_VERSION=${APP_VERSION} \
    APP_COMMIT=${APP_COMMIT}

USER node
EXPOSE 3000
CMD ["node", "src/main.ts"]
