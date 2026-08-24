# ADR-015 — Estado da RT no documento: o que o legado carimbou, e o que não

- **Status:** ACEITO como resposta da FASE 0 do trilho G8. Não implementa nada — a FASE B
  (`0044`) já mergeou, e o que este documento faz é **registrar a investigação no repo que
  vai construir o resto**, corrigindo o que envelheceu.
- **Data:** 2026-08-24
- **Numeração:** `docs/adr-014-impressao-e-pdf.md` é a última na `main`; varredura por arquivo
  em branch remota (`git ls-tree origin/<branch> docs/`) não achou `adr-015` em lugar nenhum.
- **Issue:** `api#118` (FASE 0 do G8 — Comissões). Par no front: `web#328`, que fecha a mesma
  pendência escrita em `cabinet-erp-web/docs/legado/achados-exe-2026-08-11.md` §B.
- **Fonte:** `cabinet-erp-web/docs/legado/`, `main` `2a7236f` — extração do `SOFTLUX.exe` de
  2026-08-11 e catálogo `schema/bdprincipal-*.csv`.

---

## 0. Por que esta ADR existe, se a resposta já estava na issue

A FASE 0 foi respondida duas vezes na `api#118`: no corpo (22/08) e numa auditoria
independente do trilho web (24/08). O problema é **onde** ela mora e **o que ela já
contradiz**:

1. **A migração `0044` declara "O QUE A FASE 0 DECIDIU, E AQUI É LEI"** — e a perna de prova
   que ela cita foi refutada dois dias depois. `migrations/0044_participacao_e_comissao.sql`
   não pode ser editada (migração aplicada guarda sha256; correção é arquivo NOVO), e não há
   DDL a corrigir. Só sobra documento que a supere.
2. **A auditoria de 24/08 chegou DEPOIS do merge da `0044`** (PR #133, squash `f62601f`,
   23/08). Nada do que ela achou foi aplicado ao repo.
3. **Comentário de issue não é lido por quem abre o arquivo.** A `0044` vai ser lida por quem
   for implementar a rota, e ela cita a prova errada.

E, medindo a fonte de novo para escrever isto, **dois dos achados que estavam guiando a FASE A
não sobrevivem ao arquivo que os sustenta** (§4 e §5 abaixo). Um deles é o achado principal do
`web#328`.

---

## 1. A resposta, e ela não mudou

> **A RT automática do Softlux nunca teve estado na venda.** `Ven_RtAutomatico` e
> `Ven_RtCalcular` (colunas 40 e 41 da `Venda`, `bit` anulável, sem default) são órfãs:
> declaradas, lidas por um `select *` de tela de consulta, escritas por ninguém, sem controle
> em tela nenhuma. **Não existe flag de "RT automática" para portar.** O automático é
> propriedade do CÁLCULO — que no Cabinet mora no servidor, sobre venda fechada.

O que muda é o **argumento**, e ele importa porque é o que a próxima pessoa vai reusar.

---

## 2. O que foi medido, não suposto

| Fato | Onde | Valor |
|---|---|---|
| `Ven_RtAutomatico` no SQL literal do exe | `exe/sql-do-codigo.sql` + `exe/sql-por-tela.sql` | **0** |
| `Ven_RtAutomatico` nas rotinas do banco | `schema/bdprincipal-rotinas.sql` | **0** |
| `Ven_RtCalcular`, nos três corpora | idem | **0** |
| Controle de tela ligado às duas | `exe/formularios/` (142 DFMs salvos) | **nenhum** — só `TBooleanField` persistente de `select *` em `FrmCons_Orcamento.txt:221-223` |
| Gatilhos no banco inteiro | `schema/bdprincipal-gatilhos.csv` | **1**, em `Estoque_produto`. Nenhum na `Venda` |
| Rotinas de `bdprincipal` | `schema/bdprincipal-rotinas.sql` | todas `FUNCTION` escalar — no SQL Server não escreve em tabela |
| Linhas da `Venda` com a coluna vazia | medição de 2026-08-10 | **34.136** (toda a tabela) |

As três vias de escrita — aplicação, tela, servidor — estão fechadas, e o dado confirma.
Confiança **alta**.

