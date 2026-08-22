# Deploy de produção — VPS + Cloudflare Tunnel

Arquitetura: `api.cabinetonline.cc` → Cloudflare Tunnel (saída-apenas) →
`cloudflared` → `api:3000`, tudo num único VPS via Docker Compose. Nenhuma
porta pública além de SSH; Postgres inacessível de fora por construção.

## Subir

```sh
git clone https://github.com/doutorferr0/cabinet-erp-api /opt/cabinet
cd /opt/cabinet/deploy
cp .env.example .env    # preencher (openssl rand -hex 32 para cada segredo)
docker compose -f docker-compose.prod.yml up -d --build
```

No painel da Cloudflare, o Public Hostname do tunnel deve apontar para
`http://api:3000` (nome do serviço na rede do compose, não localhost).

## Provar

```sh
docker compose -f docker-compose.prod.yml ps        # migrate: Exited (0)
curl -s https://api.cabinetonline.cc/health/db      # {"status":"ok"...}
```

## Atualizar

```sh
cd /opt/cabinet && git pull
cd deploy && docker compose -f docker-compose.prod.yml up -d --build
```

O serviço `migrate` roda de novo a cada `up` — migração já aplicada é no-op
(conferida por sha256 em `schema_migrations`).

## Avisos medidos/pendentes

- `argon2` carrega binário pré-compilado (glibc x64, ok no `node:24-slim`).
  Se o login der erro de binding, adicionar `pnpm.onlyBuiltDependencies`
  com `argon2` no package.json — decisão do dono do lockfile.
- CORS existe desde `feat/cors`: origem em lista fechada e `credentials: true`,
  em `src/core/http/servidor.ts` (`ORIGENS_PERMITIDAS`). O front de produção
  (`https://app.cabinetonline.cc`) já está lá; **outro host entra por PR nessa
  lista, não por variável de ambiente na VM**. O cookie segue `sameSite: 'lax'`
  porque `app.` e `api.` são o mesmo site registrável — front em domínio de
  verdade diferente exigiria `none` + `secure`, e aí é outra decisão.
- Backup (pg_dump → R2) ainda não configurado — próximo passo desta zona.
