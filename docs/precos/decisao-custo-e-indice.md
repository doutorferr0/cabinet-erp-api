# Preço = Custo + Índice — material de decisão (D1)

- **Para:** o user (as decisões de §9 são dele) · **De:** trilho `api#231` (F1 — D1 Preços)
- **Data da medição:** 26/08/2026 · **Trilho de execução:** `api#232` (F2) e `api#114` (G9)
- **Status:** PROPOSTO. Nada aqui foi aprovado; o que já foi aprovado está marcado como tal em §0.
- **Zona desta entrega:** `docs/` apenas. Nenhuma linha de `src/`, `migrations/` ou `contracts/`
  foi tocada, e nenhuma das propostas de §8 foi escrita em lugar nenhum.

**Este arquivo não tem bateria que o cobre**, e é uma fraqueza conhecida: documento que ninguém
executa envelhece calado (foi o que aconteceu com `docs/catalogo-de-permissoes.md` entre 24 e
25/08). A defesa possível dentro da zona foi tornar as medições **reproduzíveis em um comando**:

```
node docs/precos/medir-legado.mjs [caminho para docs/legado/config do cabinet-erp-web]
```

Todo número dos §1 a §5 sai desse script, contra o dump de 11 anos de operação. Quem duvidar de
uma linha, roda. Quem mudar o modelo e não rodar, descobre tarde.

---

## §0 — O que mudou desde que a issue foi escrita (leia antes de tudo)

A `api#231` diz: *"A D1 nunca foi decidida e trava G9/#114."* Medido hoje contra a `main`: **isso
está vencido.** A D1 original foi decidida pelo user em **24/08** e as quatro decisões **já estão
no banco, no contrato e no código**:

| # | Decidido em 24/08 | Onde vive hoje |
|---|---|---|
| 1 | Índice é inteiro de **4 casas sobre 1** (`25600` = 2,5600), não percentual | `price_indexes.index_value` (`0082`) · `PriceIndexDto.indexValue` · `INDICE_NEUTRO` |
| 2 | `product_tenant.price_cents` continua **guardado**; o cálculo o alimenta | `0001` + `0082` (cabeçalho, decisão 2) |
| 3 | Tabela de preço por **(variante × fornecedor)** | `variant_table_prices` (`0082`) · `/api/table-prices/{variantId}` |
| 4 | `CHECK (index_value > 0)` — `1,0000` é válido | `ck_price_indexes_valor_positivo` (`0082`) |

E o módulo não está mais vazio. Medido em `67aa331`:

| Peça | Estado |
|---|---|
| Tabelas | `cost_profiles`, `price_indexes`, `variant_table_prices` — as três na `0082`, com o pacote de RLS completo |
| Contrato | **10 operações** de preço em 5 caminhos (`cost-profiles` ×5, `price-indexes` ×3, `table-prices` ×2) |
| Handlers | **as 10 respondem** — nenhuma está em `AINDA_SEM_HANDLER` de `tests/cobertura-do-contrato.test.ts` |
| Código | `src/modules/precos/` — `calculo.ts`, `custo.ts`, `perfis.ts`, `precificacao.ts`, `rotas.ts` |
| Permissão | `precos:gerenciar`, com as três famílias na matriz de `classificacao.ts` |
| Auditoria | as três tabelas em `ENTIDADES`, com linha própria para `/{id}/simulate` |
| Dado | ETL fase 3 (`api#194`) carrega perfis e índices de `docs/legado/config/` |
| Conferência | `scripts/etl/conferencia-precos.ts` — **41 de 41 casos ao centavo** em custo e lucro |

**Conclusão que reorienta esta issue:** não falta decidir o modelo — ele está de pé e rodando. O
que falta decidir são **três coisas que a implementação encontrou depois de pronta** (§3, §4, §5),
mais **duas perguntas comerciais** (§6, §7). São essas que travam a `api#232`, e nenhuma delas é
escolha de quem programa: as três primeiras mudam o **preço publicado ao cliente**.

---

## §1 — A fórmula, literal

Fonte primária: `cabinet-erp-web`, `docs/legado/schema/bdprincipal-rotinas.sql`. Duas procs,
`CalcularPorProduto` (linha 3013) e `CalcularProduto` (linha 3542), com o mesmo corpo — a segunda
recalcula o índice inteiro, a primeira uma linha só.

