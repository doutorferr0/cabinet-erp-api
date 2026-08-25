# `scripts/etl` — o onboarding lê o legado em vez de chutar

O Cabinet substitui o **Softlux**, um Delphi que a Vertz opera desde 2014. Até aqui, todo banco
novo nascia com dado inventado: quatro luminárias em `semear-dev.ts`, cinco papéis de fábrica na
`0031`. Serve para o par local subir. Não serve para o dia em que a operação real entrar.

Este ETL troca o chute por leitura. As fases leem fontes diferentes por uma razão
que não é de organização: **configuração** é versionada e entra sem dump; **negócio**
é dado de gente real e não entra em repositório nenhum.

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

**Fase 3 — o PREÇO.** 385 perfis de custo e 376 índices de venda, de
`docs/legado/config/` — configuração, como a fase 1, e por isso sem `--dump`.

```
node scripts/etl/precos.ts --relatorio                  # relatório + conferência de ouro
node scripts/etl/precos.ts --empresa VERTZ > precos.sql
node scripts/etl/precos.ts --empresa VERTZ --aplicar
node scripts/etl/autoteste-precos.ts                    # a bateria da fase 3
```

Ela depende do cadastro de FORNECEDOR, que a **fase 4** trouxe: `for_codigo` é
procurado em `partner_tenant.code` com `partners.is_supplier`, e o que não for achado
não entra e sai NOMEADO na conferência. Rodar de novo depois do cadastro é seguro — o
ETL é aditivo.

**Fase 4 — FORNECEDOR e PROFISSIONAL.** 868 fornecedores e 1.316 profissionais
externos, dos dois dumps de negócio que o usuário exporta e que **não entram em
repositório nenhum**. Mais a segunda passada que liga o cliente ao profissional
que o indicou.

```
node scripts/etl/parceiros.ts --tipo fornecedor   --dump fornecedores.csv  --empresa VERTZ --relatorio
node scripts/etl/parceiros.ts --tipo profissional --dump profissionais.csv --empresa VERTZ --aplicar
node scripts/etl/especificador.ts --dump clientes.csv --empresa VERTZ --aplicar
node scripts/etl/autoteste-parceiros.ts              # a bateria da fase 4
```

A ORDEM recomendada é cliente → fornecedor → profissional → especificador. Qualquer
ordem funciona (as duas portas de procura reconhecem quem já entrou), mas ela decide
qual cadastro fica quando o mesmo documento aparece duas vezes: o primeiro vence.

## O que a fase 3 produz

| | lido | importável | por quê |
|---|---:|---:|---|
| `Custo` → `cost_profiles` | 385 | **385** | 219 fornecedores, 0 colisões de nome |
| `Indice_preco` → `price_indexes` | 376 | **132** | um por fornecedor; ver abaixo |

**244 dos 376 índices não entram, e não é defeito da carga.** `price_indexes` tem
`UNIQUE (tenant_id, supplier_id)` — UM índice por fornecedor. O legado tem 376 para 216
fornecedores: 84 deles com duas a quatorze linhas ativas, e 83 desses 84 com valores
DIFERENTES (fornecedor 2: `ILUMINAR` 3,2500 · `ILUMINAR ESPECIAL` 2,9500 · `ILUMINAR
PREÇO 2` 3,5700 · `ILUMINAR SLOT / GAP` 3,2000). Escolher uma seria inventar preço, então
nenhuma entra e as duas contagens saem no relatório.

O efeito no banco é benigno por desenho da `0082`: a variante daquele fornecedor sai com
`calculated_unit_price_cents` NULO — "a fórmula não tem o que multiplicar" — e não com o
índice da linha de produto errada.

**A chave que o dado descreve é outra.** Os 376 `Ipr_custo` são 376 valores DISTINTOS: cada
índice tem o SEU perfil de custo, 1:1. E `Ipr_descricao` — justamente o que distingue as
quatro linhas da ILUMINAR — não tem coluna em `price_indexes` para pousar. A chave natural
é `(empresa, perfil de custo)`, não `(empresa, fornecedor)`. Mudá-la é MIGRAÇÃO, fora da
zona desta fase; o que fica aqui é a medição, refeita a cada execução.

