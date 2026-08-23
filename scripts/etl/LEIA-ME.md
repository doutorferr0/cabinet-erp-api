# `scripts/etl` — o onboarding lê o legado em vez de chutar

O Cabinet substitui o **Softlux**, um Delphi que a Vertz opera desde 2014. Até aqui, todo banco
novo nascia com dado inventado: quatro luminárias em `semear-dev.ts`, cinco papéis de fábrica na
`0031`. Serve para o par local subir. Não serve para o dia em que a operação real entrar.

Este ETL troca o chute por leitura. **Fase 1: o RBAC.**

```
node scripts/etl/onboarding.ts --relatorio        # o que seria feito, e o que falta
node scripts/etl/onboarding.ts > seeds.sql        # o SQL (relatório vai no stderr)
node scripts/etl/onboarding.ts --aplicar          # roda no banco de DATABASE_URL_MIGRACAO
node scripts/etl/autoteste.ts                     # a bateria — sem banco, sem Docker
```

## O que ele produz

Sete papéis, um por grupo do Softlux, com as permissões que o dado diz — não as que pareceriam
razoáveis:

| Papel | Telas com escrita no Softlux | Permissões no Cabinet |
|---|---:|---:|
| Supervisor | 260 | 11 |
| Administração | 241 | 11 |
| Compras | 73 | 7 |
| Automação | 60 | 6 |
| Vendedores | 17 | 5 |
| Vendas SP | 15 | 5 |
| Tecnico | 7 | 3 |

`Vendedores` cai quase exatamente sobre o `operator-sales` que a `0031` inventou — o chute estava
certo. `Compras`, `Automação` e `Tecnico` não caem sobre nenhum dos cinco, e é para esses três que
o ETL existe.

## Os três estágios, e por que são três arquivos

| Arquivo | Estágio | Responsabilidade |
|---|---|---|
| `fonte.ts` | extrair | achar e ler os CSVs; BOM, `;`, o vocabulário de flags |
| `legado.ts` | extrair | as 4 tabelas de RBAC, com a ambiguidade de `id` desarmada |
| `mapa-rbac.ts` | mapear | tela do Softlux → permissão do Cabinet, **como dado** |
| `papeis.ts` | mapear | grupo → papel; colisão de `slug`/nome conferida antes |
| `sql.ts` | carregar | `INSERT ... WHERE NOT EXISTS`, uma transação |
| `onboarding.ts` | — | CLI e relatório |

A fronteira entre eles é onde a próxima fonte entra. Quando o dump de DADOS existir (cliente,
produto, venda), ele vira um `legado-*.ts` e um `mapa-*.ts` novos; `fonte.ts` e `sql.ts` não mudam.

## Sem rede, e isso é desenho

O Softlux vive num SQL Server na rede da loja, com a conta `SA` em texto plano num `.ini` legível
por qualquer usuário do terminal server. Este ETL **não fala com ele**. Um pipeline que consulta o
banco de produção do sistema em uso só roda com a VPN de pé, não roda no CI, e faz cada execução
depender de um banco vivo — três coisas que "repetível" precisa não ser.

A fonte são os CSVs versionados em `cabinet-erp-web/docs/legado/config/`, extraídos uma vez em
2026-08-11. Fonte imóvel é o que faz duas execuções darem o mesmo resultado.

Ache-os com `--fonte <caminho>` ou `CABINET_LEGADO_DIR`. Sem isso, o script procura o repositório
do front ao lado deste — e, quando não acha, diz onde procurou.

## As decisões que o código carrega

**Leitura não vira permissão.** O legado concede cinco ações por tela; `Consultar` e `Imprimir` são
duas delas. No Cabinet, quem tem vínculo lê tudo da empresa — é para isso que `viewer` existe.
Traduzir `Consultar` produziria linhas no banco que a borda nunca consultaria.

**Papel importado nasce `factory`, nunca `system`.** `system` implica `grants_all`, que alcança toda
permissão *futura*. Um grupo de 2014 não herda o que for escrito ano que vem.

**Os cinco `slug` da `0031` são reservados.** SUPERVISOR não vira `owner` por parecido que o alcance
seja: `owner` é papel de sistema e a migração é dona dele. Daí o prefixo `softlux-`.

**O ETL é ADITIVO.** Não reescreve papel existente e não remove permissão que o administrador tenha
concedido pela tela. A fonte é um dump congelado; o banco é onde a operação vive, e quando os dois
divergem quem está certo é o banco. Preço declarado: para TIRAR permissão, alguém tira pela tela.

**`sisopcoes` não tem PK, e a permissão herda a ambiguidade.** Os `id` 284 e 302 apontam para duas
telas cada — no legado, conceder um concede as duas, porque a chave não distingue. A tradução
preserva esse alcance em vez de escolher uma tela (inventaria uma decisão) ou recusar as duas
(tiraria acesso que a pessoa tem hoje). O relatório conta e nomeia os casos.

## O relatório vale tanto quanto o SQL

211 telas com escrita não têm destino no Cabinet: financeiro, fiscal, CNAB, ECF, os 80+ relatórios.
Cada uma sai listada com o caminho de menu inteiro. **Essa lista é o inventário do que falta**,
medido contra o que a operação de fato usa — o mesmo papel que `divergido:` cumpre no cabeçalho das
migrações. Zero ali não seria vitória: seria o mapa tendo parado de medir.

O relatório também cobra o outro lado: `tarefas:editar` e `atividades:editar` não têm fonte no
legado nenhuma. São do Cabinet, não do Softlux.

## O que ele NÃO faz

- **Não cria organização, empresa, colaborador nem vínculo.** Isso é `semear-dev.ts` e
  `semear-producao.ts`, que já existem. Rodar DEPOIS de um deles, nunca no lugar.
- **Não atribui papel a ninguém.** `usuarios_por_grupo.csv` veio VAZIO da extração. Inventar quem
  recebe qual papel seria dar acesso por conta própria.
- **Não traz cliente, produto, venda nem estoque.** Esse dado não está versionado — `docs/legado/`
  tem o catálogo do schema e a configuração, não as linhas de negócio.

## A bateria

`node scripts/etl/autoteste.ts` — 24 casos em `node:test`, sem banco. Roda fora do Vitest porque
`vitest.config.ts` varre `tests/**`, e puxar Testcontainers para exercitar transformação de texto
seria pagar container por nada.

O que ela existe para provar é que as guardas **sabem ficar vermelhas**. `conferirMapa` e `colisoes`
são guardas de presença, e guarda de presença é a que falha calada — se a expressão parar de casar,
não acha nada e sai verde para sempre. Cada uma tem aqui o caso que a faz reprovar. Medido: sabotar
`conferirMapa` derruba 1 caso dos 24, e é o caso certo.

A idempotência foi provada contra Postgres 17 de verdade, com o schema das 57 migrações: três
execuções seguidas, 12 papéis e 65 permissões estáveis; e depois de renomear um papel e conceder uma
permissão extra "pela tela", a quarta execução preservou as duas coisas.
