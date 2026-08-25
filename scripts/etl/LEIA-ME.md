# `scripts/etl` — o onboarding lê o legado em vez de chutar

O Cabinet substitui o **Softlux**, um Delphi que a Vertz opera desde 2014. Até aqui, todo banco
novo nascia com dado inventado: quatro luminárias em `semear-dev.ts`, cinco papéis de fábrica na
`0031`. Serve para o par local subir. Não serve para o dia em que a operação real entrar.

Este ETL troca o chute por leitura. São três fases, e elas leem fontes
diferentes por uma razão que não é de organização: as fases 1 e 3 leem
CONFIGURAÇÃO, que é versionada; a fase 2 lê NEGÓCIO, que não pode ser.

**Fase 1 — o RBAC.** Grupos e permissões, de `docs/legado/config/`.

```
node scripts/etl/onboarding.ts --relatorio        # o que seria feito, e o que falta
node scripts/etl/onboarding.ts > seeds.sql        # o SQL (relatório vai no stderr)
node scripts/etl/onboarding.ts --aplicar          # roda no banco de DATABASE_URL_MIGRACAO
node scripts/etl/autoteste.ts                     # a bateria — sem banco, sem Docker
```

**Fase 2 — o cadastro de CLIENTE.** 9.322 linhas de gente real, de um dump que o
usuário exporta e que **não entra em repositório nenhum**.

```
node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ --relatorio
node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ > clientes.sql
node scripts/etl/negocio.ts --dump clientes.csv --empresa VERTZ --aplicar
node scripts/etl/autoteste-negocio.ts             # a bateria da fase 2
```

**Fase 3 — os PREÇOS.** Os 385 perfis de custo e os 376 índices de venda, de
`docs/legado/config/` — versionados, como os do RBAC.

```
node scripts/etl/precos.ts --empresa VERTZ --relatorio
node scripts/etl/precos.ts --empresa VERTZ > precos.sql
node scripts/etl/precos.ts --empresa VERTZ --aplicar
npx vitest run tests/etl-precos.test.ts           # a bateria da fase 3 — no CI, ver abaixo
```

`cost_profiles` e `price_indexes` nasceram na `0082` e ganharam rotas nas #187/#189.
**Nenhum semeador as tocava**: o banco de produção subia com as duas vazias, e a tela
de preço de um ERP de iluminação sem índice de fornecedor não calcula nada.

## A fase 3 em três números, e o que cada um diz