```
liquido   = Pre_Tabela − desc1..desc4 em CASCATA − créditos ICMS/PIS/COFINS
VENDA     = round(Pre_Tabela × Ipr_Indice, 2)        <- o ramo VIVO
            se Cus_cambio > 0: round(liquido × Ipr_Indice, 2)   <- ramo de câmbio
venda_liq = VENDA − (VENDA × Ipr_desconto / 100)
CUSTO     = liquido + embalagem + ipi + financeiro + frete + icms + outros
            + simples + cartao + custo_fixo + desc_custo
LUCRO     = venda_liq − CUSTO − com_interna − com_externa
```

Transcrito de `bdprincipal-rotinas.sql:3800-3805`:

```sql
if @Ipr_Indice > 0
BEGIN
 if  @Cus_cambio > 0
 set @vlvenda = round((@vl_com_desc * @Ipr_Indice),2)
 else set @vlvenda = round((@Pre_Tabela * @Ipr_Indice),2)
 end
```

Quatro fatos que a fórmula carrega, e que decidem tudo o que vem depois:

**1. O índice multiplica o preço de TABELA, não o líquido de compra.** A cascata e os créditos
entram no CUSTO; não empurram preço. Medido: os dois ramos dão resultados diferentes em **22 dos
376** índices, e nos 22 a venda que o legado gravou está mais perto do ramo da tabela em **22 de
22**. Ver §4.

**2. `Cus_cambio` é taxa de câmbio, não flag de importação.** Trinta linhas acima, em `:3717`:
`if @Cus_cambio > 0 set @vltabela = (@Cus_cambio * @vltabela)`. O ramo existe para fornecedor que
cota em moeda estrangeira: converte a tabela e, aí sim, aplica o índice sobre o líquido. Medido:
**0 de 385 perfis** têm `Cus_Cambio` preenchido, e **0 de 385** têm `Cus_Importacao > 0`. Em 11
anos, a Vertz nunca comprou fora.

**3. O índice é aplicado ANTES de qualquer imposto de saída.** É isto que permite o módulo de preço
existir sem a decisão do contador: `Cus_TributacaoICMS` ramifica em cinco valores distintos
(`SUBSTITUIÇÃO TRIBUTÁRIA` 317 · `(vazio)` 54 · `DIFERENCIAL DE ALÍQUOTAS` 8 · `ICMS NORMAL` 5 ·
`NÃO CALCULAR ICMS` 1), e os cinco vivem inteiros na linha do CUSTO.

**4. A chave do índice no legado é (fornecedor, NOME), e isso está declarado.**
`docs/legado/schema/bdprincipal-indices.csv`:

```
"Indice_preco","PK_Indice_preco","CLUSTERED","True","True","for_codigo","1","False"
"Indice_preco","PK_Indice_preco","CLUSTERED","True","True","Ipr_descricao","2","False"
```

E a proc confirma pela assinatura: `CalcularProduto(@CodFor int, @Indice varchar(20), @banco int)`
— a unidade de repreçamento é **(fornecedor, índice nomeado)**, não o fornecedor. Ver §3.

---

## §2 — O que o Cabinet já faz, hoje

| Rota | Método | Faz o quê |
|---|---|---|
| `/api/cost-profiles` | GET · POST | Perfil de custo do fornecedor: 4 descontos, 3 créditos, IPI/frete/embalagem/… |
| `/api/cost-profiles/{id}` | GET · PUT | |
| `/api/cost-profiles/{id}/simulate` | POST | Decompõe a conta: `CostSimulationDto` publica os 24 degraus, incluindo lucro e margem |
| `/api/price-indexes` | GET · POST | O multiplicador de venda, por fornecedor |
| `/api/price-indexes/{id}` | PUT | |
| `/api/table-prices/{variantId}` | GET · PUT | Preço de tabela por (variante × fornecedor); o PUT substitui a lista inteira |

O item do orçamento consome isso por `QuoteItemDto.calculatedUnitPriceCents`, resolvido em
`src/modules/precos/precificacao.ts`. As três famílias exigem `precos:gerenciar` para ESCRITA;
leitura é de quem tem vínculo com a empresa.

---

## §3 — DECISÃO A: a chave do índice (a que custa mais caro)

### O que foi medido

