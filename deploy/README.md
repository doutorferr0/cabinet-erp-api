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

### Remover a amostra, quando o dado real chegar

**Não é `DELETE FROM tenants` e pronto**, e também não é um bloco de SQL colado
aqui. Este parágrafo já carregou esse bloco, e ele apodreceu calado: escrito
quando havia 24 tabelas por empresa, sobreviveu até haver **72** — as 48 novas
sem uma linha de `DELETE`, e nenhuma guarda para dizer isso. Elas ainda não
tinham dado fake só porque o gerador não as semeava; o primeiro `INSERT` novo em
`semear-dev-empresa.ts` teria quebrado a remoção, e o sintoma apareceria na hora
de limpar o banco do cliente.

Quem faz isso agora é `src/core/db/limpar-fake.ts`, e ele **não tem lista de
tabelas**: descobre quem tem `tenant_id` no catálogo do Postgres e ordena pelo
grafo de chaves estrangeiras, filho antes de pai. Tabela por empresa que nasça
amanhã entra sozinha, no lugar certo.

```sh
cd /opt/cabinet/deploy

# 1. INVENTÁRIO — não escreve nada. É o padrão de propósito.
docker compose -f docker-compose.prod.yml run --rm \
  migrate node src/core/db/limpar-fake.ts

# 2. Só depois de conferir o que ele listou:
docker compose -f docker-compose.prod.yml run --rm \
  migrate node src/core/db/limpar-fake.ts --confirmar
```

Sem `--confirmar` ele conta e sai. Não existe variável de ambiente apontando para
"qual empresa limpar": o alvo é o `code` `ZZ-DEMO`, constante no código. Essa
variável seria, no dia errado, o caminho de uma linha para apagar a empresa real.

Tudo numa transação só — erro no meio desfaz tudo, não existe meia amostra
apagada. Rodar de novo depois de limpo é no-op, não erro.

**O que a remoção tem de vigiar, e o Postgres não vigia.** As tabelas por empresa
recortam o próprio dono por `FORCE ROW LEVEL SECURITY`, então um `DELETE` sem a
empresa declarada apaga zero linha e o `COMMIT` passa como se tivesse funcionado
— por isso o script declara a empresa pelo ponto único
(`src/core/tenancy/contexto.ts`). Nenhuma FK para `tenants` cascateia (todas são
`NO ACTION`), o que faz a empresa só cair depois dos filhos.

Mas **os mestres do grupo são outra história**: `partners` e `products` não têm
`tenant_id`, e das chaves estrangeiras que apontam para `partners` — 31 em 25/08,
e o total anda a cada migração — **cinco são `ON DELETE CASCADE`** e é isso que
não muda: entre elas `partner_tenant`, o vínculo do parceiro
com a empresa. Ação referencial **não passa pelo RLS**. Se alguém tiver adotado
um parceiro `DEMO*` numa empresa de verdade, apagá-lo levaria o vínculo dela
junto, sem erro e sem log. O script tem duas guardas para isso, e as duas
desfazem a transação inteira:

1. antes de apagar cada mestre marcado, pergunta quem ainda o referencia — se
   sobrou referência depois de a amostra sair, aquela linha deixou de ser
   amostra, e ele para dizendo o nome de quem a segura;
2. tira um censo das empresas reais no começo e confere no fim: empresa real que
   perca uma linha sequer desfaz tudo. É o que pega a cascata que ninguém previu.

`tests/limpeza-fake.test.ts` exercita as duas contra um banco com a amostra E
cadastro real ao lado, inclusive o caso do parceiro adotado.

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

---

# Backup

`pg_dump` diário para o **Cloudflare R2**, com retenção de **7 diários + 4
semanais**. Dois serviços, o mesmo formato do `migrate` — container que roda e
sai:

| serviço | o que é | quando roda |
| --- | --- | --- |
| `backup` | o trabalho: dump → R2 → poda | sob demanda (`run --rm`), e é o que o cron chama |
| `backup-cron` | só o `crond` | de pé; dispara no horário de `BACKUP_CRON` (03:17 UTC) |
| `prova` | a volta: R2 → banco descartável → confere → derruba | sob demanda, e é o que o cron da prova chama |
| `prova-cron` | só o `crond`, outra agenda | de pé; dispara no horário de `PROVA_CRON` (05:47 UTC) |

