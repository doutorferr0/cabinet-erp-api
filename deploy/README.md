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

---

# Backup

`pg_dump` diário para o **Cloudflare R2**, com retenção de **7 diários + 4
semanais**. Dois serviços, o mesmo formato do `migrate` — container que roda e
sai:

| serviço | o que é | quando roda |
| --- | --- | --- |
| `backup` | o trabalho: dump → R2 → poda | sob demanda (`run --rm`), e é o que o cron chama |
| `backup-cron` | só o `crond` | de pé; dispara no horário de `BACKUP_CRON` (03:17 UTC) |

O dump **não fica na VM**: é apagado no `trap` do script assim que sobe. Backup
no mesmo disco do banco morre junto com o banco.

## Antes da primeira subida

1. **Bucket no painel** da Cloudflare → R2 → *Create bucket* (ex.:
   `cabinet-backups`). O backup **não cria bucket**: o token é escopado num só,
   e um token que pode criar bucket pode criar bucket errado.
2. **Token** em R2 → *Manage API Tokens* → *Object Read & Write*, escopado
   **naquele bucket**. Anotar `Access Key ID`, `Secret` e o endpoint
   `https://<account-id>.r2.cloudflarestorage.com`.
3. Preencher no `.env` (todas comentadas no `.env.example`):
   `CABINET_BACKUP_PASSWORD`, `BACKUP_DESTINO`, `R2_ENDPOINT`,
   `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

## Rodar um agora (sem esperar o horário)

```sh
cd /opt/cabinet/deploy
docker compose -f docker-compose.prod.yml run --rm backup
```

## Ver o que existe lá

```sh
docker compose -f docker-compose.prod.yml run --rm backup restaurar.sh --listar
```

## O backup está vivo?

```sh
docker compose -f docker-compose.prod.yml ps backup-cron   # healthy = houve sucesso nas últimas 48h
docker compose -f docker-compose.prod.yml logs backup-cron
```

`backup-cron` fica **`unhealthy` até o primeiro backup terminar** — é o correto:
antes disso ele não provou nada. Passou de `BACKUP_IDADE_MAXIMA` (48h) sem
sucesso, volta a `unhealthy`. Cron que parou de rodar não avisa ninguém; some do
log, e silêncio parece sossego.

---

# RESTAURAR

> Este procedimento foi **executado de ponta a ponta** em 22/08/2026, contra
> containers descartáveis, por `./deploy/provar-restauracao.sh`. O que está
> escrito aqui é o que rodou — não é um plano.

## 1. Ensaiar num banco descartável (faça isto antes de precisar)

```sh
./deploy/provar-restauracao.sh
```

Sobe MinIO (S3 com a mesma API do R2), um Postgres com **as migrations reais**
e duas empresas, roda o **mesmo** `backup.sh` do compose, prova a retenção com 9
execuções, deixa o `crond` disparar sozinho, restaura num Postgres **cru** e
confere que o isolamento voltou funcionando. Nove passos, nenhum atalho.
`PROVA_MANTER=1` deixa os containers de pé para inspeção.

## 2. Restaurar de verdade

O caminho seguro é **restaurar ao lado**, conferir, e só então trocar. Ninguém
devolve um backup por cima do banco vivo sem olhar primeiro.

```sh
cd /opt/cabinet/deploy
set -a; . ./.env; set +a          # para ter POSTGRES_SUPER_PASSWORD à mão

# 2.1 banco vazio ao lado, no mesmo Postgres
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U postgres -c 'CREATE DATABASE cabinet_restauracao'

# 2.2 restaurar o diário mais recente nele
docker compose -f docker-compose.prod.yml run --rm \
  -e DATABASE_URL_RESTAURACAO="postgres://postgres:${POSTGRES_SUPER_PASSWORD}@postgres:5432/cabinet_restauracao" \
  backup restaurar.sh ultimo

# 2.3 conferir com os próprios olhos
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U postgres -d cabinet_restauracao \
  -c 'SELECT code, name FROM tenants' \
  -c 'SELECT count(*) FROM schema_migrations'