| | |
|---|---|
| Índices no legado | **376** (374 ativos) |
| Fornecedores distintos | **216** |
| Fornecedores com mais de um índice ativo | **84** |
| Desses, com valores de índice **divergentes** entre si | **83** |
| Maior número de índices num fornecedor só | **14** |
| Pares (fornecedor, perfil de custo) distintos | **376 de 376** — a relação índice↔perfil é 1:1 |
| Descrições distintas (`Ipr_descricao`) | **376 de 376** |

O schema de hoje guarda `UNIQUE (tenant_id, supplier_id)`, e o contrato diz o mesmo em voz alta:
*"Um índice por fornecedor por empresa"* (`PriceIndexDto.supplierId`). **O dado refuta os dois.** A
ILUMINAR tem quatro tabelas ativas com quatro multiplicadores diferentes — `ILUMINAR` 3,25 ·
`ILUMINAR ESPECIAL` 2,95 · `ILUMINAR PREÇO 2` 3,57 · `ILUMINAR SLOT / GAP` 3,20 — e um fornecedor
chega a ter **14**.

**Consequência aritmética:** com a chave de hoje, **entram 132 índices e ficam de fora 242** dos
374 ativos. Não é perda de dado marginal: é **65% da política de preço da operação**, e os 84
fornecedores ambíguos passam a não precificar nada (a variante sai com
`calculatedUnitPriceCents` nulo). O ETL se recusa a escolher uma das quatro linhas da ILUMINAR — e
está certo: escolher seria inventar preço.

Repare que o que distingue as quatro linhas é exatamente **`Ipr_descricao`**, e ela **não tem
coluna onde pousar** em `price_indexes`. Hoje o `POST` responde `409` com *"Este fornecedor já tem
índice nesta empresa"* (`src/modules/precos/rotas.ts:374`).

### E há uma segunda metade: quem escolhe QUAL índice

No legado, a linha de preço da variante nomeia o índice que usa. `Preco_Produto` (bdprodutos) tem
`Pre_Codindice nvarchar(40)` — texto, casando com `Ipr_descricao` —, além de `Pre_Fornecedor`. A
proc filtra por ele: `where ProdutosFornecedores.For_codigo = @CodFor and
Preco_Produto.Pre_Codindice = @Indice`. Ou seja: **duas variantes do mesmo fornecedor podem usar
índices diferentes**, e é assim que "SLOT / GAP" tem margem própria sem virar outro cadastro.

Em `variant_table_prices` a chave é `(tenant_id, variant_id, supplier_id)` e não há coluna de
índice. Enquanto a chave do índice for o fornecedor, isso não faz falta; se ela mudar, faz.

### As opções

**Opção 1 — deixar como está (um índice por fornecedor).** O ETL segue nomeando os 84
fornecedores excluídos, e alguém escolhe manualmente qual das N tabelas vale. *A favor:* zero
mudança de contrato, zero migração. *Contra:* 242 índices reais não migram; quem operava com
`ILUMINAR PREÇO 2` perde a política e descobre o preço errado no orçamento, não no CI. É a opção
que troca dado por conveniência.

**Opção 2 — a chave passa a ser (empresa, perfil de custo), e o índice ganha nome.**
`uq_price_indexes_supplier` vira `UNIQUE (tenant_id, cost_profile_id)`, `cost_profile_id` deixa de
ser nulável, e entra `price_indexes.name` (o `Ipr_descricao`). *A favor:* é a chave que o dado
descreve — 376 pares 1:1 — e os 376 índices cabem sem escolha arbitrária. *Contra:* muda o
contrato (PR no `cabinet-erp-web`), muda a `0082` por migração nova, e obriga a variante a dizer
qual índice usa (coluna nova em `variant_table_prices`, ou resolução pelo perfil do par). O perfil
deixa de ser opcional — hoje `costProfileId` nulo é caso legítimo declarado.

**Opção 3 — a chave é (empresa, fornecedor, nome), e o perfil segue opcional.**
`UNIQUE (tenant_id, supplier_id, name)`, espelhando `uq_cost_profiles_nome`. *A favor:* é
literalmente a PK do legado, mantém `costProfileId` nulável (fornecedor sem cascata continua
entrando sem perfil de zeros) e cabe os 376. *Contra:* o nome vira chave de negócio — renomear
"ILUMINAR PREÇO 2" mexe em identidade —, e continua faltando dizer qual índice a variante usa.