## A conferência de ouro — o dado julgando o código

`indice_preco.csv` guarda a ENTRADA e a SAÍDA da mesma conta, gravadas pela
`CalcularProduto` do Softlux ao longo de onze anos. `--relatorio` passa os 376 pela
`calcularCusto` deste repositório e compara — **é isso que prova o MAPA de colunas**, que
os dois casos copiados em `tests/precos-custo.test.ts` não alcançam.

| | resultado |
|---|---|
| custo ao centavo | **41 de 41** (perfis sem ramo de ICMS) |
| lucro ao centavo | **41 de 41** |
| margem | 39 exatos + 2 que o legado gravou com 2 casas = **41 de 41** |
| fora de escopo | 335 índices cujo perfil ramifica ICMS (decisão do contador) |

### O achado que a conferência trouxe: a VENDA está no ramo errado

`CalcularProduto` (`docs/legado/schema/bdprincipal-rotinas.sql:3800-3806`):

```sql
if @Ipr_Indice > 0
BEGIN
 if  @Cus_cambio > 0
 set @vlvenda = round((@vl_com_desc * @Ipr_Indice),2)
 else set @vlvenda = round((@Pre_Tabela * @Ipr_Indice),2)
 end
```

`precoDeVenda` em `src/modules/precos/calculo.ts` implementa o PRIMEIRO ramo — o de
`@Cus_cambio > 0`, importação. **`Cus_Cambio` está vazio nos 385 perfis:** o ramo
implementado nunca roda no cadastro real. O legado sempre usou `Pre_Tabela × Ipr_Indice`,
sem a cascata de descontos.

O dado concorda sozinho. Em 354 dos 376 o perfil não tem cascata nem crédito e os dois
ramos empatam. Nas **22** em que eles diferem, `Ipr_vl_venda` segue o ramo da TABELA em
22 de 22 — e a diferença não é sutil: `ITESTE` vendeu a R$ 252,00, e o ramo do líquido
daria **R$ 86,91**.

O conserto não é de uma linha (o ramo depende de `Cus_cambio`, que não tem coluna em
`cost_profiles`) e muda o preço que a rota publica. Fica registrado, e a conferência mede
os DOIS ramos a cada execução para o número não envelhecer calado.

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

A fase 3 entrou pela mesma fronteira, e desta vez `lerCsv` foi usado inteiro — a fonte dela
é `config/`, que é exatamente onde `lerCsv` procura:

| Arquivo | Estágio | Responsabilidade |
|---|---|---|
| `legado-precos.ts` | extrair | as duas tabelas de preço e QUAIS colunas o mapa exige |
| `mapa-precos.ts` | mapear | coluna → coluna, as duas escalas, e as guardas do banco |
| `sql-precos.ts` | carregar | o `INSERT` do perfil + o do índice, com o fornecedor resolvido |
| `conferencia-precos.ts` | — | **a varredura de ouro**: os 376 contra `src/modules/precos/` |
| `precos.ts` | — | CLI, relatório e a conferência de depois de aplicar |

Nenhum arquivo das fases 1 e 2 mudou de comportamento. A única linha tocada fora da fase 3
foi a guarda de aspas de `lerCsv`: ela recusava TODA aspa, e `indice_preco.csv` tem sete —
`54"`, `CONECTOR EM "I"` —, que são polegadas no meio de um valor e não delimitam campo
nenhum. A guarda passou a medir o que importa (um campo que COMEÇA com aspas) e continua
recusando `"x;y";2`. Nenhum campo dos 12 dumps começa com aspas: as fases 1 e 2 leem o mesmo
que liam.

**Não há `amostra/` para a fase 3, e isso é a mesma regra de sempre:** amostra fabricada
existe porque o dump de negócio não pode entrar no repositório. A fonte da fase 3 é
configuração — ela já está versionada no repo do front, inteira, e uma cópia fabricada aqui
seria uma segunda verdade sobre o mesmo arquivo.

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

