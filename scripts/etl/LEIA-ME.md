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

Ela depende do cadastro de FORNECEDOR, que ainda não existe: `for_codigo` é
procurado em `partner_tenant.code` com `partners.is_supplier`, e o que não for achado
não entra e sai NOMEADO na conferência. Rodar de novo depois do cadastro é seguro — o
ETL é aditivo.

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

# Fase 4 — o HISTÓRICO de venda

34.136 documentos, 144.674 ambientes e 549.830 itens do `Venda` do Softlux viram
**orçamento e pedido** do Cabinet. Dado de operação, como a fase 2: o dump vive
fora da árvore e não entra em repositório nenhum.

```
node scripts/etl/historico.ts --dump-venda v.csv --dump-ambiente a.csv --dump-item i.csv \
  --empresa 1=VERTZ --relatorio
node scripts/etl/historico.ts ... --empresa 1=VERTZ > historico.sql
node scripts/etl/historico.ts ... --empresa 1=VERTZ --aplicar
node scripts/etl/autoteste-vendas.ts             # a bateria da fase 4
```

**Ela é a ÚLTIMA.** `customer_id` é `NOT NULL` e aponta para `partners`: rode a
fase 2 antes, senão os documentos não entram — e não estouram, que é pior. O
`--aplicar` confere depois e nomeia cada um.

| Arquivo | Estágio | Responsabilidade |
|---|---|---|
| `legado-vendas.ts` | extrair | ler os TRÊS dumps e costurá-los por `Ven_CodigoPre` |
| `mapa-vendas.ts` | mapear | roteamento por `Ven_Tipo`, empresa por `Emp_codigo`, unidades, colisão de número |
| `sql-vendas.ts` | carregar | documento, ambientes e grade, idempotentes por procura |
| `historico.ts` | — | CLI, relatório e a conferência de depois de aplicar |
| `amostra/consulta-vendas.sql` | — | **a definição do formato**: as três consultas que produzem os dumps |
| `amostra/vendas*.csv` | — | 12 documentos FABRICADOS, com as armadilhas e ninguém real dentro |

`fonte.ts` e `sql.ts` continuam intocados; de `sql.ts` esta fase reaproveita
`texto()`, por importação. A fronteira que as fases 2 e 3 descrevem segurou de
novo — a fase entrou por arquivos novos.

## O histórico é um documento em TRÊS arquivos

`Venda` (cabeçalho), `VendaAmbiente` e `VendaProduto`. A costura é
`Ven_CodigoPre`, e as três exportações têm de sair da **mesma foto do banco**:
cabeçalho de hoje com item de ontem produz orçamento sem grade e item órfão, e o
relatório conta os dois sem saber que a culpa é do relógio.

Um orçamento sem os itens dele não é meio orçamento — é um total sem o que o
justifique, e o impresso sai em branco sob um número que o cliente reconhece.

## As três decisões que o histórico obriga a tomar

### 1. `Ven_Tipo` é ROTEAMENTO, não coluna

No Softlux orçamento e pedido são a MESMA tabela, discriminados por `Ven_Tipo`
('O' 23.033 · 'P' 11.103). No Cabinet são dois **agregados distintos**, com
tabelas, sequências e ciclo próprios — a `0007` e a `0016` dizem por quê. Então a
letra decide para qual família a linha vai, e uma letra que o vocabulário não
conhece **rejeita o documento** em vez de virar orçamento por padrão.

`expires_at` existe só no orçamento, e o mapa não a entrega para `orders` — a
`0016` recusou a coluna lá porque um `NULL` que só metade das linhas usa passa a
significar duas coisas.

### 2. A empresa vem do dado, e o cabeçalho pode não ter

`Emp_codigo` é **NULLABLE em `Venda`** e **NOT NULL em `VendaAmbiente`** (onde,
atenção, o nome é `Emp_Codigo`, com C maiúsculo — literal do catálogo). A
resolução olha o cabeçalho primeiro e os satélites depois, e:

- **não adivinha pela maioria** — 99,91% do volume estar na empresa 1 não faz
  ESTE documento ser dela, e os 28 documentos das empresas 3 e 4 sumiriam de quem
  os emitiu sem nenhum erro. Documento sem empresa em lugar nenhum é ÓRFÃO,
  rejeitado e nomeado;