| | na fonte | carregado | por quê |
|---|---:|---:|---|
| perfis de custo | 385 | **384** | o `Cus_codigo` 0 do fornecedor 26 não tem `Cus_Nome`, e o nome é metade da chave única |
| índices de venda | 376 | **132** | 84 fornecedores têm mais de um índice; nenhum deles recebe (abaixo) |
| colunas de `Custo` | 40 | **17** | as outras 23 são o ICMS de saída e o que depende dele — decisão do contador (#113) |

**Os 244 índices que ficam de fora são o achado, não a perda.** A fonte tem 376
índices para 216 `for_codigo`: ILUMINAR tem quatro tabelas (normal, especial,
"preço 2", slot/gap), BLUMENOX três, OSRAM três. O contrato diz o contrário —
`PriceIndexDto.supplierId`: "**Um índice por fornecedor por empresa**" — e a `0082`
o grava em `uq_price_indexes_supplier`. Contrato e schema concordam entre si e os
dois divergem do legado, o que faz disto uma decisão de MODELO: escolher qual das
quatro tabelas da ILUMINAR é "a" tabela mudaria o preço de venda de todo item
daquele fornecedor. O relatório nomeia os 84 com as tabelas de cada um — é o
inventário de que a decisão precisa, e ela entra por PR no `cabinet-erp-web`.

## O fornecedor é procurado, nunca criado

`cost_profiles.supplier_id` é `NOT NULL`, e **o cadastro de `Fornecedores` do
Softlux não está em `config/`**. O que está lá são as condições comerciais, e o
nome que elas carregam (`Cus_Nome` = "BLUMENOX NADIR", `Ipr_descricao` =
"BLUMENOX  IMPOSTO AP", truncado em 20 no legado) é o nome da NEGOCIAÇÃO, não o da
pessoa jurídica. Criar `partners` a partir dele encheria o cadastro real de razões
sociais que ninguém digitou.

Então a carga procura por `partner_tenant.code`, e o perfil cujo fornecedor não
está no banco **grava zero linhas, sem erro** — é o `--aplicar` que conta e nomeia
cada código que faltou. Duas defesas contra o pior caso: `partners.is_supplier` no
`JOIN` e `(SELECT count(*) FROM alvo) = 1` no `WHERE`, porque `partner_tenant.code`
**não é único** e no Softlux os códigos são por tabela — o cliente 26 e o fornecedor
26 são pessoas diferentes. Empate não escolhe: grava zero e sai nomeado.
`--prefixo-fornecedor FOR-` procura `FOR-26` em vez de `26`, para quem carregar os
fornecedores sob outra convenção.

## A escala não passa por float, e isso foi medido

O percentual é inteiro com 4 casas (`97 500` = 9,75%) e a fonte escreve `9,7500`.
`parseFloat(v) * 10000` diverge do inteiro exato em **178 dos 2.128 valores
decimais distintos** dos dois CSVs — `21,7400` vira `217399.99999999997`, e todo
truncamento perde um. `Math.round` salvaria os 178 hoje, o que é pior do que não
salvar: faria a conversão por texto parecer desnecessária até o dia em que a
diferença passasse de meio. A conversão aqui é aritmética de string.

## A bateria da fase 3 mora no vitest, ao contrário das outras duas

`autoteste.ts` e `autoteste-negocio.ts` **não rodam no CI** — o job `testes` chama
`pnpm test`, que é vitest, e nenhum workflow invoca aqueles dois arquivos. Guarda
que ninguém executa envelhece verde. `tests/etl-precos.test.ts` prova o mapa contra
o próprio `openapi-v1.json` (se o front renomear a coluna citada, fica vermelho
nomeando o campo), a escala, as recusas, e a carga contra Postgres de verdade —
que é onde o `FORCE ROW LEVEL SECURITY` e a ausência de `UNIQUE` em
`partner_tenant.code` decidem o resultado.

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

A fronteira entre eles é onde a próxima fonte entra, e a fase 2 entrou por ali: `legado-clientes.ts`
e `mapa-clientes.ts` são arquivos NOVOS, e `mapa-rbac.ts`, `papeis.ts` e `onboarding.ts` não foram
tocados.

| Arquivo | Estágio | Responsabilidade |
|---|---|---|
| `legado-clientes.ts` | extrair | ler o dump de negócio, que vive FORA da árvore |
| `mapa-clientes.ts` | mapear | coluna do `Clientes` → coluna de `partners`, **como dado** |
| `sql-clientes.ts` | carregar | o `INSERT` do parceiro + o vínculo com a empresa |
| `negocio.ts` | — | CLI, relatório e a conferência de depois de aplicar |
| `amostra/consulta-clientes.sql` | — | **a definição do formato**: a consulta que produz o dump |
| `amostra/clientes.csv` | — | 9 linhas FABRICADAS, com as armadilhas e ninguém real dentro |

`fonte.ts` e `sql.ts` não mudaram — a promessa acima foi cumprida na letra, com uma exceção
declarada: `legado-clientes.ts` lê CSV por conta própria em vez de chamar `lerCsv`, porque
`lerCsv` resolve o caminho como `<base>/config/<nome>` e o dump de negócio não pode morar ali.
De `sql.ts` a fase 2 reaproveita `texto()`, por importação.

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
- **Não traz cliente, produto, venda nem estoque.** Cliente é a FASE 2, mais abaixo, e ela lê outra
  fonte: esse dado não está versionado — `docs/legado/` tem o catálogo do schema e a configuração,
  não as linhas de negócio.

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

---

# Fase 2 — o dump de NEGÓCIO (clientes)

O site real está vazio. Papel e permissão fazem o Cabinet ter DONO; o que o faz
ter USO é o cadastro: 9.322 clientes que a Vertz opera desde 2014.

## O dump de negócio não é versionado, e isso não é descuido

`docs/legado/` guarda catálogo de schema e configuração — desenho do sistema.
Cliente é outra coisa: nome, CPF, endereço, telefone, data de nascimento e o nome
do cônjuge de gente real. Isso não entra em repositório, nem privado: um `git
clone` espalha para toda máquina que já teve acesso, e `git` não esquece.

Então o dump **vive fora da árvore**, chega por `--dump <arquivo.csv>` (ou
`CABINET_DUMP_NEGOCIO`), e não há descoberta automática — o RBAC pode procurar o
vizinho de disco porque a fonte dele só existe num lugar; um arquivo com dado
pessoal não se adivinha.

O que o repositório guarda são duas coisas que descrevem o formato sem conter
ninguém: a **consulta** que produz o dump e uma **amostra fabricada** de 9 linhas.

## Como o usuário fornece o dump

1. Abra `scripts/etl/amostra/consulta-clientes.sql` no SQL Server Management
   Studio, conectado a `bdprincipal`. As 97 colunas do `Clientes` estão lá, na
   ordem, com `Cli_OBS` já embrulhada no `REPLACE` que ela exige.
2. `Query > Results To > Results to File`, e nas opções de resultado:

   | opção | valor |
   |---|---|
   | Output format | Custom delimiter |
   | Custom delimiter | `;` — a vírgula é o separador DECIMAL do dado brasileiro |
   | Text qualifier | nenhum — o dialeto não tem citação |
   | Include column headers | sim |
   | Encoding | UTF-8 |

3. Execute e salve como `clientes.csv`, **fora do repositório**.
4. `node scripts/etl/negocio.ts --dump /caminho/clientes.csv --empresa VERTZ --relatorio`

O `--relatorio` não escreve nada em lugar nenhum. Leia-o ANTES do `--aplicar`: é
ali que aparecem as linhas rejeitadas, os documentos repetidos e os valores que
não couberam.

### As 97 colunas saem TODAS, inclusive as que o Cabinet não guarda

De propósito. O relatório conta e nomeia cada coluna sem destino, e essa lista é
o inventário do cadastro de cliente que ainda falta construir — o mesmo papel que
as 211 telas sem destino cumprem na fase 1. Exportar só o que o mapa consome
faria o inventário medir zero, e zero ali não é vitória: é o mapa tendo parado
de medir.

### O `REPLACE` do `Cli_OBS` é parte do formato, não zelo

`Cli_OBS` é `ntext`: caixa de texto livre que juntou, em dez anos, ponto-e-vírgula
e quebra de linha. O dialeto não tem escape, então o `REPLACE` troca CR/LF por
espaço e `;` por vírgula **na origem** — o único lugar onde ainda se sabe onde o
valor terminava.

Esquecê-lo não passa em silêncio, e as duas falhas foram desenhadas para isso:
`;` a mais faz a contagem de campos recusar a linha nomeando o `Cli_Codigo`;
quebra de linha faz a cauda cair na guarda de forma do `Cli_Codigo` — sem ela, a
cauda entraria como um cliente com pedaço de observação no lugar do nome, e a
metade de cima entraria com as colunas finais em branco.

## Onde cada coisa vai parar

A âncora é `Cli_Codigo`, e ela mora no **vínculo** (`partner_tenant.code`), não no
parceiro: `partners` é do ORG e tem `document` único; o código é da EMPRESA. É por
isso que este ETL não precisa de coluna `legacy_id` nenhuma — a chave natural já
tem lugar no schema.

O mapa completo está em `mapa-clientes.ts`, como DADO. Três decisões merecem
destaque, porque um leitor razoável esperaria o contrário:

**O tipo de pessoa NÃO é inferido do documento.** Dá para adivinhar (11 dígitos
CPF, 14 CNPJ) e o contrato proíbe em voz alta: desde 31/07/2026 o CNPJ é
ALFANUMÉRICO, e regra que lê formato de documento envelhece junto com a Receita.
`Cli_tp_pessoa` decide; quando ele e o documento discordam, a divergência é
CONTADA no relatório — que é o lugar de uma suspeita — e vale o campo.

**`Cli_IE_RG` é uma coluna do legado para dois campos do Cabinet.** É o campo que
o formulário Delphi troca de rótulo conforme o radio. Pessoa jurídica →
`state_registration`; física → `identity_document`; sem tipo → `state_registration`
(a leitura literal do contrato) e o caso é contado. Gravar o RG de uma pessoa
física num campo rotulado "Inscrição Estadual" seria mostrar dado errado com cara
de dado certo.

**Nada é truncado.** Instagram e Facebook do legado têm 200 caracteres e cabem
120; a agência tem 25 e cabem 20. O valor que não cabe **não entra**, e sai
nomeado no relatório com o `Cli_Codigo`. Meia conta bancária é pior que conta
nenhuma: parece uma conta.

Cuidado ao conferir larguras: o `max_length` de `docs/legado/schema/*-colunas.csv`
conta BYTES, e `nvarchar` gasta dois por caractere. `Cli_celular` aparece como 44
e guarda 22 — a primeira versão desta amostra trazia um telefone de 42 caracteres
para exercitar o teto, e a origem não consegue produzir um. Quem tem a largura em
caracteres é `docs/legado/dbml/`.

## Idempotência, e as duas portas de procura

Como na fase 1: `WHERE NOT EXISTS`, nunca `ON CONFLICT`. O que muda é que a
procura tem DUAS portas, e a ordem entre elas é uma decisão:

1. **O vínculo** — `partner_tenant` com este `code` nesta empresa. É a âncora
   própria da carga.
2. **O documento** — `partners` com este CPF/CNPJ. `uq_partners_document` diz que
   documento é identidade no ORG, então o parceiro pode já existir por outro
   caminho: cadastrado pela tela, ou trazido como FORNECEDOR. Inserir um segundo
   pararia a carga inteira num erro de chave.

O vínculo vence, por ser o mais específico.

**A empresa precisa estar declarada na conexão.** `partner_tenant` tem `FORCE ROW
LEVEL SECURITY` (migração 0002) — a política vale até para o dono do schema, que é
quem roda isto. Sem a empresa declarada, o `SELECT` de dentro do `NOT EXISTS` não
enxergaria o que já entrou: a segunda execução acharia que nada entrou e morreria
na chave primária. Por isso o arquivo abre resolvendo `--empresa` para uuid e
chamando `set_config`. Ele lê o parâmetro na forma ESTRITA
(`current_setting('app.current_tenant')`, sem o segundo argumento), que aborta em
vez de devolver NULL: a política precisa recusar em silêncio, uma carga de
instalação precisa do contrário. O uuid nunca é escrito no `.sql`: gravá-lo tornaria o
arquivo válido só naquele banco, e rodá-lo noutro carregaria 9 mil clientes para
a empresa errada — sem dar erro, que é o pior jeito.

### O único `UPDATE`, e o que ele não faz

Há exatamente um, e ele é MONOTÔNICO: `UPDATE partners SET is_customer = true ...
AND NOT is_customer`. Ele existe porque um parceiro reaproveitado pelo documento
pode já existir com OUTRO papel — a Iluminatti é fornecedora no Cabinet e cliente
no Softlux, mesmo CNPJ. Sem ele o cliente entra e não aparece na lista de
clientes, que é o mesmo que não ter entrado. Medido contra Postgres real com o
banco semeado: 2 dos 8 da amostra caem nesse caso.

Nenhuma outra coluna é tocada. Nome, e-mail, endereço e `active` o operador pode
ter corrigido pela tela, e ali quem está certo é o banco. `autoteste-negocio.ts`
prende a forma exata desse `UPDATE` para que ninguém o alargue depois.

### `cli_situacao` é o `Ativo` do VÍNCULO

`partners.active` e `partner_tenant.active` não são o mesmo campo, e a migração
0004 diz por quê: um é o `registrationActive` do grupo, o outro é "o `Ativo` que o
operador vê na listagem" — colapsá-los faria desativar o parceiro numa empresa
apagá-lo da outra. `cli_situacao` é o estado do cliente NAQUELA loja, então vai
para o vínculo; `partners.active` fica no `DEFAULT true` e não é escrito.

A primeira versão escrevia em `partners.active` e errava duas vezes na mesma
linha: o cliente inativo no Softlux aparecia ATIVO na listagem (o vínculo nascia
com o DEFAULT) e ficava desativado na organização inteira.

### Cadastro ABSORVIDO por parceiro que já existe, e o `--aplicar` avisa

Quando o parceiro é reaproveitado pelo documento, o cadastro que veio no dump é
descartado inteiro — nome, endereço, telefone, IE. É o aditivo funcionando (quem
está no banco vence), mas é um cadastro que o operador acha que importou e não
importou. A conferência compara o nome que ficou com o nome que veio e nomeia
cada caso; se o documento estiver certo, são a mesma pessoa, e se não estiver, um
dos dois cadastros está errado.

### O código do legado pode se perder, e o `--aplicar` avisa

`partner_tenant` tem UMA coluna `code` por `(empresa, parceiro)`. Se o parceiro
reaproveitado já tem vínculo com esta empresa sob outro código — o `FOR-001` do
cadastro de fornecedor —, o `Cli_Codigo` não tem onde entrar. Sobrescrever
apagaria o código que a empresa já usa; um segundo vínculo é o que a chave
primária recusa.

O cliente ENTRA: existe, está ligado à empresa e tem `is_customer`. O que não
entra é o código. Por isso o `--aplicar` **confere depois de aplicar** e nomeia
cada caso — descobrir isso pela ausência, meses depois, custa mais que ler uma
lista agora.

## O que a fase 2 NÃO faz

- **Não cria empresa.** `--empresa` é o `code` de um `tenants` que já existe. Se
  não existe, o SQL para com `RAISE` e nada entra.
- **Não traz fornecedor, profissional, produto, venda nem estoque.** Fase 2 é
  cliente. `is_supplier` e `is_professional` entram `false`, e quando o dump de
  fornecedor existir o parceiro que já estiver aqui será reaproveitado pelo
  documento, não duplicado.
- **Não traz o cônjuge.** `partner_contacts` teria lugar para ele, e o legado tem
  nome, três telefones e data de nascimento. São três telefones para as duas
  colunas de telefone do destino, e nenhuma data — escolher qual entra e qual cai
  é uma decisão de pessoa, não de script. As cinco colunas saem no inventário com
  esse motivo escrito, que é onde uma decisão pendente serve para alguma coisa.
- **Não resolve `Ind_codigo` nem `CatCli_Codigo`.** Os dois viram uuid de outra
  linha (`specifier_id`, `category_id`) e exigem segunda passada. `CategoriaCliente`
  ainda veio com 0 linhas na extração.
- **Não desfaz.** Não reescreve parceiro que existe, não remove nada, e não
  desativa quem sumiu do dump.

## A bateria da fase 2

`node scripts/etl/autoteste-negocio.ts` — 42 casos em `node:test`, sem banco.

O que ela existe para provar é que as guardas **sabem ficar vermelhas**. São
quatro que falhariam caladas: `conferirDump` (mapa e dump se separam e 9.322
parceiros entram com campo em branco), a contagem de campos, a forma do
`Cli_Codigo` e o teto de cada coluna. Cada uma tem aqui o caso que a reprova.

Uma delas já cobrou: `SEM_DESTINO` trazia `Cli_Cidade_cor`, e essa coluna **não
existe** no `Clientes` — o endereço da empresa guarda o código da cidade e não o
nome. O caso "nenhuma linha de SEM_DESTINO é peça morta" pegou a invenção antes
de ela virar documentação de um dump que não é este.

Outras quatro vieram de uma revisão adversária depois de o ETL já estar verde: o
`active` no lugar errado, a cauda de `Cli_OBS` que começa por dígito, o ano `0000`
que o Postgres recusa e derrubaria a carga inteira, e o cadastro absorvido em
silêncio. Todas viraram caso aqui.

A idempotência foi provada contra Postgres 17 com o schema das 75 migrações e o
banco semeado: três execuções seguidas, 10 parceiros e 10 vínculos estáveis, com
`md5` do conjunto idêntico nas três. Depois, com um parceiro renomeado,
desativado e com e-mail trocado "pela tela", mais um papel de fornecedor posto à
mão, a quarta execução preservou as quatro coisas e não duplicou ninguém.