O dump **não fica na VM**: é apagado no `trap` do script assim que sobe. Backup
no mesmo disco do banco morre junto com o banco.

## O manifesto — a medida viaja junto com o arquivo

Ao lado de cada dump sobe um irmão de mesmo nome, sufixo `.manifest`: a
**contagem de linhas tabela a tabela** do banco de origem, mais o total, o
número de tabelas e o tamanho.

Este é um manifesto REAL, o da prova de bancada de 25/08/2026 (banco com as 59
migrações e duas empresas semeadas):

```
# manifesto de backup do cabinet — v1
# arquivo cabinet-20260825T212903Z.dump
# instantaneo sim
# total 89
# tabelas 101
# bytes 578716
…
product_tenant	2
…
tenants	2
…
```

Ele existe por dois motivos, e os dois só aparecem no pior dia:

1. **Um total não diz ONDE doeu.** "Esperava 267, vieram 254" manda o operador
   abrir 101 tabelas na mão; `quotes: esperava 42, vieram 29` já é o
   diagnóstico. E soma tem compensação — tabela que perde linha ao lado de
   tabela que ganha some no total.
2. **A marca em `/var/lib/cabinet` morre com a VM.** Era ela que guardava o
   número esperado, e ela mora no disco que o desastre leva. Numa VM nova a
   restauração rodava sem nada com que comparar: exatamente no único dia em que
   a conferência importa. O manifesto está no R2, ao lado do dump.

`# instantaneo sim` quer dizer que a contagem foi feita **dentro do mesmo
instantâneo** que o `pg_dump` leu (`pg_export_snapshot()` + `--snapshot`).
Contar por fora seria olhar outro instante do banco: uma escrita entre a conta e
o dump faria dois números legítimos discordarem — com um total só isso era uma
chance de alarme falso por noite; por tabela seriam ~100. Se o instantâneo não
sair por algum motivo, o backup **continua**, o manifesto sai marcado
`# instantaneo nao`, e quem restaurar é avisado de que uma diferença pequena
pode ser escrita concorrente e não perda.

O manifesto **sobe antes do dump**, de propósito: rodada morta entre os dois
envios deixa manifesto sem dump (visível e inofensivo), nunca dump sem
manifesto — que seria dump sem conferência com cara de backup pronto. A cópia
semanal leva o manifesto junto, e a poda apaga os dois.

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

# Provar a restauração todo dia

> **Backup que nunca foi restaurado não é backup.** O `backup-cron` responde
> "o script rodou", olhando uma marca no disco da VM. Isso não é a mesma
> pergunta que "o arquivo que está no R2 agora volta". O `prova-cron` responde
> essa, todo dia, sem ninguém pedir.

## Agendar (um comando)

```sh
cd /opt/cabinet/deploy && docker compose -f docker-compose.prod.yml up -d --build backup-cron prova-cron
```

É só isso, e pode ser colado quantas vezes quiser: `up -d` é idempotente. Não
precisa mexer no `.env` — tudo que a prova usa tem padrão, e o
`POSTGRES_SUPER_PASSWORD` que ela pede já está lá desde a primeira subida. Num
`up -d` da stack inteira ela sobe junto, como o `backup-cron`.

Os **dois** serviços no mesmo comando de propósito: o `--build` refaz a imagem
`cabinet-backup:prod` (que passou a carregar o script da prova), e os dois
serviços compartilham essa imagem — subir só um deixaria o outro rodando a
imagem anterior até o próximo deploy.

Conferir que pegou:

```sh
docker compose -f docker-compose.prod.yml logs prova-cron   # deve dizer a tarefa e o crontab
docker compose -f docker-compose.prod.yml ps prova-cron     # unhealthy até a 1ª prova passar
```

## O que ela faz, às 05:47 UTC

1. Lista `diario/` no R2 e pega o dump mais recente **pelo carimbo do nome**
   (metadado de data mentiria: a cópia semanal o reescreve).
2. **Idade acima de `PROVA_IDADE_MAXIMA` (24h) → alarme.** Aqui é mais apertado
   que as 48h do `backup-cron` de propósito: aquele pergunta "o serviço morreu?";
   este, "o arquivo de ontem chegou no destino?".
