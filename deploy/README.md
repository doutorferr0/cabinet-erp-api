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

## Semear o começo do mundo

Migração cria tabela; ela não cria empresa nem gente. Enquanto este passo não
rodar, a instalação sobe, responde `/health/db` e **ninguém consegue entrar**.

Roda UMA vez (e é idempotente — repetir não duplica nem reescreve). Como o
`migrate`, é serviço de passagem com a credencial do DONO:

```sh
cd /opt/cabinet/deploy

# 1. a senha nasce nesta sessão de shell e não entra em arquivo nenhum. O
#    histórico guarda o comando, não o valor — por isso ela é GERADA aqui, e
#    não digitada
export CABINET_ADMIN_SENHA="$(openssl rand -base64 24)"

# 2. o resto é dado real da empresa, e nada disso tem padrão no código
export CABINET_ORG_CODE=VERTZ
export CABINET_ORG_NOME="Vertz Iluminação"
export CABINET_EMPRESA_CODE=VERTZ
export CABINET_EMPRESA_NOME="Vertz Iluminação Ltda"
export CABINET_EMPRESA_CNPJ=00000000000000       # 14 posições, sem máscara
export CABINET_ADMIN_EMAIL=dono@vertz.com.br
export CABINET_ADMIN_NOME="Nome de quem administra"
export CABINET_AMOSTRA_FAKE=1                    # opcional — ver abaixo

# 3. `-e VAR` SEM `=valor`: o docker herda do ambiente, e a senha não aparece
#    em `ps` nem no histórico do shell
docker compose -f docker-compose.prod.yml run --rm \
  -e CABINET_ORG_CODE -e CABINET_ORG_NOME \
  -e CABINET_EMPRESA_CODE -e CABINET_EMPRESA_NOME -e CABINET_EMPRESA_CNPJ \
  -e CABINET_ADMIN_EMAIL -e CABINET_ADMIN_NOME -e CABINET_ADMIN_SENHA \
  -e CABINET_AMOSTRA_FAKE \
  migrate node src/core/db/semear-producao.ts

echo "$CABINET_ADMIN_SENHA"   # guardar no gerenciador de senhas AGORA
unset CABINET_ADMIN_SENHA
```

Guardar a senha é com você: **o script nunca a imprime**, nem quando acabou de
criar a conta — log de deploy vai para arquivo, para o journald e para a rolagem
do terminal. Perdeu antes de guardar? Apague o colaborador no banco e rode de
novo: **repetir com outra senha NÃO troca a de quem já existe**, de propósito
(variável de ambiente que troca credencial é backdoor com outro nome).

| variável | obrigatória | o que é |
| --- | --- | --- |
| `CABINET_ORG_CODE` / `CABINET_ORG_NOME` | sim | a organização. O passo renomeia o placeholder `PADRAO` que a migração `0003` insere — não cria uma segunda: a borda recusa banco com duas |
| `CABINET_EMPRESA_CODE` / `_NOME` / `_CNPJ` | sim | a empresa real. 1 CNPJ = 1 empresa: o mesmo documento em outro `code` é recusado |
| `CABINET_EMPRESA_FEATURES` | não | recursos contratados, separados por vírgula. Padrão: `suppliers,professionals,employees` |
| `CABINET_ADMIN_EMAIL` / `_NOME` / `_SENHA` | sim | quem entra. Senha com 12+ caracteres, gerada na VM |
| `CABINET_ADMIN_PAPEL` | não | papel no vínculo. Padrão `admin`; recusa em voz alta o que não estiver em `org_roles` |
| `CABINET_ADMIN_TROCAR_SENHA` | não | `1` liga `mustChangePassword`. Padrão desligado: ligado, **toda rota de domínio responde 403** até a troca — e essa senha já nasceu secreta, na VM, na mão de quem vai usá-la |
| `CABINET_AMOSTRA_FAKE` | não | `1` semeia a amostra de demonstração (abaixo) |

Provar (mesmo teste do primeiro login real):

```sh
curl -si -X POST https://api.cabinetonline.cc/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"dono@vertz.com.br","password":"..."}'   # 200 + Set-Cookie
```