### 2.1 A perna que caiu, e que a `0044` cita

A `0044` escreve: *"aparecem ZERO vezes no corpus completo de SQL do executável (2.137 SELECT ·
857 UPDATE · 666 INSERT · 129 DELETE): são colunas que o programa só sabe LER."*

**A contagem está certa; a inferência não.** Neste produto todo dataset é `TADOQuery`/
`TADOTable`, e o `UPDATE` de um dataset editável é **montado em runtime pelo provider ADO a
partir do `select *`** — nunca vira string no binário. Ausência de `UPDATE` literal é ausência
de evidência, não evidência de ausência. `FrmCons_Orcamento` é exatamente esse caso.

O que segura a conclusão é o trio da tabela acima: **UI sem editor** (o ADO não gera `UPDATE`
de coluna que ninguém tocou) · **servidor sem escritor** · **o dado**.

### 2.2 Ressalva de precisão, herdada

O dado de 34.136 linhas vazias é de `Ven_RtAutomatico`. **`Ven_RtCalcular` nunca foi consultada
no banco** (`docs/legado/README.md:478` lista só a primeira). A conclusão vale para as duas por
simetria de forma — colunas vizinhas, mesmo tipo, mesma ausência nos três corpora —, não por
medição das duas.

### 2.3 "Nenhuma tela mostra" vale sobre 20% das telas

A extração recuperou **713 formulários**, mas só **142 DFMs completos** foram salvos
(`exe/COMO-FOI-EXTRAIDO.md`). **`FrmRT`, `FrmOpc_reserva_tecnica`, `FrmCreditoIndicacao` e
`FrmTransfInd` — justamente as telas de participação — não estão entre eles.** A frase honesta
é "nenhuma das 142 telas cujo DFM foi salvo".

---

## 3. O ACHADO POSITIVO: três destinos na MESMA tabela, todos medidos

A pergunta de 11/08 era binária: *ou a coluna da venda não é alimentada pelo parâmetro, ou a RT
é aplicada sem registrar*. A resposta é melhor que as duas, e está no contraste.

O Softlux **tem** um mecanismo de "parâmetro que vale por documento". Quando ele quer isso, faz
quatro coisas juntas: cria a coluna no documento **mantendo o prefixo `Par_`** · roda backfill
`NULL → default` no deploy · mantém o parâmetro global como semente · e liga um controle na tela
de parâmetros. A `Venda` tem **seis** colunas `Par_`, e elas tiveram **três destinos
diferentes**:

| destino | coluna | par em `Paramentros` | backfill no deploy | lida no fluxo | controle na tela | valor medido |
|---|---|---|---|---|---|---|
| **carimbo vivo** | `Par_impostofixoRT` (Venda 77) | col. 210 | `sql-do-codigo.sql:490` + `:491` | **sim** — `:2722` e `:2726`, na query do lançamento de RT | `FrmParamentro.txt:3371` (`DisplayFormat #,##0.00`) | **0** (`config/paramentros.csv:208`) |
| **carimbo mudo** | `Par_impostofixoComissao` (Venda 78) | col. 211 | `:492` + `:493` | **não** — 2 ocorrências no exe, as duas são o backfill | `FrmParamentro.txt:4050` | **0** (`:209`) |
| **carimbo vivo** | `Par_ComissaoVincParc` (Venda 58) | col. 52 | **23** no SQL do exe (22 + 1) | sim | sim | **`N`** (`:50`) |
| órfã | `Ven_RtAutomatico` (Venda 40) | **nenhum** (o parâmetro se chama `Par_RTautomatico`, nome diferente) | **não** | **não** | **não** | vazia em 34.136 linhas |
| órfã | `Ven_RtCalcular` (Venda 41) | nenhum | não | não | não | não medida (§2.2) |

As outras três colunas `Par_` da `Venda` são `par_ParcelarVlAcima` (45), `par_VlMinParcela` (46)
e `par_QuantMaxParcela` (47) — **10** ocorrências cada (9 em `sql-do-codigo.sql` + 1 em `sql-por-tela.sql`), e não 12 como a auditoria contou.

### 3.1 A correção que isto impõe à auditoria e ao `web#328`