3. Cria o banco **descartável** `cabinet_prova_restauracao`, restaura aquele
   arquivo nele com o mesmo `restaurar.sh` do desastre — que já reprova dump
   ilegível, zero linha e tabela com `tenant_id` sem RLS forçado — e exige
   **contagem idêntica tabela a tabela**, contra o manifesto que subiu junto com
   o dump. Divergência reprova a rodada dizendo o nome da tabela, quanto se
   esperava e quanto veio.
4. Confere que o isolamento **funciona**, não só que as flags voltaram:
   `cabinet_runtime`, sem empresa nenhuma no GUC, tem de ver **zero** linha na
   maior tabela por empresa. Backup que devolve os dados sem devolver a
   fronteira é vazamento com cara de sucesso.
5. **Derruba o banco de prova** (`WITH (FORCE)`, também na entrada — rodada
   interrompida não impede a seguinte).

O banco vivo (`cabinet`) não é tocado em passo nenhum: a prova só cria e derruba
o descartável. O script recusa rodar se a URL apontar para `cabinet` ou
`postgres`.

## Quando ela alarma

Falhou = **exit ≠ 0** + um bloco impossível de não ver no log, com o motivo e o
que fazer. E o `prova-cron` não escreve a marca de sucesso, então passa a
`unhealthy` no `ps` depois de `PROVA_HEALTHCHECK_IDADE` (48h, duas rodadas).

```sh
docker compose -f docker-compose.prod.yml ps prova-cron        # healthy = provou nas últimas 48h
docker compose -f docker-compose.prod.yml logs --tail=100 prova-cron
docker compose -f docker-compose.prod.yml run --rm prova       # rodar uma agora, sem esperar
```

Os dois alarmes são medidos na mesma rodada e **o de idade não aborta o de
restauração**: backup velho que ainda volta é um problema diferente de backup
velho que também não volta, e quem for acordado precisa saber qual dos dois tem
na mão.

## O custo, dito na cara

A prova restaura o banco inteiro ao lado do banco vivo, no mesmo Postgres. Ela
consome, durante a rodada, **o dobro do espaço em disco do banco** e I/O de um
`pg_restore` completo — por isso roda de madrugada, depois do backup. Se o disco
da VM ficar apertado, o que se ajusta é `PROVA_CRON` (dia sim, dia não:
`47 5 */2 * *`), não a existência da prova.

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
confere que o isolamento voltou funcionando. Doze passos, nenhum atalho.
`PROVA_MANTER=1` deixa os containers de pé para inspeção.

O **passo 10** é a guarda do manifesto exercitada pelo avesso: adultera o
manifesto no bucket para pedir uma linha a mais em `product_tenant` e exige que
a restauração **recuse o banco nomeando essa tabela**. Guarda que nunca
reprovou não é guarda, e "confere tabela a tabela" só é verdade depois de ter
reprovado uma vez.

Os dois últimos passos exercitam o **vigia da VPS**
(`provar-restauracao-agendada.sh`, o que o `prova-cron` roda todo dia) contra
esse mesmo bucket: uma vez VERDE, e uma vez **VERMELHO**, com o limite de idade
apertado para 1 segundo. Guarda que nunca reprovou não é guarda — e o alarme de
produção não podia estrear em produção.

As três provas não se substituem:

| | `provar-restauracao.sh` | `provar-restauracao-agendada.sh` | `provar-restauracao-com-a-suite.sh` |
| --- | --- | --- | --- |
| onde | bancada de quem desenvolve | VPS de produção | bancada de quem desenvolve |
| contra | MinIO, migrations do repo | o R2, o dump que o backup subiu | o banco do **par local** |
| como | `docker run` a cada passo | dentro do container de backup | `docker run` + `pnpm test` |
| quando | à mão, antes de mexer no backup | por `crond`, todo dia | à mão, antes de mexer no **schema** |
| prova | o **ciclo** (retenção, cron, guardas) | o **arquivo** que está lá agora | que a **aplicação roda** no que voltou |
| veredicto | asserções SQL | asserções SQL | a bateria inteira |

O vigia roda dentro do container, e não no host, porque o serviço do cron não
monta o socket do Docker de propósito — container que fala com o daemon é root
na VM, e um agendador de backup não precisa disso.

