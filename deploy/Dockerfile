# Imagem de produção. Sem passo de build: Node 24 executa TypeScript por type
# stripping, o mesmo modo do `pnpm start` em dev — uma forma de rodar, não duas.
FROM node:24-slim

ENV NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /app

RUN corepack enable

# Camada de dependências separada: mudar src não reinstala node_modules.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# O runtime precisa dos três: código, contrato (fastify-openapi-glue lê no boot)
# e migrações (o serviço `migrate` do compose usa esta MESMA imagem).
COPY src ./src
COPY contracts ./contracts
COPY migrations ./migrations

USER node
EXPOSE 3000
CMD ["node", "src/main.ts"]