A auditoria de 24/08 e o corpo do `web#328` afirmam que **o mecanismo de carimbo "não foi
aplicado à RT"**. **Não é o caso, e o contra-exemplo é da própria RT:** `Par_impostofixoRT` é
carimbo completo — parâmetro, coluna homônima no documento, backfill par no deploy, leitura no
momento de lançar a RT, e editor na tela.

**O argumento fica mais forte com a correção, não mais fraco.** Antes era "o mecanismo existe
noutro domínio e a RT não o usou" — o que admite a resposta "então ninguém pensou nisso para a
RT". Agora é: **o mecanismo estava aplicado à RT, na mesma tabela, na coluna vizinha — e a flag
de automático mesmo assim não o recebeu.** Quem carimbou o imposto da RT no documento sabia
carimbar; não carimbou a flag porque a flag não era isso.

**E `Par_impostofixoComissao` proíbe o excesso oposto:** ter o carimbo completo não prova uso.
Ele tem coluna, backfill e editor, e **zero leituras**. Carimbo é evidência de intenção, não de
operação. Quem for portar mede a leitura, não a existência da coluna.

### 3.2 O parâmetro é global, biestável e sem histórico

O único `UPDATE` que toca `Par_RTautomatico` **desliga**: `sql-do-codigo.sql:414 update
Paramentros set Par_RTautomatico = 0`, dentro do lote de manutenção do deploy. O `True` medido
em `config/paramentros.csv:172` é posterior, religado pela tela. **Nem o parâmetro guarda o que
valia no dia da venda** — o que é, sozinho, razão suficiente para o Cabinet não pendurar
apuração nele.

---

## 4. CORREÇÃO MEDIDA: o regime de `principal` é simétrico, e a `0044` é mais restrita que o legado nos DOIS papéis

A auditoria de 24/08 (§5.4) afirmou: *"`MostrarAtendentes` abre CURSOR e concatena; `MostrarIndicacao`
usa subselect escalar, que em T-SQL estoura se voltar duas linhas. Logo: atendente principal é N
por documento; profissional principal é 1."* E concluiu que a FASE A precisa dizer qual regime
vale em cada papel.

**A fonte não diz isso.** `schema/bdprincipal-rotinas.sql`:

- `MostrarAtendentes` — linha **1088**, `DECLARE atendente CURSOR`, laço `WHILE @@FETCH_STATUS = 0`,
  concatenação com `' / '`.
- `MostrarIndicacao` — linha **1116**, `DECLARE atendente CURSOR`, laço `WHILE @@FETCH_STATUS = 0`,
  concatenação com `' / '`. **Mesmo cursor, mesmo separador, mesmo corpo.** Não há subselect
  escalar: `grep "Principal = 1"` em `bdprincipal-rotinas.sql` devolve **exatamente duas linhas**
  (`:1096` e `:1124`), as duas dentro de cursores.

E a simetria se repete fora das funções, com a defesa explícita:

```
exe/sql-por-tela.sql:3670  SELECT top 1 * from VendaAtendente  where … VenAten_Principal = 1
exe/sql-por-tela.sql:3673  SELECT top 1 * from VendaIndicacao  where … VenInd_Principal  = 1
```

`TOP 1` é o que se escreve quando a consulta **pode** voltar mais de uma linha e não importa
qual. O legado não tinha unicidade em nenhum dos dois papéis — ele se defendia no momento da
leitura.

**Consequência para o que já está mergeado.** A `0044` criou:

```sql
CREATE UNIQUE INDEX ux_order_participants_principal
  ON order_participants (tenant_id, order_id, role) WHERE is_principal;
```

Isso é **um principal por papel, por documento** — mais restrito que o legado nos DOIS papéis,
não em um. **Não é defeito, e não muda aqui**: "principal" com N ocupantes não significa nada, e
o legado pagava por isso com `varchar(200)` truncando nomes concatenados. Mas o comentário da
`0044` justifica o índice com o regime que a auditoria descreveu, e esse regime não existe.