### Recomendação (de quem mediu, não decisão)

**Opção 3**, com a escolha do índice pela variante entrando junto: `variant_table_prices` ganha
`price_index_id` nulável, e "nulo" significa *o único índice ativo daquele fornecedor* — que é o
caso de 132 dos 216 fornecedores. A opção 2 tem uma chave mais limpa no papel, mas força um perfil
de custo obrigatório onde o legado tem centenas de fornecedores sem cascata nenhuma (medido:
**22 dos 385 perfis** têm algum dos quatro descontos; **363 não têm desconto nenhum**). Trocar 242
índices perdidos por 363 linhas de zeros obrigatórias é trocar um problema visível por um invisível.

→ **Pergunta 1 do §9.**

---

## §4 — DECISÃO B: o código publica hoje o ramo que nunca rodou

### O que foi medido

`src/modules/precos/calculo.ts:169` calcula assim:

```ts
export function precoDeVenda(f: FatoresDePreco): number {
  const { num, den } = liquidoExato(f)          // <- líquido: cascata + créditos
  return Number(arredondar(num * BigInt(f.indexValue), den * INDICE_NEUTRO_N))
}
```

Isso é o ramo `if @Cus_cambio > 0` — o de importação — **sem a conversão de câmbio que o legitima**
(`:3717`). É uma terceira conta: não é o ramo vivo e não é o ramo de câmbio inteiro.

| | |
|---|---|
| Perfis com `Cus_Cambio` preenchido | **0 de 385** |
| Índices em que os dois ramos dão resultado diferente | **22 de 376** |
| Nesses 22, a venda gravada está mais perto do ramo da **tabela** | **22 de 22** |
| Pior caso | `ITESTE`: tabela R$ 252,00 × 1,0 → **R$ 252,00** pelo ramo vivo, **R$ 86,91** pelo implementado (**−65,5%**) |

Os 22 divergentes são **exatamente** os índices cujo perfil tem desconto em cascata — medido: 22
de 22. Nos outros 354 não há cascata, os dois ramos empatam — e foi por isso que passou despercebido, inclusive pela conferência de ouro, que
mede custo e lucro (41 de 41 ao centavo) e não a venda.

**Isto não é preferência de modelagem: é preço publicado errado, para menos, em quem tem desconto
na nota.** O sintoma aparece na margem do fim do mês, não em teste nenhum.

### As opções

**Opção 1 — corrigir para o ramo vivo e não portar o câmbio.** `precoDeVenda` passa a
`round(tablePrice × index)`. `liquidoDeCompraCents` continua existindo — ele é entrada do CUSTO e
está certo. *A favor:* reproduz o legado em 376 de 376; uma linha muda. *Contra:* o dia em que a
Vertz importar, a conta não tem onde pôr o câmbio — mas isso é dívida declarada, não defeito.

**Opção 2 — corrigir e portar o câmbio junto.** Entra `cost_profiles.exchange_rate` (o
`Cus_Cambio`, `numeric` com 4 casas) e o ramo condicional. *A favor:* fidelidade total. *Contra:*
coluna, migração, campo no contrato e um ramo que **nunca executou em 11 anos** — comportamento sem
chamador não é medido por uso e quebra no primeiro dia em que for usado de verdade.

**Opção 3 — manter como está.** Só se a decisão for que o Cabinet **não** reproduz o legado e que o
preço de venda passa a sair do líquido de compra. Isso é mudança de política comercial, e o efeito
medido é preço até 65% menor nos itens com desconto em cascata.

### Recomendação

**Opção 1.** O câmbio entra no dia em que houver o primeiro fornecedor em moeda estrangeira, com o
dado dele na mão. O `divergido:` da migração é onde essa dívida fica visível.

→ **Pergunta 2 do §9.**

---

## §5 — DECISÃO C: o índice é entrada ou resultado?

### O que foi medido

| | |
|---|---|
| `Ipr_Indice == round(Ipr_vl_venda ÷ Ipr_vl_Tabela, 2)` | **375 de 376** |
| Índices que usam mais de 2 casas decimais | **0** (a coluna tem 4) |
| Distribuição | mín **1,00** · p25 **2,33** · mediana **2,56** · p75 **2,79** · máx **6,00** |