## 1b. Provar com a SUÍTE — o par local vai e volta

```sh
./deploy/provar-restauracao-com-a-suite.sh
```

As duas provas de cima conferem linhas, flags de RLS e recorte por GUC. Nenhuma
das duas pergunta se **a aplicação sobe** contra o banco que voltou, e essa é uma
pergunta diferente: um dump pode preservar cada linha e ainda voltar sem um
`GRANT`, sem um `DEFAULT`, sem um índice único, ou com um papel que ninguém mais
consegue administrar. Contagem nenhuma vê isso. A bateria vê.

O ciclo, em oito passos, todos contra containers descartáveis:

| # | passo | o que prova |
| --- | --- | --- |
| 1 | **origem** — o par local (`:5433`) | que o dump sai do banco em que se desenvolve, não de um seed escrito para o backup passar |
| 2 | **imagem** — `Dockerfile.backup` | que o caminho de volta constrói |
| 3 | **`backup.sh`**, sem modo de teste | as quatro guardas do backup contra dados reais |
| 4 | **destino CRU** — Postgres sem papel e sem schema | o dia do desastre, em que a máquina é nova |
| 5 | **`restaurar.sh`**, sem alteração | que o arquivo volta |
| 6 | **conferência** — tabela a tabela, políticas, isolamento por GUC | que voltou **igual**, e com a fronteira viva |
| 7 | **poda** — os dados de aplicação saem, o schema restaurado fica | o banco no estado que uma migração deixa |
| 8 | **`pnpm test`** contra o banco restaurado | **que a aplicação roda no que voltou** |

Variáveis: `PROVA_ORIGEM=efemera` monta a origem do zero (migrations + `seed:dev`)
quando não se quer depender do banco da máquina · `PROVA_ORIGEM_URL=postgres://…`
aponta para outro banco · `PROVA_SUITE='tests/isolamento.test.ts'` roda só um
pedaço · `PROVA_MANTER=1` deixa containers e imagem de pé.

### Por que o passo 7 existe, e por que a lista dele é derivada

A bateria conta linhas ("esta lista tem 4 itens"), então ela precisa do banco no
estado em que uma **migração** o deixa: sem dado de aplicação, **com** o que as
próprias migrações inserem. O que fica de pé é derivado, nunca escrito à mão:

```
fica = tabela citada em INSERT INTO nas migrations, sem coluna tenant_id
       (+ schema_migrations, que o migrador escreve)
```

O filtro de `tenant_id` não é enfeite: sem ele sobreviveriam `stock_locations` e
`stock_balances` — a `0030` as povoa **para as empresas que já existirem**, e no
par local isso é dado de dev. Uma lista à mão envelheceria na primeira migração
que semeasse tabela nova, e envelheceria **em silêncio**.

Medido em 25/08/2026: depois da poda, o banco restaurado tem exatamente as mesmas
quatro tabelas povoadas de um banco recém-migrado, com as mesmas contagens —
`organizations=1`, `org_roles=5`, `org_role_permissions=17`,
`schema_migrations=59`.

### O que o passo 8 NÃO roda sobre o restore

`subirBancoAte('00NN')` — o punhado de testes que mede o **caminho** da migração,
o upgrade acontecendo por cima de dados que já existiam — continua subindo
`postgres:17-alpine` e migrando do zero, mesmo nesta prova. Não é conveniência:
um banco restaurado tem o schema de **hoje**, e pedir a `0053` a ele devolveria a
`employee_company` com `role_id` onde o cenário daquela versão escreve `role`.
Medido em 25/08/2026 — e o erro (`column "role" does not exist`) não fala de
imagem nenhuma, então vale saber de onde ele vem.

### O custo, dito na cara

Medido em 25/08/2026, **a mesma prova, na mesma máquina, no mesmo dia**:
**11,5 minutos** (692s) com a máquina livre, e **50 minutos** (2979s) com outra
bateria rodando ao lado. Mesmos 74 arquivos, mesmos 1654 casos — o passo 8 é a
bateria inteira, um container por arquivo, e o gargalo é I/O de banco.