**O risco é de MIGRAÇÃO, e é o que fica registrado:** ETL que trouxer documento legado com dois
`Principal = 1` no mesmo papel bate no índice. Os backfills do deploy inserem `1 AS principal`
uma linha por documento (`sql-do-codigo.sql:870-873`, `:965-967`), então o grosso deve ter um só
— mas `VendaAtendente` tem **37.707 linhas para 34.136 vendas**, e o excedente entrou pela tela,
que não impedia nada. **Quantos documentos têm dois principais é medição de DADO que a extração
não permite** (o dump tem catálogo e contagem, não linhas). É pergunta para o trilho de ETL
(PR `api#168`, `feat/etl-clientes`), não para esta ADR: a resposta certa lá é reduzir a um principal na carga e registrar
quantos foram, nunca afrouxar o índice.

---

## 5. A DÍVIDA QUE NINGUÉM REGISTROU: o imposto retido da RT não tem casa no modelo

Vem de graça do §3, e é dinheiro.

`Par_impostofixoRT` está na `Venda` porque o Softlux **congela a alíquota no documento** e a lê
ao lançar a RT (`sql-do-codigo.sql:2722`/`:2726`, na consulta que junta `VendaIndicacao` +
`Indicacoes` filtrando `VenInd_TpDoc = 'PRO'` e `ind_codigo`). Ou seja: o que o profissional
recebe é a participação **menos** um imposto fixo que valia no dia da venda.

No Cabinet, medido na `main`:

| onde | busca | resultado |
|---|---|---|
| `migrations/0044_participacao_e_comissao.sql` | `imposto\|tax\|withhold\|retenc\|liquido\|net_` | **nada** |
| `src/modules/comissoes/` (4 arquivos) | idem | **nada** |

`technical_reserves` guarda `product_cents` / `service_cents` / `total_cents`.
`commission_closing_entries` guarda `base_cents` / `percent` / `amount_cents`. **Tudo bruto.**
O fechamento gera título a pagar pelo valor cheio.

**Não é para consertar agora**, e o motivo é medido: `Par_impostofixoRT = 0` e
`Par_impostofixoComissao = 0` — a casa nunca operou com retenção. Mas o congelamento por
documento é a parte cara, e ela precisa existir **antes** do primeiro fechamento real, porque
alíquota que muda depois não pode reescrever apuração de ontem — exatamente o motivo de
`order_participant_tiers` congelar a faixa. **Fica como item da FASE A/B, não como dívida
esquecida num comentário de issue.**

---

## 6. Fórmula e eixos da apuração, conferidos

Da família `Venda{Ano,Mes,Trimestre,Semestre}Atendente` (`schema/bdprincipal-rotinas.sql:2253` e
seguintes). **Não existe equivalente por indicação/profissional** — o ganho do profissional saía
da tela `FrmRT`, um documento por vez. A assimetria é a razão de os dois lados divergirem no
legado, e é o argumento a favor de o Cabinet calcular os dois no servidor.

```
base  = Ven_TotalProd (Servico='N')  ou  Ven_Total (Servico='S')  ×  VenAten_Porcentagem/100
filtro= VenAten_TpDoc='PRO' · Emp_Codigo = 1 · Porcentagem > 0 · Ven_Situacao='A' · Ven_Tipo='P'
eixo  @ProjFechado: 'S' → Ven_DataConclusao IS NOT NULL · 'N' → IS NULL · 'A' → ambos
saída = valor_do_periodo − devolucoes_do_periodo
```

- **"Projeto fechado" é `Ven_DataConclusao`**, que não é `Ven_DataFechaVenda`. São duas datas.
- **`Emp_Codigo = 1` está fixo no código.** A apuração do legado só valia para a empresa 1. É
  defeito, não regra: aqui a empresa é o `tenant`, e vem do GUC.
- **Devolução é abatida pelo ano DA DEVOLUÇÃO**, não do documento — o legado escolheu competência
  de caixa. Ignora `Dev_migrado = 1`. O Cabinet tem de escolher a dele **explicitamente**.