---

# Fase 4 — FORNECEDOR e PROFISSIONAL

Cliente faz o Cabinet ter para QUEM vender. Fornecedor faz ter O QUE vender, e
profissional faz ter QUEM indique. São os outros dois papéis dos três que o
contrato publica (`/api/partners`, filtro `role`), e os três moram nas MESMAS
duas tabelas: `partners` no ORG, `partner_tenant` na empresa.

É disso que sai o ganho de carregar os três juntos, e não um por vez: a
Iluminatti tem o mesmo CNPJ em `Clientes` e em `fornecedor`, e no Cabinet ela é
UM cadastro com duas flags — que é exatamente o padrão Party/Role do OFBiz que o
`NOTICE` cita para `partners`.

## Só `bdprincipal`. `bdprodutos` é staging descartável

Decidido em 2026-08-10, e a fase 4 obedece na letra: as duas consultas de
exportação leem `bdprincipal` e mais nada. `bdprodutos` tem uma
`ProdutosFornecedores` própria com 3.415 linhas contra as 108.604 do mestre —
ler de lá traria um recorte parcial com cara de cadastro.

## O que a fase 4 produz

| | lido | destino | papel aceso |
|---|---:|---|---|
| `fornecedor` | 868 | `partners` + `partner_tenant` | `is_supplier` |
| `Indicacoes` + `Indicacoes_Detalhe` | 1.316 | `partners` + `partner_tenant` | `is_professional` |
| `Clientes.Ind_codigo` | — | `partners.specifier_id` | — |

## O ACHADO QUE MUDOU A CARGA: `code` é um espaço de nomes SÓ

O legado tem **três numerações independentes** — `Cli_Codigo`, `For_codigo` e
`Ind_codigo`. O cliente 1, o fornecedor 1 e o profissional 1 são três pessoas
diferentes. `partner_tenant.code` é UMA coluna por empresa, então as três
disputam o mesmo espaço.

A primeira versão desta fase procurava o parceiro só por `pt.code`, e a medição
contra Postgres real com as 59 migrações mostrou o estrago: carregar fornecedor e
depois profissional fez **os 13 profissionais da amostra serem absorvidos pelos
fornecedores de mesmo número**. `partners` não cresceu uma linha, treze
fornecedores ganharam `is_professional` sem serem profissionais, e o relatório
dizia "13 aplicados". Não é exceção — é o caso normal, porque as duas numerações
começam em 1.

**O conserto é a primeira porta exigir o PAPEL**, não inventar um prefixo
(`FOR-1`, `PRO-1`): o operador nunca digitou prefixo nenhum, e a fase 2 já grava
`Cli_Codigo` cru. É seguro porque `ix_partner_tenant_code` é NÃO-ÚNICO de
propósito, `code` só serve de filtro e busca
(`src/modules/parceiros/consulta.ts`) e a listagem já recorta por `role`. Dois
parceiros com `code = '1'`, um fornecedor e um profissional, é exatamente o que a
operação quer dizer quando fala "fornecedor 1" e "profissional 1".

**A segunda porta continua larga:** documento é identidade e não tem papel. É ela
que junta a Iluminatti cliente com a Iluminatti fornecedora.

### O mesmo defeito existia na fase 2, e só a fase 4 o tornou alcançável

`sql-clientes.ts` ganhou `AND pp.is_customer` e o desempate `ORDER BY ordem, id`
pelo mesmo motivo. Enquanto só havia cliente carregado, não havia outro papel com
que colidir; com fornecedor e profissional no banco, a **segunda** execução do
cliente dava `is_customer` a fornecedores de mesmo número. Medido: dois, na
amostra de nove. Nada dava erro, `partners` não crescia, e a listagem de clientes
passava a mostrar gente que nunca comprou.

## O PROFISSIONAL são duas tabelas, e a de baixo tem o documento

