# Catálogo de permissões — de onde cada ação sai, e quem a traz

- **Status:** VIGENTE. Não é ADR: a decisão está na issue #84 (user, 2026-08-22); este arquivo é a
  LISTA canônica que ela declara e não carrega.
- **Data:** 2026-08-24 · **Revisto:** 2026-08-25 (§1, §3, §3a, §3b, §6) · **Dono:** issue #84, fase 4.
- **A quem serve:** quem fecha uma issue de módulo (G1…G14) e precisa abrir a linha em
  `src/core/http/classificacao.ts`. O nome da permissão sai daqui, não da cabeça de quem escreve a
  PR — senão `compras:editar` nasce como `compras:gerenciar` numa issue e `pedidos:comprar` na
  seguinte, e o catálogo vira dialeto.
- **Este arquivo é MEDIDO:** `tests/catalogo-documentado.test.ts` confere §1, §3, §3a e §3b contra
  `PERMISSOES` e `MATRIZ`. Ver §6 — a razão de a guarda existir está lá, e ela é a de sempre neste
  repo: documento que ninguém executa envelhece calado.

## 1. O que foi medido, não suposto

| Fato | Onde | Valor |
|---|---|---|
| Opções de menu do legado | `cabinet-erp-web`, `docs/legado/config/menu-form-tabela.csv` | **287 linhas** |
| Dessas, com formulário (checkbox real) | mesma fonte, coluna `Form` preenchida | **170** |
| Agrupadores (cabeçalho de menu, sem `Form`) | mesma fonte | **117** |
| Onde o legado guardava a permissão | mesma fonte, linha 111 | `sisopcoesespecial` + `sispermissaoespecial` + `sisusuarios` |
| Onde o legado guardava o PAPEL | mesma fonte, linha 144 | `sisgrupo_usuario` — grupo de usuário, o papel montado |
| Formulários DFM no binário | `docs/legado/exe/mapa-telas.md` | **713** |
| Ações no catálogo do Cabinet | `src/core/auth/permissoes.ts` | **22** |
| Famílias com escrita no contrato | `contracts/openapi-v1.json`, 90 caminhos / 124 operações | **20** |

O número de ações **é conferido pela guarda** (§6): quando uma issue dona acrescenta a sua, esta
linha muda no mesmo commit ou a bateria reprova. As três primeiras linhas e as duas do legado são
medições de FORA deste repo e não têm guarda aqui — quem as revisar mede na fonte citada.

**713 não é a contagem de RBAC, e 287 também não.** O legado dava permissão por OPÇÃO DE MENU
(`sisopcoesespecial`), e opção de menu sem formulário é cabeçalho. O número do inventário é **170**.

Que o legado tivesse `sisgrupo_usuario` é a confirmação retroativa do desenho da #84: o ERP do mesmo
ramo, rodando há anos, já tinha papel montado por checkbox sobre catálogo fixo de opções. O que a
escala linear de cinco degraus fez foi ser mais pobre que o sistema que ela substitui.

## 2. Das 170, 69 são leitura

Relatórios, por seção: Gerencial 16 · Venda 15 · Estoque 13 · Financeiro 11 · Compras 7 ·
Etiquetas 5 · CRM 1 · Tabela de Preço 1.

Sobram **101 operações**. É contra elas que a ponte abaixo é medida.

## 3. A ponte — as 101 operações do legado × o catálogo

Estados, e a guarda confere cada um contra `PERMISSOES`:

- **`✅`** — todas as ações da linha existem hoje, e a família está na matriz.
- **`falta`** — nenhuma delas existe. A ação nasce com a issue dona, nunca antes (§5).
- **`parcial`** — parte existe e parte falta. É onde o bloco do legado está coberto por uma
  permissão mais larga do que a que ele merece, e a ação própria ainda não nasceu.
- **`n/a`** — o bloco não pede permissão nenhuma.