- **não escolhe entre satélites que discordam** — ambiente dizendo 1 e item
  dizendo 3 é defeito de origem, e carregar por qualquer um dos dois poria metade
  de um documento na empresa errada.

O de-para `Emp_codigo → tenants.code` é **declarado** (`--empresa 1=VERTZ`,
repetível). Que `Emp_codigo` casa com `empresa.CODLANC` está confirmado por
junção explícita no SQL do binário; **qual CODLANC é a Via HF, não** — e essa é a
diferença entre conferir e supor.

### 3. O número: os dois caminhos, medidos os dois

`Ven_codigo` é o que se imprime (sempre em par com `ParSV_serie`) e
`Ven_CodigoPre` é a chave interna. No destino, `uq_quotes_number` é
`UNIQUE (number)` — único no GRUPO, **sem a série junto**.

| `--numero` | preserva | custa |
|---|---|---|
| `ven_codigo` (padrão) | o número que o cliente tem no PDF | `Ven_codigo` só é único por (série, tipo); onde duas séries repetem, o destino não aceita as duas |
| `ven_codigopre` | a carga inteira — é a PK | o número impresso MUDA no histórico todo, e não há coluna no destino onde guardar o antigo |

O relatório conta as colisões dos **dois** a cada execução — como a conferência
de ouro da fase 3 mede os dois ramos do preço —, e a contagem sai das duas
COLUNAS, não da escolhida: medir só a escolhida faria o número que decide a
escolha desaparecer depois de ela ter sido feita.

Em colisão, **nenhum do grupo entra**. Deixar "o primeiro" seria escolher no
lugar de quem sabe qual é qual, e o descartado sumiria sem nome.

**O destino não tem coluna para `Ven_CodigoPre`**, e é por isso que a âncora de
idempotência do documento é o NÚMERO. Trocar `--numero` entre duas execuções faz
a segunda não reconhecer nada da primeira — a transação única transforma isso num
erro de chave em vez de num histórico dobrado.

## O que a fase 4 produz

| | lido na amostra | importável | por quê |
|---|---:|---:|---|
| `Venda` → `quotes`/`orders` | 12 | **5** | 7 rejeitados: órfão, satélites discordantes, `Ven_Tipo` fora do vocabulário, empresa não declarada, cliente sem nome e 2 em colisão de número |
| `VendaAmbiente` → `*_environments` | 8 | **5** | 1 sem documento no dump; 2 de documentos rejeitados |
| `VendaProduto` → `*_items` | 6 | **3** | 1 sem documento, 1 com quantidade zero, 1 sem descrição (B6) |

A amostra é fabricada e cada linha dela existe para exercitar uma armadilha. Os
números do dump real saem do `--relatorio`, que é parte do resultado.

## O blocker B6, e por que ele virou uma bandeira

`quote_items.description` é **NOT NULL** e `VendaProduto` **não congela
descrição**: o legado a busca em `produtos` na hora de imprimir. Reconstruir por
junção com o cadastro de hoje faz o documento de 2020 mostrar a descrição de 2026
sob o preço de 2020. O mapa de migração chama isso de decisão de negócio com peso
jurídico — orçamento é proposta comercial — e o que ele proíbe é **migrar calado e
chamar de snapshot**.

Então: o padrão é NÃO usar o cadastro de hoje. Sem `--descricao-de-hoje`, só entra
o item cuja descrição vem do PRÓPRIO documento — o pré-produto
(`VenPro_PreProduto`), que é texto da linha. Os outros são contados como "sem
descrição". Com a bandeira, todos entram, e o cabeçalho do `.sql` gerado **diz que
foi assim**.

## O que fica NULO, e a diferença entre "sem destino" e "sem carga"

O relatório tem três baldes, e misturá-los faria os três não medirem nada:

- **sem destino** (~69 colunas de `Venda`): o legado guarda e o Cabinet não tem
  onde pôr — fiscal, frete, acréscimo, o split produto×serviço, a categoria de
  venda. É o inventário do que falta CONSTRUIR;