### A amostra fake, e como ela sai depois

Com `CABINET_AMOSTRA_FAKE=1`, o passo semeia uma **empresa inteira de mentira**
— orçamento, pedido, CRM, planner, tarefas, atividades e kardex — para as telas
terem o que mostrar antes de existir dado real. **A empresa é a demarcação**, e
nada dela encosta no cadastro real:

| onde | marca |
| --- | --- |
| `tenants.code` | é exatamente `ZZ-DEMO` (o `ZZ-` a manda para o fim da fila: a empresa ativa do primeiro login é a de menor `code`, e a primeira tela do dono não pode ser dado falso) |
| toda tabela com `tenant_id` | pertence a essa empresa — cai junto com ela |
| `products.code` | prefixo `DEMO-` |
| `partners.document` | prefixo `DEMO` (as 14 posições seguem válidas) |
| `partners.legal_name` | prefixo `[DEMO] ` |

Remover, quando o dado real chegar. **Não é `DELETE FROM tenants` e pronto:**
nenhuma FK para `tenants` é `ON DELETE CASCADE` (medido — todas são `NO ACTION`),
então apagar a empresa antes dos filhos responde `violates foreign key constraint
"employee_company_tenant_id_fkey"`. E as tabelas por empresa recortam **o próprio
dono** por `FORCE ROW LEVEL SECURITY`: sem declarar a empresa, os `DELETE` apagam
zero linha e o `COMMIT` passa como se tivesse funcionado.

O bloco abaixo foi rodado de ponta a ponta contra um banco com a amostra E com
cadastro real ao lado (produto, parceiro e lookup do cliente): a amostra saiu
inteira, o real ficou intocado. A ordem espelha `src/core/tenancy/tabelas.ts`, de
folha para raiz.

```sh
docker compose -f docker-compose.prod.yml exec \
  -e PGPASSWORD="$CABINET_OWNER_PASSWORD" postgres \
  psql -U cabinet_owner -d cabinet -v ON_ERROR_STOP=1
```

```sql
BEGIN;
-- Declara a empresa da amostra. Sem isto, o RLS filtra tudo e nada é apagado.
SELECT set_config('app.current_tenant', (SELECT id::text FROM tenants WHERE code = 'ZZ-DEMO'), true);

DELETE FROM audit_log;      DELETE FROM activities;
DELETE FROM plan_items;     DELETE FROM plan_phases;      DELETE FROM projects;
DELETE FROM todos;          DELETE FROM tasks;
DELETE FROM crm_opportunities; DELETE FROM crm_stages;
DELETE FROM crm_pipelines;  DELETE FROM crm_lost_reasons;
DELETE FROM order_items;    DELETE FROM order_environments; DELETE FROM orders;
DELETE FROM quote_items;    DELETE FROM quote_environments; DELETE FROM quotes;
DELETE FROM stock_movements; DELETE FROM stock_balances;  DELETE FROM stock_locations;
DELETE FROM works;
DELETE FROM partner_tenant; DELETE FROM product_tenant;   DELETE FROM employee_company;

DELETE FROM tenants WHERE code = 'ZZ-DEMO';
DELETE FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE code LIKE 'DEMO-%');
DELETE FROM products WHERE code LIKE 'DEMO-%';
DELETE FROM partners  WHERE document LIKE 'DEMO%';
COMMIT;
```

O `BEGIN`/`COMMIT` é o que garante tudo-ou-nada: erro no meio aborta a
transação e o `COMMIT` vira `ROLLBACK`, então não existe meia amostra apagada.
`ON_ERROR_STOP=1` faz o psql parar no primeiro erro em vez de despejar vinte
linhas de `current transaction is aborted` por cima da mensagem que interessa.

`catalog_lookups` fica de fora **de propósito**: marca, fábrica, setor e cargo
são cadastro-mestre real da organização, e semear item de mentira ali sujaria a
tabela que o cliente vai usar. O preço disso aparece na tela: os combos do
formulário de produto abrem **vazios** até alguém cadastrar os primeiros — é
falta de cadastro, não defeito.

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
