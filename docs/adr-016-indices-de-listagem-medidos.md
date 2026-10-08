# ADR-016 — Índices das listagens servidas: a medição de 2026-08-25 e o que ela recusou

- **Status:** ACEITO. **Nenhum índice novo entra.** O que entra é uma linha em
  `src/core/listagem/filtro.ts` — a medição mostrou que o índice que faltava já existia e
  estava sendo afastado pela própria consulta.
- **Data:** 2026-08-25
- **Numeração:** `adr-015` é a última em qualquer branch VIVA — varredura por
  `git ls-tree` em todas as 30 referências de `refs/remotes/origin`, não só na `main`
  (branch de outro agente carrega número que a `main` não vê). Nenhuma migração foi
  consumida: sem índice novo, não há `NNNN` a reservar.
- **Antecessoras:** `migrations/0033_indices_de_listagem.sql` (cinco índices, 22/08) e
  `migrations/0049_indice_de_relatorio.sql` (um índice, 22/08). Esta ADR é a terceira
  rodada da mesma pergunta, contra um repositório que desde então dobrou de tamanho:
  **44 listagens servidas hoje**, contra as 13 da `0033`.

---

## 1. O que foi medido, e por que o resultado é confiável

Toda listagem paginada do contrato foi exercitada **por HTTP** — Fastify, glue, borda,
sessão real e empresa declarada —, o SQL da lista foi capturado no driver e reexecutado com
`EXPLAIN (ANALYZE, BUFFERS)` **pelo papel de runtime, dentro de `comEmpresa`**: transação
aberta, GUC da empresa declarado, políticas valendo. SQL copiado para um `psql` roda como
outro papel, sem RLS, e mede outra coisa — é a armadilha nº 1 que a `0033` já tinha pago.

- **46 listagens paginadas** no contrato; **44 servidas** (`ListGoodsReceipts` e
  `ListLabelLayouts` respondem 501 e estão em `AINDA_SEM_HANDLER`).
- **184 casos** medidos: base · `q` · duas ordenações · um `eq` por campo filtrável · uma
  faixa por campo de data. **Duas rodadas por caso** — uma rodada só não distingue ganho de
  ruído.
- **Par local próprio, inflado a 906.279 linhas**, VERTZ 80% / VIAHF 20%: 150k atividades,
  125k movimentos, 100k linhas de pedido, 75k orçamentos, 60k contatos, 50k pedidos, 50k
  participações, 37k oportunidades, 30k parceiros, 25k entregas, 25k ordens de compra.

Três detalhes de método que mudaram conclusão, e ficam registrados porque a próxima rodada
vai esbarrar neles de novo:

1. **A whitelist de `filters` sai do próprio 400**, não da prosa do contrato. Ler os campos
   entre crases da descrição trazia `q`, `filters` e `sortBy` — palavras do texto, não
   campos — e cada uma virava um caso 400 que não media plano nenhum.
2. **O valor do filtro sai da primeira linha da própria listagem.** Filtrar por valor
   inventado mede a varredura mas não mede o ganho: com índice, o plano acharia zero linha e
   pareceria rápido por não ter o que ler. O caso que interessa é achar UMA linha entre 75.000.
3. **Relatório com `from` e `to` iguais recorta um dia.** Os dez relatórios respondiam em
   0,3 ms medindo conjunto vazio; com a janela de três anos que a tela oferece, custam de
   28 ms a 188 ms.

## 2. O que ENTRA: o cast que afastava um índice existente

`/api/quotes?filters=[{"field":"number","operator":"eq"}]` custava **44 ms lendo 75.005
linhas para devolver UMA**, com `ix_quotes_tenant_number` — que existe desde a `0016` —
fora do plano. O motivo estava no `EXPLAIN`:

```
Seq Scan on quotes q  (actual time=0.019..39.332 rows=1 loops=1)
  Filter: ((number)::numeric = '1'::numeric)
  Rows Removed by Filter: 75004
```

`filtro.ts` convertia **os dois lados** para `numeric`. Coluna convertida não é alcançável
por índice: o `bigint` do índice e o `numeric` da comparação não são o mesmo tipo, e quem o
Postgres promove é a coluna. A correção é do lado DIREITO — valor inteiro vira `bigint`, e a
coluna fica intacta nos três casos que o repositório tem: `bigint = bigint` usa o índice,
`integer = bigint` tem operador nativo e também usa, e `numeric(18,3) = bigint` converte o
lado direito, que é o barato.

| caso | antes | depois |
| --- | --- | --- |
| `/api/quotes` filtro `number eq` | 44,0 / 40,1 ms · Seq Scan, 75.005 lidas | **0,0 ms** · `uq_quotes_number` |
| `/api/orders` filtro `number eq` | 32,1 / 31,6 ms · Seq Scan, 50.003 lidas | **0,0 ms** · `uq_orders_number` |

Valor com casa decimal continua em `numeric` — ali a promoção é inevitável, e era o
comportamento de antes: quem digita `1500.5` no campo de número procura o que não existe, e
a resposta disso é lista vazia, não erro.

**A guarda é `tests/filtro-alcanca-indice.test.ts`, e ela sabe ficar vermelha.** Sem a
correção, dois dos três casos reprovam. O teste mede o PLANO — quantas linhas foram lidas e
descartadas —, não a string de SQL montada: conferir a string seria escrever a implementação
duas vezes, e ela passaria com qualquer outro cast que também afastasse o índice. Ele semeia
2.000 orçamentos porque abaixo disso todo plano é Seq Scan e o planner está certo.