O `indice_preco.csv` grava entrada e saída da mesma conta, e a leitura é inequívoca: **o operador
digita o PREÇO DE VENDA; o índice é o quociente arredondado em duas casas.** A tela de "Índice de
Vl. de Venda" do legado é uma calculadora de margem, não um campo de multiplicador.

O Cabinet hoje faz o contrário: `PriceIndexWriteRequest.indexValue` é obrigatório e é a única
entrada. Quem quiser vender a peça de R$ 197,00 a R$ 640,25 tem de calcular 3,25 de cabeça.

### As opções

**Opção 1 — manter o índice como única entrada.** *A favor:* o modelo é o que está de pé; nada
muda. *Contra:* muda o hábito de quem vai operar. O erro de digitação em índice é silencioso (2,56
vira 25,6 e ninguém vê antes do orçamento).

**Opção 2 — aceitar os dois no mesmo corpo, guardando só o índice.** `PriceIndexWriteRequest`
ganha `targetSaleCents` e `referenceTablePriceCents` opcionais; quando vierem, o servidor deriva
`indexValue = round(venda ÷ tabela, 2)` e guarda **só o índice**. *A favor:* é o gesto do operador,
sem segunda fonte de verdade; `400` se vierem os dois e discordarem. *Contra:* dois caminhos para
o mesmo campo — e o arredondamento em 2 casas deixa a venda calculada de volta com centavos de
diferença do alvo digitado, que precisa ser mostrado na tela e não escondido.

**Opção 3 — guardar a venda-alvo e derivar o índice na leitura.** *A favor:* fidelidade máxima ao
gesto. *Contra:* a venda-alvo é de UMA peça de referência (`Ipr_produto` no legado); guardá-la
como se fosse a política transforma um exemplo em regra, e o dia em que a peça de referência sair
de linha o índice fica órfão. **Não recomendada.**

### Recomendação

**Opção 2**, com o arredondamento visível: a tela mostra "índice 3,25 → esta peça sai por R$
640,25" antes de gravar. É o que evita a diferença de centavos virar reclamação depois.

→ **Pergunta 3 do §9.**

---

## §6 — DECISÃO D: repreçamento, preço guardado e vigência

O que já foi decidido (24/08): `product_tenant.price_cents` é **guardado**, e repreçar é ação
explícita. Isso está de pé. O que não foi decidido é **o que acontece quando o índice muda**.

No legado: `CalcularProduto(@CodFor, @Indice, @banco)` recalcula e **grava** `Pre_Venda`,
`Pre_Custo`, `Pre_Lucro` em cada linha de `Preco_Produto` — o preço é material, não derivado em
tempo de leitura. E há histórico: existem as tabelas `Preco_Produto_Log` e `Indice_preco_log`.

No Cabinet, hoje: **não há rota de repreçamento** (nenhuma operação com `reprice` no contrato) e
**não há vigência** — `variant_table_prices`, `price_indexes` e `cost_profiles` nasceram sem
`starts_at`/`ends_at`, o que está declarado no `divergido:` das três (é a marca da leitura do
Medusa, que modela preço com vigência em linha própria). Trocar o índice hoje muda o preço dos
orçamentos **futuros**; os já emitidos guardam o valor que saiu, porque `quote_items` grava
`unitPriceCents`.

**As perguntas em aberto, e nenhuma é técnica:**

1. Repreçar é **em massa por índice** (o gesto do legado: "atualiza tudo desta tabela") ou por
   produto? O legado tem os dois — `CalcularProduto` e `CalcularPorProduto`.
2. Um repreço precisa de **data de vigência futura** ("a tabela nova vale a partir do dia 1º") ou
   vale no ato? Vigência muda as três tabelas; valer no ato não muda nenhuma.
3. Orçamento **aberto** (não convertido) acompanha o preço novo, ou congela o do dia em que foi
   feito? O legado tem "Atualizar Orçamento" como **permissão especial** — ou seja, lá é ato
   humano autorizado, não automático.

### Recomendação

Fase 1 sem vigência: repreço em massa por índice, no ato, com rastro de auditoria e sem tocar em
orçamento já emitido. Vigência é a dívida que a `0082` já declara e que só se paga quando houver
quem peça "preço novo a partir de tal dia" — sem esse pedido, ela é três colunas que ninguém lê e
uma consulta a mais em todo cálculo.

→ **Pergunta 4 do §9.**

---

## §7 — Quem vê margem, e os 16 índices em 1,0000

