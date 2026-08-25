# Operação — onde olhar quando cair

Este arquivo responde três perguntas, nesta ordem, porque é a ordem em que elas
aparecem de verdade: **está no ar?**, **qual código está no ar?**, **o que
aconteceu com o pedido daquela pessoa?**

Tudo aqui roda dentro da VM, por SSH:

```sh
ssh root@216.238.116.72
cd /opt/cabinet/deploy
```

Todos os `docker compose` abaixo omitem o `-f docker-compose.prod.yml` por
brevidade — ele é obrigatório. Se preferir, `export COMPOSE_FILE=docker-compose.prod.yml`
na sessão.

---

## As quatro fontes, e o que cada uma responde

| fonte | responde | não responde |
| --- | --- | --- |
| `docker compose ps` | qual container está de pé, e há quanto tempo | por que caiu |
| `GET /health` | o processo responde | de qual imagem ele saiu (ainda — ver §2), nem se o banco está bom |
| `GET /health/db` | banco alcançável e schema em dia | se as consultas estão lentas |
| `curl localhost:9464/metrics` | volume, latência, erros, pool, memória | o que houve num pedido |
| `docker compose logs` | o que houve em CADA pedido | o que aconteceu há uma semana (rotaciona) |
| `audit_log` (no banco) | quem mudou o quê, para sempre | duração, erro, contexto |

As duas últimas se encontram pelo `requestId`, que está nas duas. É o ponto
inteiro deste desenho.

---

## 1. "Caiu"

```sh
docker compose ps
```

Leia a coluna `STATUS`. Os casos, e o que cada um quer dizer:

| o que aparece | o que é | primeiro passo |
| --- | --- | --- |
| `api` ausente ou `Exited` | o processo morreu | `docker compose logs --tail 200 api` |
| `api` `Restarting` | está em laço de queda | idem — o erro está nas últimas linhas antes de cada reinício |
| `api` `Up`, mas o site não responde | é o túnel, não a API | `docker compose logs --tail 50 cloudflared` |
| `postgres` `unhealthy` | banco fora | `docker compose logs --tail 100 postgres`; ver disco (§5) |
| `migrate` `Exited (1)` | migração falhou — a `api` nem sobe | `docker compose logs migrate` |
| `backup-cron` `unhealthy` | sem backup com sucesso há 48h | ver o README, seção Backup |
| `prova-cron` `unhealthy` | sem prova de restauração há 48h | idem |

**`api` `Up` e `postgres` `Up` e mesmo assim erro em tudo:** pergunte a prontidão,
não a vida.

```sh
curl -s https://api.cabinetonline.cc/health/db
```

`{"status":"degraded","pendingMigrations":3}` quer dizer que o processo subiu com
o schema atrás do código — o `migrate` não rodou ou falhou. `{"status":"down"}`
quer dizer banco inalcançável.

---

## 2. "Qual código está no ar?"

Esta é a pergunta que precede todas as outras, e ela **não se responde com
`git log`**: o `git log` mede o diretório `/opt/cabinet`, não o processo. Um
`git pull` sem `up -d --build` deixa os dois discordando, e essa discordância é
exatamente o estado em que alguém acha que corrigiu um defeito que continua no ar.

```sh
curl -s localhost:9464/metrics | grep cabinet_build_info
# cabinet_build_info{version="v0.3.1-12-g844b360",commit="844b360aa1cd",node="24.14.0"} 1
```

Compare com o repositório:

```sh
git -C /opt/cabinet rev-parse --short=12 HEAD
```

**Diferentes = o deploy não pegou.** Rode `/opt/cabinet/deploy/atualizar.sh`, que
é o único caminho que carimba a imagem — e que faz essa comparação sozinho, e
**falha** quando ela não bate (ver §6).

`commit="desconhecido"` quer dizer que a imagem foi construída **fora** do
script — alguém rodou `docker compose up -d --build` na mão. A imagem funciona; o
que se perdeu foi a capacidade de saber qual é. Reconstrua pelo script.

A mesma identidade vai em **toda linha de log** (campos `versao` e `commit`), então
um log copiado para um chamado continua dizendo de qual imagem saiu, três deploys
depois:

```sh
docker compose logs --no-log-prefix --tail 1 api | jq -r '.versao, .commit'
```