## 3. O que NÃO entra — oito candidatos criados, medidos e derrubados

Cada um foi criado no par local inflado, medido em duas rodadas com e sem o índice, e
removido. **Sete não foram sequer adotados pelo planner.**

| candidato | adotado? | veredito |
| --- | --- | --- |
| `quotes (tenant_id, (number::numeric))` | não | o cast não é o caminho; ver §2 |
| `orders (tenant_id, (number::numeric))` | não | idem |
| `activities (tenant_id, due_date)` | não | 201 ms → 190 ms, Seq Scan nos dois; ver §4 |
| `quotes (tenant_id, sem_acento(project_name))` | não | regra da `0033`, reconfirmada |
| `partner_tenant (tenant_id, active)` | não | booleano quase sempre `true` |
| `works (tenant_id, active)` | não | idem |
| `crm_opportunities (tenant_id, stage_changed_at)` | não | a `0033` já reprovara |
| `quotes (tenant_id, expires_at)` | **sim** | adotado e recusado assim mesmo — abaixo |

**`quotes.expires_at` é o único caso em que a decisão foi de julgamento, não de medida.** O
índice é adotado e o plano muda de verdade: `Seq Scan` lendo 75.005 linhas vira `Index Scan`
lendo 268. Ele foi recusado por dois motivos somados:

- **O ganho de tempo é de 3 ms** (12,6/12,6 → 8,8/8,5 ms), nos três recortes que a tela faz
  — próximos 30 dias, próximo ano, "a partir de hoje". A tabela inteira cabe em cache; o
  resto do custo é a junção com `works` e a janela.
- **A seletividade de 0,36% é artefato da semeadura, não do negócio.** As datas de
  vencimento foram distribuídas em 900 dias por este script; a `0033` mediu o mesmo índice
  com 27% e reprovou. Não há dado do legado sobre como os vencimentos se distribuem de
  verdade, e inverter uma decisão anterior com base numa distribuição que eu mesmo inventei
  ao semear seria trocar uma medição por outra igualmente arbitrária.

Se algum dia houver dado real de vencimento — ou se a grade de orçamentos passar a abrir
filtrada por vencimento —, este é o primeiro candidato a remedir.

## 4. O que continua caro, e por que não é problema de índice

Os 27 casos acima de 100 ms se dividem em três famílias, **nenhuma delas com conserto no
schema**:

1. **`q` (busca livre) é o mais caro do sistema** — `/api/quotes?q=` custa 285 ms,
   `/api/orders?q=` 187 ms, `/api/partners?q=` 172 ms. `q` vira `LIKE '%trecho%'`, que btree
   não indexa em posição nenhuma: precisaria de GIN com `pg_trgm`, e extensão é objeto do
   BANCO, criada no passo de superusuário — o mesmo motivo pelo qual `unaccent` mora em
   `scripts/preparar-banco.sql`. Fora de qualquer migração, de propósito.
2. **`sem_acento` sob RLS continua inalcançável, e isto foi reconfirmado.**
   `/api/quotes?filters=projectName eq` descarta 30.002 linhas por worker num `Filter:` para
   achar uma. A função é IMMUTABLE mas **não é LEAKPROOF**, e o Postgres não pode avaliá-la
   antes do qual da política. A regra da `0033` vale igual, quatro meses e trinta migrações
   depois.
3. **`count(*) OVER ()` é o teto de toda listagem grande, e o índice não o alcança.**
   `/api/activities` sem filtro nenhum custa 183 ms, e o `EXPLAIN` mostra onde:

   ```
   WindowAgg (actual time=122.242..149.792 rows=120005)   temp read=3887 written=2076
     -> Seq Scan on activities (actual time=0.014..63.424 rows=120005)
   Sort: top-N heapsort  Memory: 51kB   -> rows=50
   ```

   A janela não tem partição: ela consome as 120.005 linhas — **derramando 30 MB em disco
   temporário** — antes de emitir a primeira, e só então o `LIMIT 50` recorta. O `Sort` que
   sobra é top-N de 51 kB, barato. Foi por isso que o índice de ordenação testado não foi
   adotado: ler 80% da tabela por índice é mais caro que varrer, e o planner está certo.
   **Quem quiser essas páginas mais rápidas mexe na janela, não no schema** — e isso é
   decisão de contrato, porque o `total` de `{rows,total}` é ele que exige.

## 5. Como refazer a medição

Os scripts não estão versionados de propósito — são ferramenta de uma rodada, e ferramenta
versionada que ninguém roda envelhece calada. O caminho está descrito aqui e leva ~20 min:

1. Postgres próprio numa porta livre (**não** o de dev na 5433, que é de outro agente e
   responde com o schema de ontem), `scripts/preparar-banco.sql` como superusuário,
   `migrar`, `runtime`, `semear-dev`.
2. Inflar por CLONAGEM das linhas do seed — clonagem preserva CHECK e FK por construção —,
   variando id, colunas de unicidade, datas e as FKs que a listagem usa como recorte.
   **Sortear FK é JOIN com tabela temporária numerada**: `(SELECT ... OFFSET (g % n) LIMIT 1)`
   e `array_agg` dentro do `SELECT` são correlacionados por linha, e a carga de 60.000 filhos
   não termina — foram duas tentativas de 20 minutos até essa forma.
3. Capturar o SQL no driver durante um `app.inject`, e reexecutá-lo com `EXPLAIN` pelo papel
   de runtime dentro de `comEmpresa`.
4. Duas rodadas por estado, sempre. Criar o índice, medir, **derrubar o índice**, medir de novo.