- **O eixo `@Desconto = 'N'` nunca foi implementado**: o `CASE` só tem ramo para `'S'`.
- **O guard de NULL está quebrado**, e não numa função só: `IF @VLProjeto=NULL SET @VLProjeto=0`
  aparece em `bdprincipal-rotinas.sql:2244, 2347, 2437, 2544, 2649, 2768` — **seis vezes**.
  `= NULL` nunca é verdadeiro com `ANSI_NULLS ON`, então `RETURN @VlProjeto - @Vldevolucao`
  devolve `NULL`, que na tela vira branco em vez de zero. **Não portar a fórmula: reimplementar
  com base explícita.**
- **Duas BASES convivem.** A do atendente é o total do documento; a da RT bancada pelo fornecedor
  (`sql-por-tela.sql:13571`) é `SUM(VenPro_Quantidade × VenPro_VlUnitario)` **por item, agrupada
  por grupo de produto**. A faixa por grupo só fecha sobre a base por item — somar `Ven_Total` e
  ratear depois dá outro número quando há desconto por produto.
- **A query de devolução por grupo do `FrmRT` agrupa pela expressão inteira do valor**, não por
  `GrupoProduto_codigo`: devolve uma linha por valor unitário distinto em vez da soma do grupo.
  Quem reproduzir o caso real do DoD bate nisso — **o número "certo" do legado pode ser o número
  errado**, e vale combinar com o user qual das duas contas ele espera ver.

---

## 7. O que NÃO portar, e por quê

| não portar | razão medida |
|---|---|
| flag `rtAutomatic` no documento | §1 — nunca teve valor. Campo que a listagem não devolve nunca vira corpo de PUT; este nem valor teve |
| crédito do profissional (`CreditoIndicacao`) | **1** linha contra 1.212 RTs. Tem tela, não tem operação |
| comissão × parcela (`Par_ComissaoVincParc`) | medido **`N`** (`paramentros.csv:50`), e o rádio de modo de pagamento da RT (`P/L/C`, cuja 1ª opção é vincular RT ao recebimento) está `Visible = False`. As duas configurações de "pagar conforme o cliente paga" estão fora do ar. **Fora da fase 1** |
| a fórmula da apuração, literal | §6 — devolve `NULL` em vez de zero, em seis funções |
| `MesAno` do fechamento | mês é caso particular de período; guardar os dois deixa "qual manda?" para quem lê |

---

## 8. Consequências

**Para a `0044` (mergeada, imutável).** Nada de DDL muda. O que muda é a leitura do cabeçalho:
onde ele diz que a prova é a contagem de SQL literal, vale §2.1; onde ele justifica
`ux_order_participants_principal` pelo regime do legado, vale §4. Esta ADR é a errata.

**Para a FASE A (contrato, no `cabinet-erp-web` — serial, e não é nossa vaga).**

1. `participants[]` com `principal` — o regime é **um por papel**, decisão do Cabinet, não
   herança do legado (§4).
2. As faixas por grupo incidem sobre a base **por item × grupo** (§6), não sobre o total.
3. A consulta de ganhos precisa dos eixos medidos: pessoa · período · projeto fechado
   (`Ven_DataConclusao`) · com/sem serviço · empresa **do tenant**, nunca fixa (§6).
4. **Novo:** retenção da RT — congelada por documento, hoje com alíquota 0 (§5).
5. **Não pedir:** `rtAutomatic`, crédito do profissional, comissão × parcela (§7).

**Para o `web#328`.** O corpo da PR afirma que `Ven_RtAutomatico` "nunca foi o carimbo do
parâmetro" — **isso continua certo**. Mas o inventário de colunas `Par_` da `Venda` está
incompleto (faltam a 77 e a 78) e a frase "a RT ficou de fora do mecanismo" precisa virar "a RT
recebeu o carimbo do IMPOSTO e não o da flag" (§3.1). É o trilho web que emenda; a zona é dele.

**Para o ETL (PR `api#168`, `feat/etl-clientes`).** §4 — documento legado com dois `Principal = 1` no mesmo papel bate
no índice único. Reduzir na carga e **contar quantos**, nunca afrouxar o índice.

**Para o DoD da `api#118`.** Continua aberto no mesmo ponto: o caso real conferido pelo user,
que é o que fecha a confiança MÉDIA sobre o operador comparar contra o desconto. §6 acrescenta
que esse caso tem de dizer também qual conta de devolução por grupo o user espera.