**Duas perguntas comerciais, não de modelagem.**

**(a) Margem.** `CostSimulationDto` já publica `profitCents` e `profitPercent`, hoje sob
`precos:gerenciar`. No legado, "mostrar margem de lucro por venda" é a **primeira linha de
`SisPermissaoEspecial`** — permissão separada, por pessoa. `venda:ver-margem` está fora do catálogo
de propósito (`src/core/auth/permissoes.ts:42`), com o motivo escrito: nenhum schema de venda
publica custo ou margem, e checkbox que não muda resposta nenhuma é permissão de mentira. **A
pergunta só existe quando a margem aparecer na tela de VENDA** — não é bloqueio da F2.

**(b) Os 16 índices em 1,0000.** Todos ativos. Parte é explicável — `VERTZ MARGEM APLICADA` já sai
com margem embutida, `VIA HF` é empresa do grupo, `NOTA FISCAL`/`ITESTE`/`ESTOQUE - ILUMINAR` são
pseudo-fornecedores. Sobram nomes de fornecedor real: `ALFILUX SEM IPI / ST`, `AMCP ELETRONICA`,
`DSGNSELO`, `FAS - ILUMINACAO`, `FASA`, `LIGHT`, `TELA TENSIONADA TRAN`, `TENSOFLEX`,
`WENTZ ILUMINAÇÃO`, `YPE`, `FORNECEDOR FABRICA`. Índice 1,0 = vender pelo preço de tabela do
fornecedor, isto é, **margem zero sobre a tabela**. Pode ser correto (a tabela já é o preço final
negociado) ou ser resíduo de cadastro. O `CHECK (index_value > 0)` aceita os dois; o ETL migra o
que estiver lá.

→ **Perguntas 5 e 6 do §9.**

---

## §8 — Draft das operações de contrato (prosa; o `openapi-v1.json` é do front)

Nada disto entra sem PR no `cabinet-erp-web`. A tabela é o pedido que o front receberia, e cada
linha **depende de uma resposta do §9** — por isso está agrupada por decisão.

### Se a Pergunta 1 for a Opção 3 (chave = fornecedor + nome)

| Onde | Mudança | Natureza |
|---|---|---|
| `PriceIndexDto` | `name: string` (o `Ipr_descricao`, ≤ 200) — obrigatório | **quebra**: `required` novo em schema existente |
| `PriceIndexWriteRequest` | `name: string` obrigatório | **quebra** |
| `PriceIndexDto.supplierId` | trocar a description: "Um índice por fornecedor" → "único por (fornecedor, nome)" | prosa |
| `VariantTablePriceDto` | `priceIndexId: string \| null` — qual índice esta tabela usa; nulo = o único ativo do fornecedor | aditivo |
| `VariantTablePricesWriteRequest.prices[]` | idem | aditivo |
| URN nova | `urn:cabinet:erro:indice-ambiguo` — 409 quando o fornecedor tem N ativos e a variante não nomeou qual | aditivo (hoje são 43 URNs, nenhuma de preço) |

`required` novo em schema que já existe é o modo de falha medido em `campo-obrigatorio-novo-derruba-com-500`:
a rota de índice passa a devolver 500 no api até o handler acompanhar. **As duas PRs (front e api)
precisam ser planejadas juntas**, e a do api tem de mergear logo depois do `sync:contract`.

### Se a Pergunta 2 for a Opção 1 (só o ramo vivo)

Nenhuma mudança de contrato. É correção de `src/modules/precos/calculo.ts` + casos de bateria
copiados dos 22 índices divergentes. **Cabe inteira na `api#232`.**

### Se a Pergunta 3 for a Opção 2 (aceitar a venda-alvo)

| Onde | Mudança | Natureza |
|---|---|---|
| `PriceIndexWriteRequest` | `targetSaleCents: integer \| null` e `referenceTablePriceCents: integer \| null` | aditivo |
| `PriceIndexWriteRequest.indexValue` | passa a opcional — **exigido só quando o par acima não vier** | **quebra branda** (deixar de ser `required` não derruba cliente; derruba o servidor se ele não validar o par) |
| `PriceIndexDto` | `derivedFromSale: boolean` — para a tela dizer de onde o número saiu | aditivo |
| URN nova | `urn:cabinet:erro:indice-sem-base` — 400 quando não veio índice nem o par completo | aditivo |