O número de cima é o que se deve esperar; o de baixo é o que aparece quando a
máquina está dividida, e ele **muda o resultado, não só o relógio**: sob carga,
`filtros-do-contrato` estoura o próprio timeout de 180s. Vermelho por carga, não
por asserção — e o jeito de separar os dois é reexecutar só aquele arquivo, com a
máquina parada.

De todo modo isto não é comando de rodar antes de cada commit: o lugar dele é
antes de mexer no schema, no `backup.sh` ou no `restaurar.sh`.

### O passo 8 também prova que o próximo deploy não reaplica nada

`migrar()` roda normalmente na subida de cada arquivo de teste. Ele lê
`schema_migrations`, confere os `sha256` e não reaplica coisa nenhuma. Se o dump
tivesse perdido a tabela de versões, a bateria reaplicaria 59 migrações por cima
de um schema que já existe e falharia alto — no passo 8, não no dia do desastre.

### Quando ela falha

| onde | o que significa |
| --- | --- |
| passo 1, `N migrações aplicadas e o repositório tem M` | o par local está atrasado. Dump de banco atrasado passa em **toda** guarda de backup e reprova a suíte vinte minutos depois, parecendo defeito da bateria. Rode `pnpm setup:dev` ou use `PROVA_ORIGEM=efemera` |
| passo 3, `não tem BYPASSRLS` | a guarda do backup funcionando. O banco de dev nasce **sem** o `cabinet_backup`: `scripts/preparar-banco.sql` cria só o dono; quem cria a quarta identidade é `deploy/preparar-banco.sh`, que é de produção. O script cria o papel sozinho no passo 1 |
| passo 6, contagem divergiu | o dump não trouxe tudo. A soma total pode fechar com duas tabelas trocando de tamanho na mesma medida — por isso a conferência é tabela a tabela |
| passo 6, `runtime sem GUC viu N linhas` | os dados voltaram e a fronteira **não**. Não libere esse banco |
| passo 8, bateria vermelha | o banco voltou e a aplicação não roda nele. Foi assim que o `GRANT` do parágrafo abaixo apareceu |

### O que esta prova achou, na primeira vez que rodou

Com as contagens todas certas — 101 tabelas iguais dos dois lados, 316 políticas
de volta, isolamento vivo — a suíte reprovou em `permission denied to alter role`.

`restaurar.sh` recria os papéis como **superusuário**, e no dia a dia quem os cria
é o `cabinet_owner` com `CREATEROLE` (`pnpm db:runtime`). Desde o Postgres 16,
`CREATEROLE` só alcança papel que o próprio papel criou. O banco restaurado ficava
com os dados certos e **sem ninguém capaz de trocar a senha do runtime** — justo no
dia em que ela precisa ser trocada, porque o desastre pode ter sido um vazamento.

O conserto é uma linha no `restaurar.sh`, e ela recusa a herança de propósito:

```sql
GRANT cabinet_app, cabinet_runtime TO cabinet_owner
  WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
```

Poder de **administrar** o papel; nada de vestir o papel. O dono do schema não
ganha privilégio de runtime de brinde, e `SET ROLE cabinet_runtime` continua
recusado para ele.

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
> 0, **RLS forçado em toda tabela com `tenant_id`** e — baixando o `.manifest`
do próprio arquivo — **a contagem de cada tabela**. Não é preciso passar número
nenhum: a medida veio junto com o dump. Se a conferência não puder acontecer
(arquivo anterior ao manifesto), ele restaura assim mesmo e **diz em voz alta**
que voltou sem ela.

`BACKUP_LINHAS_ESPERADAS=<n>` continua funcionando e agora é redundante — é o
total, e o manifesto confere mais que ele.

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

É aqui que o manifesto paga o que custa: a VM velha levou a marca de
`/var/lib/cabinet` junto, e mesmo assim a restauração confere tabela a tabela —
a medida está no R2, ao lado do dump. Confira no log a linha
`manifesto conferido: N tabelas com a MESMA contagem dos dois lados` **antes**
de subir a `api`. Ela ausente quer dizer que o banco voltou sem conferência.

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

