# A prova negativa e o piso — protocolo de re-medição

Referência de trilho. Lê isto quem for **criar tabela por empresa**, **mexer em
`tests/isolamento.test.ts`**, **rebasear uma branch que já mexeu no piso** ou **ver o CI cobrar
número novo em `MODOS`**.

A regra de uma linha: **o piso é MEDIDO, nunca calculado.** Todo o resto deste arquivo é a
explicação de por que a alternativa — somar o seu delta ao piso do vizinho — acerta com
frequência e erra calada.

Onde cada coisa mora:

| coisa | lugar |
| --- | --- |
| o número de hoje | `MODOS`, em `scripts/prova-negativa.mjs` |
| a bateria medida | `tests/isolamento.test.ts` |
| as sabotagens | `tests/apoio/banco.ts` (`CABINET_SABOTAGEM`) |
| o job do CI | `prova-negativa`, em `.github/workflows/ci.yml` |
| a obrigação | `CLAUDE.md`, garantia de isolamento, item 5 |
| o protocolo | este arquivo |

## 1. O que o piso é, e o que ele conta

`pnpm test:prova-negativa` roda `tests/isolamento.test.ts` **duas vezes**, cada vez contra um
banco sabotado de um jeito diferente, e conta pelo **reporter JSON do vitest** quantos casos
ficam VERMELHOS. Verde = os dois modos derrubaram **exatamente** o número gravado em `MODOS`.

Três consequências que mudam como se lê o resultado:

- **A unidade é o CASO (`it`), não o `expect`.** Um caso com cinco asserções conta 1. Escrever
  mais `expect` dentro de um caso existente não move o piso.
- **A conferência é por IGUALDADE.** Abaixo do piso reprova por perda de cobertura; acima
  também reprova, pedindo o número novo no MESMO commit. Aviso que não reprova envelhece — os
  10 e 17 que a memória do projeto guardava sobreviveram a cinco migrações valendo 22 e 31.