`FrmIndicacoes` é o "Cadastro de Profissional Externo". `Indicacoes` (40 colunas,
1.316 linhas) é o cabeçalho; **`Indicacoes_Detalhe` (53 colunas, 1.344) é quem
guarda `IndDet_CNPJCPF`, `IndDet_TipoPessoa`, `IndDet_RGInscricao`,
`IndDet_RazaSocial`, o registro no conselho (`IndDet_crea`,
`IndDet_NumRegistro`, `OrgReg_Codigo`), o site, a observação, as redes e a data
de nascimento em formato utilizável.**

Isso **corrige a medição da api#181 §4**, que leu só o cabeçalho e concluiu que
"profissional não tem documento, e isso quebra a segunda porta de procura". A
segunda porta funciona: o profissional que também é cliente é reaproveitado pelo
documento, como qualquer parceiro. Quem não tiver documento entra sem ele —
`uq_partners_document` é PARCIAL (`WHERE document IS NOT NULL`), então esses não
colidem entre si — e o relatório conta quantos são.

O detalhe também resolve a segunda armadilha da §4: `Ind_Dtnacimento` é
`nvarchar(5)` e não cabe uma data, mas `IndDet_Dtnacimento` é `varchar(10)` e
cabe `dd/mm/aaaa`. A coluna de 5 caracteres vai para o INVENTÁRIO com os valores
distintos tabulados, porque "não cabe uma data" não diz o que ela guarda.

**Uma linha por profissional, e a que sobra é medida.** São 1.344 detalhes para
1.316 cabeçalhos. A consulta usa `OUTER APPLY ... TOP 1 ORDER BY IndDet_codigo`
(a ficha mais antiga) e traz `IndDet_quantos` junto: o dump é uma linha por
`Ind_codigo` por construção, a guarda de âncora repetida continua valendo
inteira, e o relatório ainda diz quantos tinham mais de uma. `OUTER APPLY` e não
`CROSS APPLY`: o profissional sem detalhe tem de sair assim mesmo.

**Sete colunas são renomeadas na consulta** — `Ind_codigo`, os quatro `usr_*`,
`fun_codigo` e `Emp_codigo` existem NAS DUAS tabelas, e nome repetido no
cabeçalho faz o leitor recusar o dump inteiro (acesso por nome devolveria sempre
a última, calado). O prefixo `IndDet_` desempata, e as sete continuam saindo:
sumir com elas mediria o inventário a menos.

## O MAPEAMENTO DE CAMPO, e onde ele está documentado

Como DADO, em `perfil-fornecedor.ts` e `perfil-profissional.ts` — uma tabela que
se lê, não um `switch` que se percorre. É a mesma forma de `mapa-rbac.ts`,
`mapa-clientes.ts` e `mapa-precos.ts`, e ela existe para responder a pergunta que
um `if` não responde: *quantas das 58 colunas do fornecedor o Cabinet ainda não
guarda?* O complemento da tabela é o INVENTÁRIO, e o inventário é metade do valor
do ETL.

**Não há entrada nova no `NOTICE` nem em `migrations/`, e isso é a regra
funcionando, não uma omissão.** O `NOTICE` guarda a PROCEDÊNCIA DE MODELAGEM: de
onde a estrutura de uma tabela veio, com a licença que exige a atribuição. A fase
4 não cria tabela nenhuma — ela carrega `partners` e `partner_tenant`, que já têm
a linha delas no `NOTICE` (OFBiz, padrão Party/Role) desde a `0004`. Repetir a
atribuição aqui não acrescentaria atribuição; acrescentaria uma segunda cópia
para envelhecer. Pelo mesmo motivo nenhum `NNNN` de migração foi reservado.

### Fornecedor — as decisões que um leitor razoável esperaria ao contrário

**`For_Razao` é a razão social e `For_Nome` é o fantasia.** A tela do Cabinet pede
Razão Social como obrigatória. `legal_name` é `NOT NULL`, e um fornecedor com
razão em branco e nome preenchido é um fornecedor real: a queda para `For_Nome` é
CONTADA e NOMEADA no relatório. As duas vazias, a linha é rejeitada com o motivo.