- **O manifesto por tabela foi provado de ponta a ponta em 25/08/2026**, por
  `./deploy/provar-restauracao.sh` (**12/12 verde**): o `backup.sh` mediu o banco
  de bancada **dentro do instantâneo do dump** (`89 linhas em 101 tabelas base
  (instantâneo: sim)`), subiu o `.manifest` antes do dump, a poda das 9 execuções
  deixou `diario/` com **7 dumps + 7 manifestos** e `semanal/` com **4 + 4**, e o
  `restaurar.sh` fechou num Postgres CRU com `manifesto conferido: 101 tabelas
  com a MESMA contagem dos dois lados`. No **passo 10**, com o manifesto
  adulterado no bucket para pedir uma linha a mais, ele **recusou o banco
  nomeando `product_tenant`** — a guarda já reprovou uma vez, que é o que a
  torna guarda.
- **`exec 9<> fifo` pendura o backup, e foi medido.** A contagem no instantâneo
  precisa de um psql com a transação aberta, alimentado por fifo. Abrir o fifo
  só para escrita (`9>`) espera um leitor, e a tentativa de evitar essa espera
  com `9<>` (que não bloqueia) foi feita em 25/08/2026: com ela o leitor **nunca
  recebe EOF** quando o escritor fecha, e o `wait` fica eterno — a prova travou
  no passo 4 sem imprimir nada, que é justamente o sintoma que a mudança queria
  evitar. Medido também em fifo isolado, fora do backup. Ficou a ordem que
  funciona: psql primeiro, `exec 9>` depois.
- **`echo "$X" | grep -q` sob `pipefail` reprova asserção que PASSOU.** O
  `grep -q` sai no primeiro casamento, quem escreve leva SIGPIPE e o `pipefail`
  propaga a falha. É corrida, então passa quase sempre: em 25/08/2026 o passo 5
  reprovou com "recusou, mas por outro motivo" imprimindo, na mesma linha, o
  motivo certo. As 14 asserções das provas de bancada passaram a usar
  `grep -q PADRÃO <<<"$X"`, que não tem cano.
- **O caminho `# instantaneo nao` do manifesto NÃO foi exercitado.** Ele existe
  para o backup continuar existindo se `pg_export_snapshot()` falhar — arquivo
  medido em outro instante é melhor que arquivo nenhum. Nenhuma prova o força
  hoje; o que está medido é o caminho `sim`.
- **A prova agendada foi executada de ponta a ponta em 23/08/2026**, nos passos
  10 e 11 de `./deploy/provar-restauracao.sh` (11/11 verde): o vigia aprovou um
  dump recém-subido exigindo as **84 linhas exatas** da marca do backup,
  exercitou o isolamento (`cabinet_runtime` sem GUC viu **0** linhas em
  `product_tenant`), derrubou o banco descartável, e — com o limite de idade em
  1 segundo — **berrou e saiu ≠ 0** sem abortar a restauração. O que está
  escrito na seção "Provar a restauração todo dia" é o que rodou.
- **O backup foi provado com a APLICAÇÃO em 25/08/2026**, por
  `./deploy/provar-restauracao-com-a-suite.sh`: o banco do par local (59
  migrações + `seed:dev`, **267 linhas**) saiu pelo `backup.sh`, voltou pelo
  `restaurar.sh` num Postgres cru, conferiu **101 tabelas com a mesma contagem**
  dos dois lados e **316 políticas** de RLS de volta, e a bateria inteira
  (**74 arquivos, 1654 casos**) rodou verde por cima do banco restaurado, em
  11,5 minutos. Foi essa bateria — não uma contagem — que
  achou o `permission denied to alter role`: o restore deixava o banco sem
  ninguém capaz de trocar a senha do runtime. Ver "1b. Provar com a SUÍTE".
- **O papel corrente é que manda no RLS, e `SET ROLE` basta.** A prova agendada
  não carrega uma quarta credencial: entra como superusuário e faz
  `SET ROLE cabinet_runtime`. Medido em 23/08/2026 — depois do `SET ROLE` as
  políticas passam a valer (0 linhas sem GUC), porque o bypass é atributo do
  papel CORRENTE, não do papel da sessão. Uma senha a menos no ambiente de um
  serviço que roda sozinho todo dia.
- **A prova agendada custa o dobro do disco do banco, durante a rodada.** Ela
  restaura o banco inteiro ao lado do vivo, no mesmo Postgres. Por isso roda
  05:47 UTC, depois do backup. Disco apertado se resolve espaçando `PROVA_CRON`,
  não desligando a prova.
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