> **`GET /health` ainda NÃO devolve `version` e `commit`.** O contrato já os
> declara (mergeado no `cabinet-erp-web` pela web#365) e o handler daqui é uma
> linha, mas `contracts/` deste repositório está em outra frente e a
> sincronização vai num PR seguinte. Enquanto isso a resposta está nas duas
> fontes acima — que não passam pelo túnel, ou seja: **hoje esta pergunta só se
> responde de dentro da VM**. Quando o `/health` fechar, ela passa a se responder
> de fora, com um `curl` em `https://api.cabinetonline.cc/health`.

---

## 3. Ler o log de UM pedido

### 3.1 De onde sai o identificador

Toda resposta da API — inclusive 401, 404 e 500 — traz o cabeçalho
**`x-request-id`**. Ele é o nome daquele pedido no log.

```sh
curl -si https://api.cabinetonline.cc/health | grep -i x-request-id
# x-request-id: 8f3c2a1b9d4e0007-GRU
```

Em produção o valor é o **`cf-ray`** da Cloudflare quando ele existe — o mesmo
identificador que aparece nos logs dela, então os dois lados chamam o pedido pelo
mesmo nome. Sem Cloudflare no caminho, é um UUID sorteado aqui.

> **Hoje o operador não vê esse valor na tela.** O cabeçalho já está exposto no
> CORS (`exposedHeaders`), então o JavaScript do front CONSEGUE lê-lo — falta a
> tela mostrá-lo na mensagem de erro. Enquanto isso, o caminho é a aba Network do
> navegador (Response Headers → `x-request-id`). É a única costura deste desenho
> que ainda não fecha sozinha.

### 3.2 Achar aquele pedido

```sh
docker compose logs --no-log-prefix api | jq -c 'select(.reqId=="8f3c2a1b9d4e0007-GRU")'
```

**`--no-log-prefix` é obrigatório.** Sem ele, o `docker compose` prefixa cada
linha com `api-1  | `, o `jq` recebe algo que não é JSON e devolve erro de
parse — que se lê como "não achei nada".

Sem `jq` na máquina, o `grep` resolve:

```sh
docker compose logs --no-log-prefix api | grep 8f3c2a1b9d4e0007-GRU
```

### 3.3 O que a linha diz

Cada pedido concluído produz **uma** linha, assim:

```json
{
  "level": 30,
  "time": "2026-08-25T21:44:02.913Z",
  "pid": 1,
  "hostname": "a1b2c3d4e5f6",
  "servico": "cabinet-api",
  "versao": "v0.3.1-12-g844b360",
  "commit": "844b360aa1cd",
  "reqId": "8f3c2a1b9d4e0007-GRU",
  "operacao": "ListPartners",
  "rota": "/api/partners",
  "metodo": "GET",
  "status": 200,
  "classe": "2xx",
  "duracaoMs": 47.31,
  "empresa": "0f1e2d3c-...",
  "ator": "9a8b7c6d-...",
  "msg": "pedido concluído"
}
```

- **`operacao`** é o `operationId` do contrato — é por ele que se acha a mesma
  coisa no `openapi-v1.json`.
- **`rota`** é o padrão registrado (`/api/partners/:id`), não a URL com o id.
- **`empresa`** e **`ator`** são de que empresa e de qual colaborador era o
  pedido. `null` em rota pública, e isso é a verdade, não falta de dado.
- **`level`**: 30 = info, 40 = warn, 50 = error.

Linhas de erro do mesmo pedido (a do `setErrorHandler`, por exemplo) carregam o
mesmo `reqId` e aparecem na mesma busca.

### 3.4 Do log para a tabela, e da tabela para o log

Toda mutação que persistiu gravou uma linha em `audit_log`, e o `payload` dela
carrega o **mesmo `requestId`**. Então:

**"Achei o pedido no log; o que ele mudou?"**

```sh
docker compose exec postgres psql -U postgres -d cabinet -c "
  SELECT created_at, table_name, action, row_id
  FROM audit_log
  WHERE payload->>'requestId' = '8f3c2a1b9d4e0007-GRU'"
```

**"Alguém alterou este registro; o que aconteceu naquele momento?"** — pegue o
`requestId` do `payload` e volte para o §3.2.

```sh
docker compose exec postgres psql -U postgres -d cabinet -c "
  SELECT created_at, employee_id, payload->>'requestId' AS req
  FROM audit_log
  WHERE row_id = '<uuid-do-registro>' ORDER BY created_at DESC LIMIT 10"
```

A divisão de trabalho entre os dois é deliberada: `audit_log` é **append-only por
GRANT** e guarda para sempre quem mudou o quê; o log é o que aconteceu **em
volta** — duração, erro, o que o mesmo operador fez antes — e é perecível, porque
rotaciona. Um não substitui o outro.

### 3.5 Ligar o detalhe, e desligar depois

`CABINET_LOG_NIVEL=debug` acrescenta uma linha por pedido **recebido** (a de
conclusão sai sempre).

```sh
# no .env do deploy
CABINET_LOG_NIVEL=debug
docker compose up -d api
# ... investigar ...
# voltar o .env para info e repetir o `up -d api`
```

**Desligue depois.** Em `debug` o volume dobra e os 50 MB de rotação (§5) passam a
cobrir metade do tempo — a janela de log encolhe justamente quando você mais
precisa dela.

Nível inválido não derruba nada: o processo avisa em stderr e segue em `info`.

---

## 4. As métricas

```sh
curl -s localhost:9464/metrics
```

A porta **9464 é publicada só no loopback** — de fora da VM ela não existe, e o
`cloudflared` não a conhece. Quem lê é quem já entrou por SSH.

Não há Prometheus nem Grafana; o formato é o do Prometheus porque é texto e
porque, no dia em que houver um raspador, funciona sem reescrever nada.

| métrica | o que diz | quando é notícia |
| --- | --- | --- |
| `cabinet_build_info` | versão e commit no ar | quando não bate com o repositório |
| `cabinet_http_requests_total` | pedidos por método, rota e classe | `5xx` crescendo; `4xx` concentrado numa rota |
| `cabinet_http_request_seconds_total` | tempo acumulado por rota | dividido pelo `requests_total` da mesma série, dá a média |
| `cabinet_http_request_duration_seconds` | distribuição da duração | massa migrando para os baldes de cima |
| `cabinet_http_requests_in_flight` | pedidos que entraram e não saíram | número que **sobe e não volta** = pedido travado |
| `cabinet_incidents_total` | o que não deveria ter acontecido | qualquer valor > 0 |
| `cabinet_db_connections{state="waiting"}` | pedidos na fila por conexão | > 0 de forma sustentada |
| `cabinet_event_loop_delay_seconds` | atraso do laço de eventos | p99 acima de ~0.1 s |
| `cabinet_process_memory_bytes{kind="rss"}` | memória do processo | subindo sem descer, por horas |
| `cabinet_process_uptime_seconds` | há quanto tempo o processo subiu | valor pequeno = reiniciou agora |

### Como ler os casos que importam

**`in_flight` sobe e não volta.** Há pedido preso — quase sempre esperando o
banco. Confira `cabinet_db_connections{state="waiting"}` na mesma leitura: se
também estiver alto, o pool acabou. Se `waiting` for zero e `in_flight` alto, o
pedido está preso em outro lugar (motor de impressão, por exemplo).

**`waiting` > 0 de forma sustentada.** Mais pedido querendo conexão do que
conexão no pool. Isso **não aparece em nenhuma métrica de HTTP** — de fora, o
sintoma é só "ficou lento". Causa comum: uma consulta lenta segurando conexão.

**`event_loop_delay` alto.** O processo está ocupado sem estar caído. Enquanto
ela sobe, **toda** rota fica lenta ao mesmo tempo — e ninguém acha a causa
olhando rota por rota.

> Os percentis são **acumulados desde o boot**, não de uma janela recente: a
> subida do processo entra na conta, e logo depois de um reinício o p50 aparece
> na casa das dezenas de milissegundos só por causa dela (medido: 0,06 s num
> processo recém-subido, sem carga nenhuma). Leia sempre junto com
> `cabinet_process_uptime_seconds` — em processo de poucos minutos, esse número
> ainda é ruído de partida. E, por serem acumulados, eles **descem devagar**:
> um pico de ontem continua puxando o p99 de hoje.

**`uptime` pequeno e você não fez deploy.** O processo reiniciou sozinho. Procure
o motivo nas últimas linhas antes da reinicialização:

```sh
docker compose logs --tail 300 api | grep -i -E '"level":(50|60)'
```

### Os incidentes, um por um

`cabinet_incidents_total{kind=...}` começa em zero e só sobe:

- **`erro_nao_tratado`** — resposta 5xx que o servidor teve de traduzir. **501
  não conta**: operação que está no contrato e ainda não tem handler responde 501
  de propósito, e somá-la faria a taxa de erro nunca zerar.
- **`auditoria_recusada`** — o rastro de auditoria não entrou e **derrubou a
  mutação junto** (o pedido saiu 500 e nada foi gravado). O sintoma que chega ao
  operador é "às vezes dá erro ao salvar", e sem este contador a busca começa
  pelo handler, que é o lugar errado.
- **`colheita_de_sessoes`** — a varredura de sessões vencidas falhou. Uma falha
  isolada some na rolagem do log; o contador mostra que ela vem falhando desde
  ontem. O sintoma no banco (tabela `sessions` só crescendo) chega semanas depois.

Os contadores **zeram quando o processo reinicia** — são do processo, não do
sistema. Cruze sempre com `cabinet_process_uptime_seconds`.

---

## 5. Disco e rotação de log

O driver padrão do Docker é `json-file` **sem limite**: o arquivo cresce até o
disco acabar. Com `restart: unless-stopped` em cima, o modo de falha é o pior
possível — o disco enche, o Postgres para de conseguir escrever, e o que chega é
"o sistema caiu", sem nada no log, porque não há onde escrever log.

O `docker-compose.prod.yml` fixa **10 MB × 5 arquivos por serviço** (âncora
`x-log-rotacionado`), em todos os serviços. É teto de DISCO, não retenção por
tempo: quanto tempo cabe depende do volume.

**Duas armadilhas ao aplicar a rotação numa instalação que já existe:**

1. Mudança em `logging:` só vale para container **recriado**. `docker compose up -d`
   recria os que mudaram; `restart` **não** basta.
2. O arquivo que já cresceu **não encolhe** — ele fica no container antigo e some
   quando ele for removido. Depois do `up -d`, confira (§abaixo) e, se ainda
   houver arquivo grande, é resto de container velho: `docker container prune`.

Conferir:

```sh
df -h /
docker system df
du -sh /var/lib/docker/containers/*/*-json.log | sort -h | tail -5
```

---

## 6. Atualizar produção

```sh
/opt/cabinet/deploy/atualizar.sh
```

Ele faz `git pull --ff-only`, **carimba a imagem** com `version` e `commit`, sobe
com `up -d --build`, e no fim **pergunta ao processo que subiu qual código ele
é e COMPARA com o repositório** — divergiu, ele sai com erro e diz o que achou.
Sem essa conferência, um `up -d` que não trocou o container sai com status 0 e
parece deploy; o defeito só apareceria depois, quando alguém jurasse ter
corrigido o que continua no ar.

`git pull && docker compose up -d --build` na mão funciona, mas produz imagem
**sem carimbo**, e aí a §2 deixa de responder.

O script **não** migra banco (o serviço `migrate` do compose faz, com a
credencial do dono) e **não** semeia nada.

---

## 7. O que este desenho NÃO cobre

Dito de propósito, para ninguém confiar no que não existe:

- **Não há alerta.** Nada avisa ninguém: as métricas e os `unhealthy` do
  `docker compose ps` só falam quando alguém pergunta. Um raspador com regra de
  alerta é o próximo passo natural, e a exposição já está no formato dele.
- **Os contadores são do PROCESSO.** Reiniciou, zeraram. Não existe série
  histórica — não dá para comparar hoje com a semana passada.
- **O log rotaciona.** Incidente de duas semanas atrás não está mais lá. O que
  sobrevive é `audit_log`, e ele guarda o QUE mudou, não o que aconteceu em volta.
- **`detail` de erro do Postgres pode carregar valor de campo.** Uma violação de
  unicidade escreve `Key (document)=(...) already exists` na mensagem, e isso
  entra no log. É mais um motivo para o log ser perecível e para ele nunca ser
  copiado inteiro para fora da VM.
- **`/metrics` vive no MESMO processo da API.** Se o laço de eventos travar de
  vez, a porta 9464 não responde tampouco — e aí a ausência de resposta é, ela
  própria, o diagnóstico (`docker compose ps` e o log passam a ser a fonte).
  Métrica não é ferramenta de processo morto; é de processo doente.
- **O operador ainda não vê o `x-request-id` na tela** — ver o aviso em §3.1.