**`For_fone2` NÃO entra.** O Cabinet tem quatro telefones com natureza declarada —
celular, comercial, residencial, fax — e o legado tem "Fone 1" e "Fone 2", duas
linhas sem natureza nenhuma. `For_fone1` vira `business_phone` porque fornecedor é
empresa. Para o segundo não há campo honesto: `mobilePhone` diz "Celular" no
contrato, e gravar uma linha fixa ali mostraria dado errado com cara de dado
certo — a mesma razão pela qual a fase 2 se recusa a pôr RG em "Inscrição
Estadual". `partner_contacts` (0025) é o lugar dele, e é outra fase.

**`For_ForneceTipoProduto` não acende `sells_resale`/`sells_materials`.** A `0052`
criou as duas flags dizendo que "o legado tem exatamente estas duas, marcáveis
JUNTAS", e a tela as mostra como "Fornece produto para revenda" e "Materiais". No
`fornecedor` do Softlux o que existe é UMA coluna `int`, sem tabela de apoio na
extração e sem FK — `bdprincipal-fks.csv` não tem uma linha saindo de
`fornecedor`, e não há tabela `TipoProduto`. Decidir que `1` é revenda e `2` é
material seria inventar o vocabulário em 868 cadastros. Ela vai para o
INVENTÁRIO, e as duas flags ficam no `DEFAULT false`.

**Dinheiro não passa por float, nem aqui nem na consulta.**
`for_faturamento_minimo` é `float` no SQL Server e `minimum_billing_cents` é
`bigint` em centavos. A conversão é aritmética de INTEIRO sobre os dígitos da
string (`centavos`, da fase 3), e o parser **recusa o ponto**: `1.234,56` poderia
ser milhar brasileiro e `1.234` decimal americano, leituras que diferem por um
fator de MIL. Por isso a consulta converte o `float` para a vírgula na ORIGEM —
o mesmo lugar onde o `REPLACE` do texto livre mora, e pelo mesmo motivo.

**Seis campos entram no banco e nenhuma tela os mostra ainda.** `website`,
`short_name`, `special_name`, `payout_bank_name`, `delivery_days` e
`minimum_billing_cents` existem nas migrações `0037`/`0052` e **não estão no
`PartnerDto`**. Carregá-los é o certo: a coluna existe, o dado existe, e
descartá-lo agora obrigaria a reimportar o dump quando o contrato os publicar. O
inverso — inventar o caminho de leitura — é que seria proibido, e esta fase não
toca em `contracts/`.

### Profissional — as decisões

**`Ind_Nome` é o nome; `IndDet_RazaSocial` vira `trade_name`.** O legado inteiro
referencia o profissional por `Ind_codigo` e IMPRIME `Ind_Nome` — é ele que sai na
ficha, no orçamento e no relatório de RT. Quando o profissional é pessoa jurídica
a leitura estrita seria a inversa, e não invertemos: a inversão trocaria, em toda
tela, o nome que a operação usa há onze anos por um que ela nunca viu. Nada se
perde — as duas colunas entram, e `person_type` diz qual é qual.

**Duas colunas de registro para um campo, e a ordem é a preferência.**
`registration` é o "Registro Profissional — CREA, CAU ou CFT" do contrato, e o
legado tem `IndDet_crea` (10) e `IndDet_NumRegistro` (20). As duas entram no mapa,
nesta ordem, e **a última preenchida vence** — `IndDet_NumRegistro` é a mais nova
e a mais larga, e `IndDet_crea` cobre o cadastro antigo que só a tem. É
comportamento DECLARADO, com caso na bateria que o prende. O ÓRGÃO
(`OrgReg_Codigo` → `OrgaoRegistro`, 3 linhas) não entra: `registration` é texto de
40, e compor `"CAU 12345"` inventaria um formato que nenhuma tela pediu.

**`Ind_situacao` manda; `Ind_Ativo` confere.** O cabeçalho tem DOIS campos de
estado. A carga usa `Ind_situacao`, que tem a forma e a convenção das outras duas
tabelas (`A` = ativo); a outra entra como conferência, e a discordância é contada
e nomeada. Grafia fora do vocabulário **não** vira divergência — trataria toda
linha ativa como discordante e encheria o relatório de ruído. Quem a mede é o
inventário.