- **O piso mede o que a bateria TEM, não o que ela deveria ter.** Tabela por empresa sem caso
  próprio não derruba o piso: ela some. Foi assim que `order_installments` atravessou nove
  migrações coberta pela varredura de catálogo (RLS, `FORCE`, 4 políticas) e descoberta pelo
  RECORTE (api#140). **Varredura confere política; piso confere largura; nenhum dos dois
  confere ausência.**

## 2. Os dois modos desligam travas DIFERENTES

| modo | o que desliga | o que continua de pé |
| --- | --- | --- |
| `rls-off` | a **política**: `DISABLE ROW LEVEL SECURITY` em toda tabela por empresa | `GRANT`, FK, índice único, `CHECK` |
| `sem-force` | a política **na prática**: tabelas só com `ENABLE`, e a app conectando como **DONO do schema** | FK, índice único, `CHECK` |

`sem-force` é o modo mais largo, e não por acaso: o dono do schema passa por cima da política
**e do `GRANT`**. É por isso que o piso dele é sempre maior — hoje 103 contra 76 —, e é essa
diferença que dá nome ao que cada caso mede.

Nenhum dos dois desliga integridade referencial. Isso é o eixo do §3.

## 3. O que sobe o piso, e em qual modo

Tabela nova por empresa entra com um punhado de casos em `tests/isolamento.test.ts`. **Nem todos
contam para o piso**, e quais contam se decide pela pergunta única: *quem recusa a linha
intrusa — a política, ou outra coisa?*

| o caso mede | quem recusa | sobe em `rls-off` | sobe em `sem-force` |
| --- | --- | --- | --- |
| leitura recortada (`USING` do SELECT) | política | ✔ | ✔ |
| `INSERT` em nome da outra empresa (`WITH CHECK`) | política | ✔ | ✔ |
| `UPDATE` que alcança a linha alheia (`USING`) | política | ✔ | ✔ |
| `DELETE` que apaga a linha alheia | política | ✔ | ✔ |
| **FK COMPOSTA** — filho pendurado em pai alheio, ou origem alheia | chave estrangeira | ✘ | ✘ |
| **índice único / PK composta** — "o mesmo código nas duas empresas" | unicidade | ✘ | ✘ |
| **append-only por `GRANT`** — `UPDATE`/`DELETE` que o runtime não tem | privilégio | ✘ | ✔ |
| **`GRANT` que nunca concedeu `DELETE`** (perfil se desativa, não se apaga) | privilégio | ✘ | ✔ |
| **tabela NACIONAL ou compartilhada** — "as duas empresas veem a mesma 5102" | desenho (ausência de recorte) | ✘ | ✘ |

Duas notas que a leitura ingênua erra:

- **`UPDATE` e `DELETE` só viram eixo onde o `GRANT` os concede.** Tabela append-only não tem
  como exercitar o `USING` da política de UPDATE — o que a fecha para o vizinho é o privilégio,
  e privilégio cai só em `sem-force`.
- **A asserção do CATÁLOGO (grupo 5) já está dentro do piso e não sobe com tabela nova.** Ela é
  UM caso que descobre a lista no `pg_class` e reprova no primeiro `relrowsecurity`/
  `relforcerowsecurity` errado; nas duas sabotagens ela já estava vermelha antes da sua
  migração. Comentário histórico que soma "o caso de catálogo, que passa a cobrar `FORCE` em N
  tabelas a mais" está contando duas vezes o mesmo vermelho.

**A ASSIMETRIA entre os modos é conferência grátis.** Subida igual nos dois = casos de política
pura. Subida só em `sem-force` = privilégio. Subida em nenhum = integridade. Se a sua conta e a
medição discordarem, é a conta que está errada — mas descobrir POR QUE ela errou é o que separa
"o piso é outro" de "escrevi o caso errado". Exemplos medidos:

- `0042` (documentos de estoque): **+1 / +7**. Um caso de recorte, seis comandos novos de
  append-only por `GRANT`.
- `0069` (ajuste em lote e requisição): **+1 / +9**. As quatro tabelas novas são TODAS
  append-only. Ler isso como "a cobertura de isolamento subiu 9" é contar `GRANT` como política:
  o que protege as quatro do vazamento entre empresas é UM caso.
- `0044` (participação e comissão): **cinco casos novos, +2 / +2**. Os outros três medem FK
  composta em três degraus.
- `0080` (ajuste por grupo de produto): **cinco casos, +4 / +4** — quatro eixos de política
  (`DELETE` inclusive, porque o `PUT` integral apaga e regrava) e um de FK composta.
- api#187 (`cost_profiles`): **quatro casos, +3 / +4**. Três de política; o quarto mede que o
  `GRANT` não concede `DELETE`, e desligar política não devolve privilégio que nunca existiu.
- `0083`/`0084` (impressão e etiqueta): **cinco casos, +5 / +5** — as três tabelas são FOLHA,
  sem FK composta atrás da política. Simetria aqui não é boa notícia: é o retrato de que, sem
  RLS, não há segunda tranca.
- `0072`/`0073` (fiscal): **três casos, +2 / +2**. O terceiro cobre `cfop`, tabela nacional —
  ausência de recorte é desenho, e "consertar" o número para cima seria contar como trava o que
  é decisão.

### O caso de FK composta é bom e NÃO sobe o piso

É a confusão mais cara deste arquivo, e ela empurra na direção errada: quem escreveu três casos
e viu o piso subir 1 conclui que escreveu caso ruim, e "melhora" o caso até ele contar.

A FK composta recusa a linha intrusa com `23503` **com ou sem RLS** — integridade referencial
não consulta política. Sob sabotagem o caso continua VERDE, e caso que não fica vermelho não
entra no piso. Ele mede outra trava, mede bem, e é obrigatório do mesmo jeito (`CLAUDE.md`,
garantia de isolamento, item 1): sem ele, o item da empresa A pendura no orçamento da B sem
que a política perceba, porque **RLS filtra linha e não valida referência**.

Piso que subisse 3 ali estaria contando como cobertura de isolamento o que não é.

## 4. Por que somar deltas erra

A tentação aparece sempre no mesmo ponto: a sua branch mediu 62 → 68, a `main` andou e agora o
piso dela é 71, e `71 + 6 = 77` parece trivialmente certo.

**A soma só vale se os casos novos dos dois trilhos forem disjuntos sob sabotagem — e ninguém
confere isso.** O que a torna perigosa é que ela quase sempre acerta:

- G12 (`0042`) mediu o par em **quatro** bases enquanto esperava merge: 28/38→29/45,
  38/48→39/55, 40/52→41/59, 42/54→43/61. Delta **+1/+7 nas quatro**.
- A branch da `0058` mediu 40/50, 41/51, 43/55, 45/57 e 46/64 — **o mesmo diff, cinco `main`s**.
  E ali o delta próprio MUDOU de +3 para +2 quando o vizinho entrou: os casos eram os mesmos, o
  que mudou foi quem estava embaixo.
- A branch da `0065` mediu quatro bases com delta +3/+3 estável; a de api#187, três bases com
  +3/+4.

Delta estável quatro vezes é exatamente como o hábito se instala. No dia em que a base trouxer
tabela que INTERAJA com as suas — um caso de recorte que passe a cobrir as duas, uma asserção
que já estava caindo por outro motivo — a soma acerta na véspera e erra calada no dia seguinte.
E o erro entra **como piso**, que é o único número do repo que ninguém mais confere: ele passa
a ser a medida.

O caso que fecha o argumento é o do rebase da `0034` (api#106): a branch media 25→28 / 34→37;
durante a sessão a `0035` mergeou mexendo **só em `sem-force`** (34→35, um `UPDATE` novo na
lista de append-only). O conflito em `MODOS` apareceu com 25/35 de um lado e 28/37 do outro.
Somar daria 38 — e 38 era o número certo. **Acertou, e por isso é o exemplo:** ninguém tinha
como saber que acertaria sem rodar.

## 5. Como re-medir (o procedimento)

1. **Zere as duas pernas** — `piso: 0` nos dois modos. O script então imprime o número real de
   cada uma de uma vez, em vez de você rodar, ler o erro de uma, corrigir e rodar de novo.
2. `pnpm test:prova-negativa` (Docker obrigatório; os testes sobem o próprio Postgres).
3. **Leia os dois números da tabela final** e grave-os em `MODOS`, **no mesmo commit** da
   migração/dos casos. O script já diz qual é: *"troque para N em MODOS, neste mesmo commit"*.
4. **Confira a assimetria contra o §3.** Subiu igual nos dois com tabela append-only nova? Subiu
   em `rls-off` mais do que em `sem-force` (impossível hoje)? Conta errada ou caso errado — não
   grave o número antes de explicar a diferença.
5. **Escreva UMA entrada curta de registro** junto do piso, no formato do §8.

Quando re-medir — a lista completa dos gatilhos:

- tabela nova por empresa (o caso óbvio);
- **rebase que traga migração alheia**, mesmo sem conflito e mesmo com o seu delta estável;
- caso novo, apagado ou reescrito em `tests/isolamento.test.ts`, inclusive quando a intenção é
  "só renomear" — a `0075` reescreveu dois casos e o piso ficou parado, e isso foi **resultado
  medido**, não descuido;
- `GRANT` novo ou removido (append-only ganha ou perde `UPDATE`/`DELETE`);
- mudança em `tests/apoio/banco.ts` que altere o cenário semeado — semente que passa a existir
  nas duas empresas abre porta nova para o mesmo recorte;
- entrada nova em `src/core/tenancy/tabelas.ts`.

## 6. Quando o número que sai não é o que você pensa

| sintoma | causa | o que fazer |
| --- | --- | --- |
| **0 falhas** num modo, ou nos dois | setup quebrado: o `beforeAll` estourou e a bateria inteira ficou `skipped`. Bateria toda pulada conta zero, e zero é indistinguível de "os casos pararam de exercitar isolamento" | `CABINET_SABOTAGEM=rls-off npx vitest run tests/isolamento.test.ts` e ler o erro do `beforeAll`. `N skipped` com `0 failed` **nunca** é perda de cobertura |
| 0 falhas depois de semear tabela nova | o seed confiou no RLS para se recortar. `tests/apoio/banco.ts` roda **também sob sabotagem**, onde não há política: `INSERT ... SELECT` sem `WHERE tenant_id` enxerga as duas empresas e a FK composta derruba o setup | filtrar por `tenant_id` explicitamente no seed, e comentar por quê — é a exceção obrigatória à regra "quem recorta é a política" |
| "relatório JSON ilegível" | o vitest morreu antes de coletar: Docker fora do ar, import quebrado, arquivo renomeado | ambiente, não cobertura. O script já separa este ramo de propósito |
| falhas **abaixo** do piso | ou um caso deixou de exercitar isolamento, ou a sabotagem parou de alcançar tabela que alcançava | **não abaixar o piso para caber.** Abaixar é apagar a medida; achar qual caso parou de cair é o trabalho |
| falhas **acima** do piso | cobertura nova (a sua, ou a de quem você rebaseou) | gravar o número novo em `MODOS`, no mesmo commit |

## 7. O piso é SERIAL — o conflito em `MODOS` no rebase

`MODOS` é ponto de conflito serial entre todo trilho que cria tabela por empresa. Zona de
arquivos disjunta **não protege** este número: dois agentes que nunca tocam no mesmo arquivo de
migração editam as mesmas duas linhas aqui.

Como resolver o conflito, em ordem:

1. **Não escolher lado** — nem o seu, nem o da `main`. Os dois estão errados depois do rebase.
2. **Não somar** (§4).
3. Rebasear, `piso: 0`, medir, gravar. É o procedimento do §5 inteiro, de novo.

Vale para você também quando o CI reprovar sem que você tenha mexido em nada: a `main` andou por
baixo, e quem rebaseia re-mede.

## 8. Registrar a medição sem inflar o arquivo

O piso mudou → uma entrada curta acima de `MODOS`, com quatro coisas e **nada além**:

```
// Re-medido em DD/MM/AAAA, com a `NNNN` (o que é), sobre a `main` <sha>:
// A → B e C → D. N casos novos, X pontos em cada modo — [por que X e não N].
```

O "por que X e não N" é a única parte que envelhece bem: ela é o §3 aplicado ao seu caso, e é o
que faz a próxima pessoa entender a assimetria em vez de repetir a medição para descobri-la. O
histórico longo mora aqui, no §9 — `scripts/prova-negativa.mjs` guarda a última medição, não o
diário.

## 9. Higiene: sabotagem deliberada NÃO mora em head de PR aberta

Para provar que uma guarda sabe ficar vermelha, a tentação é sujar o repo e empurrar. Já custou
caro: uma linha de sabotagem empurrada para o head da api#141 foi **squashada por outro agente
antes do revert chegar**, e quebrou o job `qualidade` de toda PR até a #147 limpar.

Neste repo a convenção é "CI verde = mergear a própria PR", com vários agentes em paralelo:
qualquer head de PR aberta é candidato a merge a qualquer segundo, inclusive um head que você
pretendia reverter no commit seguinte.

Prova negativa deliberada sai em **branch descartável sem PR aberta** (ou com a PR em draft), e
o resultado vira comentário na PR real. Se já aconteceu: o conserto é PR nova a partir de
`origin/main`, nunca force-push.

## 10. Histórico medido

Todos os pares abaixo saíram de `git log -G'piso: [0-9]+' -- scripts/prova-negativa.mjs` — são
os valores que efetivamente entraram na `main`, não deltas recompostos.

| data | commit | trilho | `rls-off` | `sem-force` |
| --- | --- | --- | --- | --- |
| 19/08 | `c871fcd` | o piso entra no script (api#32) | 22 | 31 |
| 20/08 | `d6267ac` | obra do cliente (api#48) | 23 | 32 |
| 22/08 | `73a9aed` | depósito e saldo (api#88) | 25 | 34 |
| 22/08 | `e47827e` | origem do movimento (api#105) | 25 | **35** |
| 22/08 | `83725ff` | serviço (api#106) | 28 | 38 |
| 22/08 | `819b58d` | condição de pagamento (api#130) | 34 | 44 |
| 22/08 | `f62601f` | participação e comissão (api#133) | 36 | 46 |
| 22/08 | `63c5289` | papéis e contrato canônico (api#135) | 37 | 47 |
| 23/08 | `b8b6306` | recebimento de compra (api#121) | 38 | 48 |
| 23/08 | `aaa250c` | separação e entrega (api#125) | 40 | 52 |
| 23/08 | `a4181cf` | ciclo do documento de venda (api#145) | 42 | 54 |
| 23/08 | `8e4b0c4` | documentos de estoque (api#124) | 43 | **61** |
| 23/08 | `d9c2879` | listas de apoio (api#143) | 46 | 64 |
| 23/08 | `888d74f` | devolução (api#151) | 47 | 65 |
| 23/08 | `26b6a96` | ajuste em lote e requisição (api#152) | 48 | **74** |
| 23/08 | `e89d163` | financeiro (api#127) | 52 | 78 |
| 23/08 | `8030810` | fiscal (api#128) | 54 | 80 |
| 23/08 | `1b90821` | tesouraria (api#154) | 57 | 83 |
| 23/08 | `74b9c74` | o caso que faltava a `order_installments` (api#140) | 58 | 84 |
| 24/08 | `ac28d74` | ajuste por grupo de produto (api#177) | 62 | 88 |
| 24/08 | `83c5d40` | índice de venda e tabela do fornecedor (api#189) | 68 | 94 |
| 24/08 | `f4952db` | perfil de custo (api#187) | 71 | 98 |
| 24/08 | `be6528a` | mensagem de impressão e etiqueta (api#200) | 76 | 103 |

Os três pares em **negrito** são os que só andaram em `sem-force`, ou andaram muito mais nele:
`GRANT` append-only entrando. Nenhum deles é cobertura de isolamento nova na mesma medida — é
proteção de HISTÓRICO, que cai noutro modo porque é outra trava.