```

Em vez de `ultimo`: `semanal` (o semanal mais recente) ou o caminho exato
(`diario/cabinet-20260822T031700Z.dump`), como sai do `--listar`.

O script já confere sozinho, e **falha** se algo não bater: dump legível, linhas
> 0, e **RLS forçado em toda tabela com `tenant_id`**. Passe
`BACKUP_LINHAS_ESPERADAS=<n>` (o número que o log do backup registrou) para
exigir contagem idêntica.

## 3. Promover o banco restaurado

```sh
docker compose -f docker-compose.prod.yml stop api
docker compose -f docker-compose.prod.yml exec postgres psql -U postgres <<'SQL'
  ALTER DATABASE cabinet RENAME TO cabinet_ruim;
  ALTER DATABASE cabinet_restauracao RENAME TO cabinet;
SQL
docker compose -f docker-compose.prod.yml start api
curl -s https://api.cabinetonline.cc/health/db
```

`cabinet_ruim` fica de lado — só apague depois que o sistema estiver de pé e
conferido. `RENAME` exige que ninguém esteja conectado: daí parar a `api` antes.

## Restaurar numa VM NOVA (perda total)

O `restaurar.sh` recria os papéis (`cabinet_owner`, `cabinet_app`,
`cabinet_runtime`, `cabinet_backup`) a partir do `.env` — `pg_dump` de um banco
**não carrega papéis**, que são objetos do cluster. Por isso o `.env` é tão
backup quanto o dump: **sem ele o arquivo volta, e nada consegue logar**. Guarde
os segredos fora da VM.

```sh
git clone https://github.com/doutorferr0/cabinet-erp-api /opt/cabinet
cd /opt/cabinet/deploy
cp .env.example .env     # preencher com os MESMOS segredos de antes
docker compose -f docker-compose.prod.yml up -d postgres
docker compose -f docker-compose.prod.yml run --rm \
  -e DATABASE_URL_RESTAURACAO="postgres://postgres:${POSTGRES_SUPER_PASSWORD}@postgres:5432/cabinet" \
  backup restaurar.sh ultimo
docker compose -f docker-compose.prod.yml up -d --build
```

## Papel de backup num banco já em pé

`preparar-banco.sh` roda **uma vez**, na criação do volume. Num Postgres que já
existia antes desta mudança, o papel não está lá e o backup recusa com
`não tem BYPASSRLS`. Criar à mão:

```sh
docker compose -f docker-compose.prod.yml exec postgres psql -U postgres -d cabinet <<SQL
  CREATE ROLE cabinet_backup LOGIN PASSWORD 'a-senha-do-.env' NOSUPERUSER BYPASSRLS;
  GRANT pg_read_all_data TO cabinet_backup;
SQL
```

---

## Avisos medidos/pendentes

- **`pg_dump` com a credencial errada devolve um dump VAZIO e exit 0.** Medido
  em 22/08/2026, numa tabela com `FORCE ROW LEVEL SECURITY` e duas linhas:
  `cabinet_owner` → 0 linhas; `cabinet_runtime` → 0 linhas; `cabinet_backup`
  (`BYPASSRLS` + `pg_read_all_data`) → 2 linhas. Nos três casos, **exit 0**.
  `FORCE RLS` submete até o dono da tabela, e as políticas comparam com
  `app.current_tenant`, que o `pg_dump` nunca seta. Daí a quarta identidade, e
  daí `backup.sh` conferir `rolbypassrls` antes de gerar qualquer coisa —
  guarda exercitada no passo 5 da prova, onde ela **tem de** reprovar.
- **O dump não é criptografado por nós.** Fica cifrado em repouso no R2 e viaja
  por TLS, mas quem tiver o token lê os dados de todas as empresas. Um
  `--encrypt` do rclone (`crypt`) resolveria, ao custo de mais um segredo cujo
  extravio torna o backup ilegível para sempre. Decisão do dono, não desta zona.
- Restauração exige **superusuário** (troca de dono, RLS, GRANTs). É evento
  manual com um humano olhando; o papel que roda sozinho todo dia só lê.
- `argon2` carrega binário pré-compilado (glibc x64, ok no `node:24-slim`).
  Se o login der erro de binding, adicionar `pnpm.onlyBuiltDependencies`
  com `argon2` no package.json — decisão do dono do lockfile.
- CORS existe desde `feat/cors`: origem em lista fechada e `credentials: true`,
  em `src/core/http/servidor.ts` (`ORIGENS_PERMITIDAS`). O front de produção
  (`https://app.cabinetonline.cc`) já está lá; **outro host entra por PR nessa
  lista, não por variável de ambiente na VM**. O cookie segue `sameSite: 'lax'`
  porque `app.` e `api.` são o mesmo site registrável — front em domínio de
  verdade diferente exigiria `none` + `secure`, e aí é outra decisão.