## A segunda passada: `Ind_codigo` → `partners.specifier_id`

A fase 2 declarou esta dívida e disse por que não a pagava — `specifier_id` é uuid
de OUTRO parceiro, e o profissional não existia. Agora existe.

Não é coluna do mapa, e não poderia ser: `Ind_codigo` é `10`, e `specifier_id`
quer o uuid que o banco sorteou para o profissional `10`. Só o banco sabe fazer
essa conta, e só depois de ele ter entrado.

É **um** `UPDATE`, com os pares numa `VALUES`, e quatro guardas no `WHERE`:

| guarda | o que impede |
|---|---|
| `cliente.specifier_id IS NULL` | a idempotência E o aditivo: o que o operador corrigiu pela tela sobrevive |
| `profissional.is_professional` | o `code` é um espaço de nomes só — sem ela, um CLIENTE viraria especificador de outro |
| `profissional.id <> cliente.id` | a FK aponta para a própria tabela e ACEITA auto-referência |
| os dois `JOIN` de vínculo | quem não tem vínculo nesta empresa não entra na conta, e sai no relatório |

`Ind_codigo = 0` é "sem indicação" — o Delphi grava zero onde o Cabinet gravaria
nulo. Tratá-lo como código faria milhares de clientes procurarem um profissional
que não existe.

## Como o usuário fornece os dois dumps

A receita é a da fase 2, com a consulta de cada um em
`scripts/etl/amostra/consulta-fornecedores.sql` e
`scripts/etl/amostra/consulta-profissionais.sql` — as opções do SSMS, o `REPLACE`
do texto livre e o `ORDER BY` estão no cabeçalho de cada arquivo. Os dumps saem
**fora do repositório**, chegam por `--dump` (ou `CABINET_DUMP_FORNECEDOR` /
`CABINET_DUMP_PROFISSIONAL`, uma variável por tipo de propósito) e não há
descoberta automática: um arquivo com dado pessoal não se adivinha.

Leia o `--relatorio` ANTES do `--aplicar`. É ali que aparecem as linhas
rejeitadas com o motivo, os documentos repetidos, os valores que não couberam e o
INVENTÁRIO — as perguntas que só o dado responde.

## A bateria da fase 4

`node scripts/etl/autoteste-parceiros.ts` — 68 casos em `node:test`, sem banco.

O que ela existe para provar é que as guardas **sabem ficar vermelhas**. Medido,
sabotando uma de cada vez:

| guarda sabotada | casos que caem |
|---|---:|
| `conferirDump` (mapa × dump) | 3 |
| o teto de cada coluna | 2 |
| a forma da âncora | 1 |
| a contagem de campos | 2 |
| a posição da âncora | 1 |
| a ordem `crea` × `NumRegistro` | 1 |
| o `UPDATE` de papel (monotônico, uma coluna) | 2 |

Dois casos herdados da revisão adversária da fase 2 continuam aqui, com a fonte
nova: `partners.active` NUNCA é escrito, e o uuid da empresa NUNCA entra no
`.sql`.

## O que a fase 4 NÃO faz

- **Não cria empresa.** `--empresa` é o `code` de um `tenants` que já existe.
- **Não traz produto, variante, preço de tabela, venda nem estoque.** O índice de
  preço da fase 3 depende do fornecedor, e agora tem de onde tirá-lo — mas a
  carga do preço continua sendo a fase 3.
- **Não resolve `CatProfExt_Codigo` nem `Ind_profissao`.** Os dois virariam
  `category_id`, e `CategoriaProfissionaisExterno` veio com 0 linhas na extração;
  `Profissão` tem 149 linhas e nenhuma FK que a ligue à coluna.
- **Não traz a empresa compradora do fornecedor.** A `0037` a modelou como tabela
  própria COM VIGÊNCIA, e o legado não tem a data de início.
- **Não desfaz.** Aditivo em todos os sentidos: não reescreve parceiro que existe,
  não remove nada, não desativa quem sumiu do dump.