### Se a Pergunta 4 abrir repreçamento

| Onde | Mudança | Natureza |
|---|---|---|
| `POST /api/price-indexes/{id}/reprice` | recalcula todas as variantes que usam este índice; devolve quantas linhas mudaram e o total antes/depois | caminho novo |
| `RepriceResultDto` | `affectedVariants`, `unchangedVariants`, `previewOnly` | schema novo |
| `RepriceRequest` | `previewOnly: boolean` — repreço em massa sem simulação é ação sem volta | schema novo |
| `ENTIDADES` (api) | linha **própria** para `/api/price-indexes/:id/reprice` → `variant_table_prices` | obrigatório: sem ela o rastro deriva `update` na tabela errada |
| `classificacao.ts` (api) | o caminho herda `precos:gerenciar` do prefixo `/api/price-indexes` — **conferir**, porque a matriz casa por prefixo e não vê herança de sub-recurso | obrigatório |

---

## §9 — As perguntas que só o user responde

> Cada bloco termina em `RESPOSTA:`. Marcar uma opção ou escrever outra. Onde a resposta for
> "depende", o que se precisa é do critério, não do caso.

### Pergunta 1 — Um fornecedor pode ter mais de uma tabela de preço?

O legado diz que sim: 84 fornecedores com múltiplos índices ativos, um deles com 14. A ILUMINAR tem
`ILUMINAR`, `ILUMINAR ESPECIAL`, `ILUMINAR PREÇO 2` e `ILUMINAR SLOT / GAP`, com multiplicadores
3,25 / 2,95 / 3,57 / 3,20. Manter a chave de hoje descarta **242 dos 374 índices ativos**.

- [ ] **1a.** Sim — chave `(empresa, fornecedor, nome)`, os 376 migram *(recomendada)*
- [ ] **1b.** Sim — chave `(empresa, perfil de custo)`, o perfil passa a ser obrigatório
- [ ] **1c.** Não — um por fornecedor; alguém escolhe manualmente qual das N vale, e os outros 242 morrem

**Se 1a ou 1b:** como a variante diz qual índice usa?
- [ ] coluna `priceIndexId` na tabela de preço da variante, nula = o único ativo do fornecedor *(recomendada)*
- [ ] o índice sai do perfil de custo do par (variante, fornecedor)

**RESPOSTA:**

### Pergunta 2 — O preço de venda multiplica a TABELA ou o líquido de compra?

O legado multiplica a tabela em 376 de 376. O Cabinet hoje multiplica o líquido, e em 22 índices
isso dá preço **até 65,5% menor** (ITESTE: R$ 252,00 → R$ 86,91). São os itens com desconto em
cascata na nota.

- [ ] **2a.** Tabela — corrigir para o ramo vivo, sem portar câmbio *(recomendada)*
- [ ] **2b.** Tabela — corrigir e portar `Cus_Cambio` junto, para importação futura
- [ ] **2c.** Líquido — o Cabinet muda a política de propósito, e o preço cai nesses 22 casos

**RESPOSTA:**

### Pergunta 3 — Quem cadastra digita o índice ou o preço de venda?

Em 375 de 376 linhas, `Ipr_Indice` é `round(venda ÷ tabela, 2)`: quem opera digitava a venda. O
Cabinet hoje só aceita o índice.

- [ ] **3a.** Os dois — a tela aceita venda-alvo e deriva o índice; guarda só o índice *(recomendada)*
- [ ] **3b.** Só o índice — mantém como está
- [ ] **3c.** Só a venda-alvo — o índice vira campo derivado, calculado na leitura

**RESPOSTA:**

### Pergunta 4 — Como se repreça, e o que acontece com orçamento aberto?

- [ ] **4a.** Em massa por índice, valendo no ato, sem vigência; orçamento emitido não muda *(recomendada para a fase 1)*
- [ ] **4b.** Em massa, com **data de vigência** ("vale a partir de") — muda as três tabelas
- [ ] **4c.** Só por produto, um a um

**E o orçamento ainda ABERTO:**
- [ ] congela o preço do dia em que foi feito (é o que acontece hoje)
- [ ] acompanha o preço novo automaticamente
- [ ] só muda se alguém mandar, sob permissão — como o "Atualizar Orçamento" do legado

**RESPOSTA:**

### Pergunta 5 — Os 16 índices em 1,0000 estão certos?