- **sem carga** (4): o destino TEM a coluna e falta o cadastro de origem —
  `salesperson_id` (e `Fun_Codigo` ainda é CPF em 33 das 38 consultas do binário,
  blocker B4), `professional_id`, `work_id`, `payment_term_id`. Ficam nulas e são
  CONTADAS. É o que falta CARREGAR;
- **desconhecida**: o Softlux ganhou coluna, ou a exportação mudou. Decida antes
  de confiar na carga.

`variant_id` também fica nulo — não há carga de produto, e `product_variants` é
derivada de três tabelas do legado. O snapshot descritivo cobre a linha, que é
para isso que ele existe no destino.

`orders.quote_id` fica nulo: se o pedido do legado é CÓPIA do orçamento ou troca
de tipo é o **blocker B3**, e ligar por semelhança de número inventaria a origem
de 11 mil pedidos.

## As unidades, que o `CHECK` do banco não pega

Três conversões, e todas entram no banco caladas quando estão erradas:

1. **dinheiro** — os totais de `Venda` são `float` (T3), a exportação brasileira
   usa vírgula decimal, e `19.99 * 100` é `1998.9999999999998` no binário. Valor
   com ponto E vírgula é recusado: `1.234,56` e `1,234.56` são o mesmo texto com
   dois significados.
2. **percentual** — `discount_percent` tem **quatro casas implícitas** (10000 =
   1%). Multiplicar por 100, que é o reflexo de quem vem do dinheiro, faz 10%
   virar 0,1% — dentro do `CHECK`, invisível, em 34 mil documentos.
3. **quantidade** — `numeric(18,3)` é o teto, e o negócio usa fração de verdade
   (4,9 MT no impresso). O que passa de três casas é arredondado e **contado**.

O desconto do ITEM junta as duas primeiras: o legado guarda VALOR e o destino,
PERCENTUAL. As duas pontas têm de estar na mesma unidade — e não estavam: 10%
saiu como 0,1%, passou pelo `CHECK`, entrou no banco, e só apareceu contando o
desconto de um item carregado num Postgres de verdade. Virou caso de regressão.

**A soma dos itens contra o total do cabeçalho é MEDIDA, nunca corrigida.** T3
avisa que ela pode não bater por arredondamento binário; corrigir seria reescrever
o valor que o cliente recebeu.

## O ambiente do catálogo nasce aqui

`quote_environments.code` é `uuid` e aponta para `catalog_lookups` (kind
`AMBIENTE`); a origem é `CodAmbiente int`. Sem uma linha no catálogo não há uuid
onde pousar, e os 144.674 ambientes sumiriam — com eles, o agrupamento do
impresso, que é o que o cliente lê.

O ambiente do catálogo é criado quando falta, `WHERE NOT EXISTS` por
`(kind, code)`, com o código do legado. É aditivo e não colide com a carga de
listas de apoio que ainda vai existir: ela usa o mesmo código, então quem chegar
depois encontra e não duplica. O nome CONGELADO do documento continua indo para
`*_environments.name`, como `VenAmb_Descricao` já faz.

## As sequências, no fim e não no começo

`quote_number_seq` e `order_number_seq` numeram o documento NOVO. Carregar 34 mil
documentos com número explícito não as move, e o primeiro orçamento feito pela
tela sairia com o número 1 — que já existe. O `setval` do fim resolve, e ele **não
lê `MAX(number)`**: com FORCE RLS ligado, `MAX` enxergaria só a empresa declarada
no momento, e a sequência é do GRUPO. O máximo vem de quem gerou o arquivo, e o
`GREATEST` com `last_value` garante que a sequência nunca ande para trás.

## A bateria da fase 4

`node scripts/etl/autoteste-vendas.ts` — 49 casos em `node:test`, sem banco.

Provada também contra **Postgres 17 real** com o schema das 88 migrações: três
execuções seguidas deixaram 4 orçamentos, 1 pedido, 4 ambientes e os itens
estáveis; a terceira, com `--descricao-de-hoje` ligado, acrescentou só o item que
a segunda tinha contado como "sem descrição" — sem duplicar nada e sem mover a
sequência, que ficou em 507 e 900. Foi essa rodada que pegou o desconto do item
na unidade errada.