| bloco do legado | folhas | ação | dona | estado |
|---|--:|---|---|---|
| Tabelas (listas de apoio, exceto financeiro) | 14 | `lookups:gerenciar` | — | ✅ |
| Tabelas > Financeiro (agências, contas, caixas, tipos de documento, modos, 2× condições) | 7 | `financeiro:configurar` | #112 | falta |
| Cadastros > profissional externo, contador | 2 | `parceiros:editar` | — | ✅ |
| Cadastros > produto relacionado, grupos relacionados, promoção, código de barras | 4 | `produtos:editar` | — | ✅ |
| Cadastros > Serviços | 1 | `produtos:editar` | #101 | ✅ |
| Cadastros > Custo, Índice de Vl. de Venda | 2 | `precos:gerenciar` | #114 (G9) | ✅ |
| Cadastros > Empresa, Filiais, Centro de Custo, Plano de Contas | 4 | `sistema:administrar` + `financeiro:configurar` | #112 | parcial |
| Vendas > pré-venda, conclusão, situação do pedido, NFe de pré-venda, autorização (desativada) | 5 | `orcamento:editar` · `pedidos:editar` | #164 (G13) | ✅ |
| Vendas > Ganhos Sobre Vendas (acompanhar, recalcular, fechar) | 3 | `comissao:gerenciar` + `sistema:administrar` | #118 (G8) | parcial |
| Compras > pedido, ordem, nota de entrada, previsão, reserva, ordens externas, manifestação | 7 | `compras:editar` | #162 (G2) | ✅ |
| Compras > Atualizar valor de tabela | 1 | `precos:gerenciar` | #114 (G9) | ✅ |
| Movimentação > Estoque (consulta, lançamento, mínimo, 2× crédito) | 5 | `estoque:movimentar` | — | ✅ |
| Movimentação > Transferência para Filial | 1 | `estoque:transferir` | #115 (G12) | falta |
| Movimentação > entrega (controle, gerenciamento, fechamento, liberar separação) | 4 | `entrega:gerenciar` + `pedidos:editar` · `venda:liberar-entrega` | #120 (G4) | parcial |
| Financeiro > lançamento (a pagar, a receber, caixa, movimentos bancários) | 4 | `financeiro:lancar` | #110 (G6) | falta |
| Financeiro > baixa, duplicata, boleto, conciliação, fechamento de contas, participações, acerto | 6 | `financeiro:baixar` | #110 / #112 | falta |
| Financeiro > Fluxo de Caixa (ortodoxo, otimista) | 2 | `relatorios:financeiro` — §4 | #111 | falta |
| CRM > Pós-Venda | 1 | `crm:editar` | — | ✅ |
| Controle de Acesso (usuário, grupo, permissões, troca de usuário, alterar senha) | 5 | `colaboradores:gerenciar` | — | ✅ |
| Sistema > importação e exportação | 10 | `dados:importar` · `dados:exportar` | **sem dona** | falta |
| Sistema > configuração, manutenção, backup, chave de uso, e-mail | 11 | `sistema:administrar` | — | ✅ |
| Ajuda (sobre, histórico de versões) | 2 | nenhuma | — | n/a |

**58 folhas cobertas · 11 em cobertura parcial · 30 esperando a issue dona · 2 sem permissão.**
Soma 101.

### As três linhas `parcial`, que são o inventário do que está largo demais

Cada uma é um bloco do legado que HOJE é servido, mas por uma permissão mais larga do que ele
merece. Não é dívida de implementação — é dívida de GRANULARIDADE, e some quando a issue dona
acrescentar a ação própria:

- **Empresa, Filiais, Centro de Custo, Plano de Contas** — as duas primeiras estão sob
  `sistema:administrar`; as duas de contabilidade esperam `financeiro:configurar` (#112).
- **Ganhos Sobre Vendas** — `/api/commissions` é servido, e está sob `sistema:administrar`, que é
  `PERMISSAO_RESERVADA`. Na prática só `owner` e `admin` mexem em comissão. `comissao:gerenciar`
  (#118) é o que devolve isso a quem responde pela folha.
- **Entrega** — `/api/deliveries` e `/api/picking-queue` estão sob `pedidos:editar`, e a liberação
  para o galpão já tem ação própria (`venda:liberar-entrega`). O que falta é `entrega:gerenciar`
  (#120), para o conferente não depender de quem edita o pedido de venda.

### 3a. As ações PREVISTAS — o nome já está reservado, o código ainda não existe

Esta é a lista canônica do que ainda vai nascer, e é a que a guarda usa para separar **chave
reservada** de **typo**: `modulo:acao` citada neste documento ou está em `PERMISSOES`, ou está
nesta tabela. Nenhuma delas pode estar no catálogo — no dia em que estiver, a linha sai daqui e a
da §3 vira `✅`, no mesmo commit.

| ação prevista | dona | folha do legado que a justifica |
|---|---|---|
| `financeiro:configurar` | #112 | Tabelas > Financeiro (7) · Centro de Custo e Plano de Contas (2 das 4) |
| `financeiro:lancar` | #110 (G6) | Financeiro > lançamento (4) |
| `financeiro:baixar` | #110 / #112 | Financeiro > baixa, duplicata, boleto, conciliação, fechamento, participações, acerto (6) |
| `comissao:gerenciar` | #118 (G8) | Vendas > Ganhos Sobre Vendas (3) |
| `entrega:gerenciar` | #120 (G4) | Movimentação > entrega (4) |
| `estoque:transferir` | #115 (G12) | Movimentação > Transferência para Filial (1) |
| `relatorios:financeiro` | #111 | Financeiro > Fluxo de Caixa (2), e mais 11 das 69 de leitura (§4) |
| `relatorios:gerencial` | #111 | 16 das 69 de leitura (§4) — sem folha nas 101 |
| `dados:importar` | **sem dona** | Sistema > importação (parte das 10) |
| `dados:exportar` | **sem dona** | Sistema > exportação (parte das 10) |

`dados:importar` e `dados:exportar` são o maior buraco do inventário sem ticket: 10 das 101, e
nenhuma issue aberta traz importação ou exportação. Fica declarado aqui em vez de virar fase —
fase sem issue é lista de desejos.

**Duas previsões da revisão de 2026-08-24 morreram cumpridas, e vale registrar como:**
`precos:gerenciar` entrou com `/api/price-indexes` e `/api/table-prices`; `compras:editar` entrou
com `/api/purchase-requests` e `/api/purchase-orders`. Nenhuma das duas mudou de nome no caminho —
que é exatamente o que este arquivo existe para conseguir. **`servicos:editar` foi a previsão que
NÃO se cumpriu:** `/api/services` entrou sob `produtos:editar`, e a decisão está na descrição do
contrato (`CreateService`: "a mesma linha de corte de `products` e `catalog-lookups`… quem mexe no
CATÁLOGO que os documentos de todo mundo vão congelar"). Serviço e produto são o mesmo poder; a
ação separada teria sido checkbox sem diferença.

`orcamento:imprimir`, citada no corpo da #84, **entrou** com o caminho que a exige
(`GET /api/quotes/{id}/print`, api#163 fase B) — e é a primeira LEITURA filtrada por papel do repo.
Não é exigida por família de caminho: a matriz governa escrita, e pôr a ação na linha de
`/api/quotes` fecharia a família inteira para quem não a tem. Quem a confere é
`src/modules/impressao/rotas.ts`, e ela viaja em `PERMISSOES_DE_ACAO`.

**`pedidos:imprimir` entrou na fase C (`GET /api/orders/{id}/print`), e é permissão SEPARADA — não
uma segunda leitura da primeira.** Duas razões, e as duas são medidas: no legado `SisPermissao` é por
FORMULÁRIO, e orçamento e pedido são telas distintas com linhas distintas; e o pedido impresso
carrega a CONDIÇÃO DE PAGAMENTO com as parcelas, que o orçamento não traz — quem pode ver a proposta
não necessariamente pode levar para fora o papel que diz quanto o cliente ainda deve. **Nenhum
template de fábrica concede as duas**: papel montado por checkbox pode contê-las, `owner`/`admin`
as alcançam por serem papel de sistema, e é só.

**`impressao:configurar` ganhou uma terceira família, `/api/company-letterhead`** — o timbre. Mesma
ação porque é o mesmo poder: decidir como a empresa aparece no papel que sai porta afora. Aqui isso
é literal, e é a **primeira escrita deste repo numa tabela GLOBAL sem RLS**: `tenants` não tem
política nenhuma, então a linha da matriz e o `WHERE id = req.empresaAtiva` do módulo são as duas
únicas coisas entre um `PUT` e o timbre da vizinha. Nas outras famílias o banco seria a terceira.

## 3b. O catálogo de hoje — cada ação e o que a exige

Derivada de `PERMISSOES` e `MATRIZ`, e **conferida contra elas por igualdade** (§6): família que
entrar ou sair da matriz sem passar por aqui reprova. A coluna diz por onde a borda cobra a ação;
`não é por caminho` são as três exceções, que o handler confere com `req.poder`.

| ação | onde a borda a exige |
|---|---|
| `parceiros:editar` | `/api/partners` |
| `obras:editar` | `/api/works` |
| `orcamento:editar` | `/api/quotes` |
| `pedidos:editar` | `/api/orders` · `/api/deliveries` · `/api/picking-queue` |
| `crm:editar` | `/api/crm` |
| `tarefas:editar` | `/api/tasks` · `/api/todos` |
| `atividades:editar` | `/api/activities` |
| `produtos:editar` | `/api/products` · `/api/services` |
| `estoque:movimentar` | `/api/variants` |
| `depositos:gerenciar` | `/api/stock-locations` |
| `lookups:gerenciar` | `/api/catalog-lookups` |
| `pagamento:gerenciar` | `/api/payment-terms` · `/api/installment-policy` |
| `impressao:configurar` | `/api/label-layouts` · `/api/print-settings` · `/api/company-letterhead` |
| `venda:liberar-entrega` | `/api/orders/:id/items/:lineNumber/release` |
| `precos:gerenciar` | `/api/cost-profiles` · `/api/price-indexes` · `/api/table-prices` |
| `compras:editar` | `/api/purchase-orders` · `/api/purchase-requests` · `/api/purchases` |
| `venda:desconto-acima-do-teto` | não é por caminho |
| `venda:alterar-valor` | não é por caminho |
| `orcamento:imprimir` | não é por caminho |
| `pedidos:imprimir` | não é por caminho |
| `colaboradores:gerenciar` | `/api/employees` · `/api/roles` |
| `sistema:administrar` | `/api/employees/:id/commission-tiers` · `/api/orders/:id/participants` · `/api/labels` · `/api/commissions` · `/api/technical-reserves` · `/api/goods-receipts` · `/api/partners/:id/commission-tiers` · `/api/reports` · `/api/permissions` · `/api/projects` · `/api/dashboard` · `/api/platform/support-grants` · `/api/financial-titles` · `/api/financial-installments` · `/api/financial-settlements` · `/api/cash-movements` · `/api/cash-transfers` · `/api/bank-accounts` · `/api/cash-registers` · `/api/payment-modes` · `/api/tenants` |

**A última linha é a lista de espera, não uma permissão larga por escolha.**
`sistema:administrar` é a `PERMISSAO_RESERVADA`: família sem linha própria cai nela, e o efeito é
fechar (só `owner` e `admin` alcançam), nunca abrir. **Vinte** famílias ali dentro é vinte lugares
onde a granularidade do legado ainda não foi reproduzida — quatro delas (`/api/reports`,
`/api/permissions`, `/api/projects`, `/api/dashboard`) são leitura e não têm escrita a cobrar hoje.

**Onze → vinte na fase C do G10 (api#163), e as nove novas não são decisão deste trilho.** Elas
chegaram pela sincronização de contrato que publicou a impressão de pedido: ciclo de credencial/suporte
(`web#366`) e financeiro/caixa (G7). Nenhuma tem módulo no api e todas respondem 501. A linha na
matriz existe para dar **dono** à dívida — escolher aqui uma das ações existentes seria, por um
trilho de impressão, decidir quem mexe no caixa dos outros. Quem implementar troca a linha, e trocar
é uma linha. **Sem ela o efeito seria idêntico** (família sem linha cai na reservada); o que a linha
acrescenta é ficar VISÍVEL nesta tabela em vez de sumir num ramo de fallback.

## 4. Leitura por permissão — decisão do user, 2026-08-24

O catálogo declara, desde a fase 1, que **leitura não é filtrada por papel**: quem tem vínculo lê
tudo da empresa em que tem vínculo, e `Visualizador` existe para isso. Essa decisão foi tomada para o
CRUD, onde continua valendo, e nunca foi tomada contra o inventário de relatórios — porque o
inventário não tinha sido contado. Contado, ele diz que **41% do RBAC do legado é leitura**.

**Decidido: permissão de leitura por SEÇÃO de relatório, não por relatório.**

- Entram duas ações: **`relatorios:gerencial`** e **`relatorios:financeiro`**, cobrindo 27 das 69
  (DRE, Ponto de Equilíbrio, Situação Patrimonial, Custo por Venda, Ranking Profissional, Extrato
  Bancário, Resultado Financeiro, os dois fluxos de caixa e o acompanhamento de comissão).
- As outras 42 (Venda, Estoque, Compras, Etiquetas, CRM) continuam abertas a quem tem vínculo.
- **Não** é checkbox por relatório. O legado tinha 69 caixas porque tinha 69 formulários; o Cabinet
  tem 10 operações em `/api/reports`, e 69 caixas exigiriam granularidade que o contrato não publica.

Consequência de desenho, e ela não é linha nova na matriz: hoje `Exigencia.permissaoParaEscrever`
governa só ESCRITA, e a borda não consulta poder em nenhuma leitura. Cobrir relatório muda isso — a
borda passa a ter uma segunda coluna, e `classificar` deixa de responder `null` para o caso de
leitura. **Dona: #111**, que ainda não subiu. Enquanto ela não subir, as duas ações não existem: a
regra do §5 vale para elas como para qualquer outra.

**`orcamento:imprimir` não abriu essa porta**, e a distinção importa para quem for fechar a #111:
ela é conferida pelo HANDLER, com `req.poder`, e não pela borda. Cobrir `/api/reports` por seção
pede a segunda coluna na matriz; cobrir uma rota de impressão não pediu.

## 5. A regra que impede o catálogo de crescer sozinho

**Permissão sem caminho que a exija é fantasia de catálogo.** `tests/permissoes.test.ts` reprova:
toda ação em `PERMISSOES` tem de ser exigida por alguma família em `classificacao.ts` — ou, para as
exceções, por `PERMISSOES_FINAS` / `PERMISSOES_DE_ACAO`, e aí a bateria que mede o 403 é conferida
por caso. Por isso este arquivo lista ações que ainda **não** estão no código, e por isso ele não é
a fonte do código — é o contrário: quando a issue dona traz o caminho, ela acrescenta a ação **com o
nome que está aqui**, e a linha correspondente da §3 vira `✅` na mesma PR.

Duas coisas que este arquivo NÃO autoriza:

1. **Acrescentar ação porque o legado tinha a tela.** A tela do legado é evidência de que a ação
   existe no negócio, não de que o Cabinet a implementou. Sem caminho, sem ação.
2. **Renomear ação já em uso.** O contrato publica as chaves em `GET /api/permissions` e o front
   grava papel com elas. Renomear é migração de dado (`org_role_permissions`), não edição de lista.

## 6. Por que este arquivo tem bateria

Entre 24 e 25/08 o catálogo passou de 14 para 21 ações e este arquivo não mudou uma linha. Ele
continuou dizendo que `precos:gerenciar` e `compras:editar` faltavam (as duas já estavam servidas,
com três famílias cada), que `orcamento:imprimir` estava fora do catálogo (já era `PERMISSOES_DE_ACAO`),
e que `/api/services` esperava `servicos:editar` (entrou sob `produtos:editar`, e a decisão está na
descrição do contrato). Nada ficou vermelho: o arquivo que a fase 4 declara como fonte do NOME
estava mandando quem fechasse a #114 criar uma permissão que já existia.

`tests/catalogo-documentado.test.ts` fecha isso, e mede cinco coisas:

1. **§1 bate com `PERMISSOES.length`** — o número que qualquer leitor usa para saber se está lendo
   o catálogo de hoje.
2. **Estado da §3 bate com o catálogo** — `✅` exige que todas as ações da linha existam, `falta`
   que nenhuma exista, `parcial` que pelo menos uma de cada lado, `n/a` que a linha não cite ação.
   É a asserção que teria pegado o envelhecimento acima no dia em que ele aconteceu.
3. **§3b bate com `MATRIZ` por igualdade** — cada ação com o conjunto EXATO de famílias que a
   exigem, e as três exceções marcadas como tal. Família nova sem linha aqui reprova.
4. **A §3a não descreve nada que já existe** — ação prevista que entrou no catálogo tem de sair de
   lá, senão duas seções deste arquivo dizem coisas opostas sobre a mesma chave.
5. **Nenhuma chave inventada** — toda `modulo:acao` citada em qualquer lugar do documento ou está
   em `PERMISSOES`, ou está na §3a. Chave que não é nem uma coisa nem outra é typo, e typo neste
   arquivo é o dialeto que a fase 4 existe para impedir.

### As chaves que este arquivo cita e NÃO são ação

A regra 5 acima seria impossível de cumprir sem esta tabela: o documento precisa citar nomes que
não existem — é a metade do trabalho dele. Declarar cada um aqui é o que separa "exemplo" de
"typo", e a guarda usa esta lista, não uma isenção genérica.

| chave citada | por que não é ação do catálogo |
|---|---|
| `modulo:acao` | a FORMA da chave, não uma chave |
| `compras:gerenciar` | o dialeto que o cabeçalho usa como exemplo — o nome que a #162 **não** usou |
| `pedidos:comprar` | idem, o segundo exemplo do mesmo par |
| `servicos:editar` | previsão de 24/08 que não se cumpriu: serviço entrou sob `produtos:editar` (§3a) |

A guarda também sabe reprovar: os cinco modos são exercidos contra documentos de mentira, pelo
mesmo motivo de `tests/procedencia.test.ts` — guarda de PRESENÇA que deixa de achar o que procura
fica verde para sempre, e ninguém percebe.