Vender pelo preço de tabela do fornecedor = margem zero sobre a tabela. Onze são fornecedor real:
`ALFILUX SEM IPI / ST`, `AMCP ELETRONICA`, `DSGNSELO`, `FAS - ILUMINACAO`, `FASA`, `LIGHT`,
`TELA TENSIONADA TRAN`, `TENSOFLEX`, `WENTZ ILUMINAÇÃO`, `YPE`, `FORNECEDOR FABRICA`.

- [ ] **5a.** Está certo — a tabela desses já é o preço de venda; migrar como está
- [ ] **5b.** É resíduo — migrar mas **marcar para revisão**, com um relatório de "índices em 1,0"
- [ ] **5c.** Corrigir na migração para um valor que eu informo:  ______

**RESPOSTA:**

### Pergunta 6 — Quem pode ver a margem?

Hoje `CostSimulationDto` (lucro e margem) exige `precos:gerenciar` — a mesma permissão de quem
edita perfil e índice. No legado, "mostrar margem de lucro por venda" era permissão **separada, por
pessoa**. Só vira decisão quando a margem aparecer na tela de venda; a F2 não depende disto.

- [ ] **6a.** `precos:gerenciar` basta — quem mexe em preço vê margem
- [ ] **6b.** Permissão própria (`venda:ver-margem`) no dia em que a venda publicar margem
- [ ] **6c.** Ninguém vê margem na tela de venda; margem é relatório

**RESPOSTA:**

---

## Anexo A — Procedência de cada medição

| Afirmação | Fonte | Como conferir |
|---|---|---|
| 376 índices, 216 fornecedores, 84 ambíguos, 242 fora | `docs/legado/config/indice_preco.csv` (web) | `node docs/precos/medir-legado.mjs`, §1 |
| Chave do legado = `(for_codigo, Ipr_descricao)` | `docs/legado/schema/bdprincipal-indices.csv` (web) | `grep PK_Indice_preco` |
| Os dois ramos e os 22 divergentes | `bdprincipal-rotinas.sql:3800-3805` + os dois CSVs | script, §2 |
| `Cus_Cambio` é taxa de câmbio | `bdprincipal-rotinas.sql:3717` e `:3187` | leitura direta |
| 0 de 385 perfis com câmbio ou importação | `custo.csv` | script, §2 |
| Índice derivado em 375 de 376 | os dois CSVs | script, §3 |
| Densidade das colunas do perfil | `custo.csv` | script, §4 |
| `Pre_Codindice` nomeia o índice na variante | `bdprodutos-colunas.csv` + `rotinas.sql:3163` | leitura direta |
| 10 operações de preço, todas com handler | `contracts/openapi-v1.json` + `tests/cobertura-do-contrato.test.ts` | `AINDA_SEM_HANDLER` não cita nenhuma |
| 43 URNs, nenhuma de preço | `contracts/openapi-v1.json` | `grep -o 'urn:cabinet:erro:[a-z-]*' \| sort -u` |
| As quatro decisões de 24/08 | memória `projetosClaude/vertz-erp`, `next-task.md` (G9 metade VENDA) | — |

Os CSVs do legado **não estão neste repositório** — vivem em `docs/legado/config/` do
`cabinet-erp-web`. É a exceção medida à nota de que `docs/legado/` seria "catálogo e contagem, não
dado": vale para `schema/`, não para `config/`.

## Anexo B — O que cada resposta destrava

| Resposta | Destrava |
|---|---|
| **P1** | `api#232` (F2) inteira: migração da chave, PR de contrato no web, ETL dos 242 índices presos, e o par com `api#181` (ETL de produto) |
| **P2** | Correção de `calculo.ts` — cabe na `api#232`, sem contrato. **É a única que conserta preço errado hoje em produção futura** |
| **P3** | Formulário de índice no web; sem ela a tela nasce pedindo um número que ninguém calcula de cabeça |
| **P4** | O trilho de repreçamento (P11/G10) e a decisão de vigência das três tabelas |
| **P5** | O ETL de índices deixa de ter caso ambíguo silencioso |
| **P6** | Nada hoje. Entra quando a venda publicar margem — está registrada para não se perder |

**Sem P1 e P2 a `api#232` não deveria abrir:** as duas mudam o número que a rota de preço devolve,
e implementar em cima delas é escrever teste que congela o valor errado.
