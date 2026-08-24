# Pacote de decisão fiscal — Cabinet ERP

**Para:** contador / consultor fiscal
**De:** projeto Cabinet ERP (substituição do sistema Softlux)
**Data da medição:** 24/08/2026
**Trilho:** `api#113` (G14 — Fiscal), aberto até estas respostas entrarem

---

## Por que este documento existe

O Cabinet ERP está sendo construído para substituir o Softlux. A parte de **cálculo de
imposto já está construída e testada**: existe uma tabela de regras fiscais, um motor de
cálculo que aplica alíquota sobre base com redução e arredondamento em centavos, e as
colunas de ICMS/ST/IPI/PIS/COFINS convivendo lado a lado com as de **IBS e CBS**.

**O que não existe é uma única alíquota.** Nenhum número fiscal foi escrito no sistema —
nem em semente, nem em valor padrão, nem em regra de validação. Isso é deliberado: a
estrutura é decidível por quem programa; o **conteúdo** não é.

Este documento tem **cinco perguntas**. Cada uma está acompanhada da medição que a
motivou, tirada do banco de produção do Softlux (11 anos de operação). São perguntas em
que **errar não produz erro visível** — produz um documento fiscal plausível e errado.

> **Como responder:** cada bloco termina em `RESPOSTA:` com as opções que enxergamos.
> Marcar uma, ou escrever outra. Onde a resposta for "depende", o que precisamos é do
> critério de que depende, não do caso.

---

## Contexto mínimo (3 fatos, para calibrar o resto)

**1. O Cabinet calcula, mas não emite.** A emissão de NF-e segue no Softlux por
enquanto — decisão de projeto de 10/08/2026. O cálculo, porém, é fase 1: ICMS/IPI/DIFAL
entram na formação de custo e na margem. **Sem calcular imposto, o preço sai errado
mesmo sem emitir nada.**

**2. IBS/CBS — situação em 24/08/2026.** O prazo de 03/08/2026 passou. O **Ato Conjunto
RFB/CGIBS nº 1/2026** adiou as *regras de validação* (a rejeição "UB12-10 — IBS/CBS não
informado"), então o documento **não é mais rejeitado** por falta dos grupos. A Receita e
o CGIBS anunciaram "suspensão" em 01/08 e se corrigiram em 06/08: **a obrigação de
preencher não foi prorrogada**, e o não preenchimento segue sujeito a multa.
→ *A exposição de hoje é do Softlux, que é quem emite.* Precisamos saber se ele está
preenchendo.

**3. O Softlux já tem estrutura para IBS/CBS — o fabricante atualizou o layout.**
Medido no catálogo do banco: **38 colunas** de IBS/CBS/IS já existem, distribuídas em
`NotaFiscal` (`vBCIBSCBS`, `vIBS`, `vIBSUF`, `vIBSMun`, `vCBS`, `vCBSDif`),
`NotaFiscalProdutos` (22 colunas, incluindo `pIBSUF`, `pIBSMun`, `pCBS`, `CBSpDif`,
`pAliqEfetRegIBSUF`), `TabelaImposto` (`CST`, `cClassTrib`, `CSTReg`, `cClassTribReg`,
`pIBSUF`, `pIBSMun`, `pCBS`) e `RTCST` / `RTClassTrib` (18 e 11 linhas).
→ **A exposição do legado é de PREENCHIMENTO, não de estrutura.** Vale conferir se as
alíquotas-teste do período (CBS 0,9% / IBS 0,1%) estão lá.

---

## Pergunta 1 — Qual endereço do cliente define a UF de destino?

### O que foi medido

No Cabinet, o cadastro de parceiro tem **três** colunas de UF, criadas em momentos
diferentes e todas em uso:

| coluna | origem | o que representa |
|---|---|---|
| `address_state` | migração `0021` | endereço principal do cadastro |
| `billing_address_state` | migração `0026` | endereço de **cobrança** |
| `business_address_state` | migração `0026` | endereço **comercial / da obra** |

O Softlux tem a mesma tripartição (`Cli_UF`, `Cli_UF_cob`, `Cli_UF_cor`) e o problema
reaparece **dentro da própria nota**: `NotaFiscal` carrega `NTF_UF`, mas também
`NTF_UFEntrega` e `NTF_UFRetirada` — a NF-e distingue local de entrega e local de
retirada do endereço do destinatário.

### Por que isto não é escolha de implementação

A UF de destino é uma das cinco peças que escolhem a regra fiscal. Escolher a coluna
errada **não gera erro em lugar nenhum**: gera DIFAL calculado contra o estado errado,
numa nota que parece correta e passa em qualquer validação de formato. O erro só aparece
na fiscalização.

O negócio é de iluminação com projeto: **é comum a obra ficar num estado e o cliente
pagar de outro.** É exatamente o caso em que as três colunas divergem.

### RESPOSTA

- [ ] **A** — Sempre o endereço de **entrega/obra** (`business_address_state`), com queda
      para o principal quando vazio.
- [ ] **B** — Sempre o endereço de **cobrança** (`billing_address_state`).
- [ ] **C** — Sempre o endereço **principal** do cadastro (`address_state`).
- [ ] **D** — Depende da operação (ex.: venda com entrega → obra; venda de balcão → sede).
      *Se for esta, precisamos do critério:* ______________________________________
- [ ] **E** — Outro: ______________________________________________________________

**Sub-pergunta 1.1 —** Numa operação de **entrada** (compra de fornecedor), o "destino"
é a UF da nossa empresa, correto? Ou existe caso em que não é?
______________________________________________________________________________

**Sub-pergunta 1.2 —** Quando a entrega é em UF diferente da do cadastro, isso deve
**bloquear** a emissão até alguém confirmar, ou seguir em silêncio?
______________________________________________________________________________

---

## Pergunta 2 — Qual é o vocabulário de "operação fiscal", e quem escolhe o CFOP?

### O que foi medido

A regra fiscal do Cabinet é escolhida por **NCM × operação × CFOP × consumidor final ×
UF**. A peça "operação" hoje é uma lista de apoio com **quatro valores provisórios, só de
ambiente de desenvolvimento**: `VENDA`, `DEV` (devolução), `TRANSF` (transferência),
`BONIF` (bonificação). Eles existem para a tela não abrir vazia — **não são lista
validada**.

No Softlux, a coluna equivalente é `TabelaImposto.TbImp_Operacao`, de **um único
caractere**. O catálogo do banco dá o tipo, não os valores — o vocabulário real não é
recuperável do dump.

A tabela de CFOP do Cabinet (`cfop`, migração `0072`) **nasceu vazia**, e isso foi um
defeito real: como toda regra fiscal exige um CFOP existente, o módulo inteiro recusava
qualquer regra. A correção está em revisão e traz os **651 códigos do Anexo II na redação
do Ajuste SINIEF 03/24**. O Softlux tem **613** códigos cadastrados, com marcações
próprias de quais tributos cada CFOP aciona (`CFOP_ICMS`, `CFOP_IPI`, `CFOP_PIS`,
`CFOP_COFINS`, `CFOP_ISS`, `CFOP_IR`, `CFOP_CSLL`).

### RESPOSTA

**2.1 — Que operações fiscais a empresa realmente pratica?** (marcar todas; acrescentar
as que faltarem)

- [ ] Venda de mercadoria — [ ] Venda de produção própria
- [ ] Devolução de venda — [ ] Devolução de compra
- [ ] Transferência entre estabelecimentos
- [ ] Bonificação / brinde / amostra
- [ ] Remessa para conserto — [ ] Retorno de conserto
- [ ] Remessa em consignação — [ ] Venda de consignado
- [ ] Simples remessa / demonstração
- [ ] Compra para revenda — [ ] Compra para uso e consumo — [ ] Compra de imobilizado
- [ ] Outras: ________________________________________________________________

**2.2 — O CFOP é escolhido pelo operador, ou derivado?**

- [ ] **A** — O operador escolhe o CFOP na tela, e o sistema apenas valida.
- [ ] **B** — O sistema **deriva** o CFOP de (operação × UF origem/destino × consumidor
      final × destino da mercadoria), e o operador só confirma.
- [ ] **C** — Deriva um padrão, mas o operador pode trocar dentro de uma lista permitida.

*Se B ou C:* a tabela que faz a derivação é regra fiscal e precisa ser preenchida. Ela
pode vir do contador como planilha?  [ ] sim  [ ] não

**2.3 —** A operação de **entrada** deve gravar o CFOP **do fornecedor** (o que veio na
nota dele) ou o **nosso** CFOP de entrada correspondente?
______________________________________________________________________________

---

## Pergunta 3 — Precedência: qual regra vence quando duas casam?

### O que foi medido

A busca de regra fiscal do Cabinet é hoje **exata**: casa as cinco peças ou não casa.
Não há coringa, não há "a regra mais específica vence". Isso foi decisão consciente —
precedência fiscal errada é exatamente o tipo de coisa que produz alíquota errada com
cara séria.

**Mas a operação real não cabe em resolução exata, e o legado prova isso.** A tabela
`TabelaImposto` do Softlux tem **23 linhas** para **108.992 produtos**. Vinte e três
regras não cobrem cem mil produtos por enumeração — cobrem por **generalização**.

A chave da `TabelaImposto` é reconhecível coluna a coluna, e é a mesma cinco peças:
`TbImp_NCM` · `TbImp_Operacao` · `CFOP_codigo` · `TbImp_consumidorFinal` · `TbImp_UF`.
Ela ainda carrega discriminantes que o Cabinet não tem: `TpOriPro_codigo` (origem do
produto), `TpTrib_Pessoa` (física/jurídica), `TpTrib_ContribuinteICMS` e
`TpTrib_CalcularDifal`.

### A pergunta

Precisamos saber **quais peças aceitam "qualquer"** e, quando mais de uma regra casar,
**qual vence**.

**Proposta a validar** (do mais específico para o mais genérico — a regra que casa em
mais peças exatas vence; empate resolve pela ordem abaixo):

```
1º  NCM exato          (8 dígitos)      ─┐
2º  NCM por capítulo   (4 ou 6 dígitos)  │  ← a peça mais forte
3º  operação exata                       │
4º  CFOP exato                           │
5º  consumidor final exato               │
6º  UF exata                             │
7º  "qualquer" em cada uma das acima    ─┘  ← a mais fraca
```

### RESPOSTA

**3.1 — Que peças precisam aceitar "qualquer"?** (marcar)

- [ ] NCM (regra que vale para todos os produtos)
- [ ] NCM parcial — por capítulo/posição (4 ou 6 dígitos em vez de 8)
- [ ] operação — [ ] CFOP — [ ] consumidor final — [ ] UF

**3.2 — A ordem de desempate acima está correta?**
- [ ] sim  — [ ] não. A correta é: ______________________________________________

**3.3 — Faltam discriminantes na chave?** O legado tem quatro que o Cabinet não tem:

- [ ] **origem do produto** (nacional / importado — tabela de 0 a 8 da Receita) — *precisa entrar*
- [ ] **destinatário contribuinte de ICMS** (sim/não) — *precisa entrar*
- [ ] **pessoa física / jurídica** — *precisa entrar*
- [ ] **regime do destinatário** (Simples / Presumido / Real) — *precisa entrar*
- [ ] outro: ______________________________________________________________

**3.4 — Duas regras vigentes ao mesmo tempo para a mesma chave: o cadastro deve
IMPEDIR, ou o sistema resolve pela mais recente?**
- [ ] impedir no cadastro  — [ ] resolver pela mais recente  — [ ] outro: ____________

---

## Pergunta 4 — Os sete caminhos de cálculo do ICMS do legado

Esta é a pergunta mais importante do documento, e a medição inverteu o que
esperávamos encontrar.

### O que foi medido

O Softlux calcula o ICMS que entra no custo do produto em duas *stored procedures*
(`CalcularPorProduto` e `CalcularProduto`) que carregam a **mesma lógica copiada** —
idênticas exceto por indentação. A ramificação é por um campo de texto livre,
`Custo.Cus_TributacaoICMS`, e produz **sete caminhos**.

**Distribuição real nos 385 perfis de custo** (dump completo da tabela `Custo`):

| valor de `Cus_TributacaoICMS` | perfis | % |
|---|---:|---:|
| `SUBSTITUIÇÃO TRIBUTÁRIA` | **317** | 82,3% |
| *(vazio)* | 54 | 14,0% |
| `DIFERENCIAL DE ALÍQUOTAS` | 8 | 2,1% |
| `ICMS NORMAL` | 5 | 1,3% |
| `NÃO CALCULAR ICMS` | 1 | 0,3% |

### Os sete caminhos, transcritos literalmente

Base comum dos exemplos: **compra com desconto 1.000,00 · IPI 100,00 (10%) · embalagem
50,00 (5%) · financeiro 0,00 · venda com desconto 2.000,00 · `Cus_Icms` (origem) 12% ·
`Cus_IcmsDestino` 18% · MVA 40%.**

| # | caminho | fórmula do legado | resultado | perfis reais |
|---|---|---|---:|---|
| 1 | ST **com** embalagem na base | `((IPI+compra+emb) × MVA + (IPI+compra+emb)) × dest − (compra+emb) × orig` | 163,80 | **0 — código morto** |
| 2 | ST **sem** embalagem | `((IPI+compra) × MVA + (IPI+compra)) × dest − compra × orig` | 157,20 | 317 |
| 3 | DIFAL **com** IPI na base | `(IPI+compra) × (orig − dest)`, em módulo | 66,00 | 0 |
| 4 | DIFAL **sem** IPI | `compra × (orig − dest)`, em módulo | 60,00 | 8 |
| 5 | rótulo vazio | `(compra+emb+IPI+fin) × dest`, só se `orig > 0` | 207,00 | 54 |
| 6 | `ICMS NORMAL` | `venda × dest − compra × orig`, em módulo | 240,00 | 5 |
| 7 | `COM IVA` | idêntica à 6 | 240,00 | **0 — código morto** |

O caminho 1 é morto porque `Cus_STEmbalagem` é **False nos 385 perfis**. O caminho 7 é
morto porque só roda quando o parâmetro de país do sistema é diferente de 1, e ele
está em **1 (Brasil)** — é o caminho do IVA europeu, que o fabricante mantém para outra
praça.

**Exemplo real de cada caminho** (perfis existentes, com os números do cadastro):

| # | perfil real | fornecedor | IPI | orig | dest | MVA |
|---|---|---|---:|---:|---:|---:|
| 1 | — | — | — | — | — | *`Cus_STEmbalagem` = **False** nos 385 perfis* |
| 2 | `ABAJÚ PÇS` (cód. 326) | 661 | 15,00% | 18,00% | 0 | 55 |
| 2 | `STH SPOT 318` (cód. 319) | 10 | 15,00% | 32,59% | 0 | 43 |
| 3 | — | — | — | — | — | *`Cus_ICMSDifAlqIPI` vazio nos 8 perfis DIFAL* |
| 4 | `USINA DESIGN` (cód. 302) | 541 | 15,00% | 12,43% | 0 | 0 |
| 4 | `VOLARE ACESSORIOS` (cód. 134) | 16 | 0 | 21,24% | 0 | 0 |
| 5 | `MAXIMO FONTE LUXXEL` (cód. 38) | 8 | 15,00% | 11,65% | 11,65% | 56,92 |
| 5 | `LEDS C4` (cód. 157) | 194 | 15,00% | 30,00% | 0 | 0 |
| 6 | `GERBAR - SP` (cód. 409) | 61 | 0 | 8,82% | 0 | — |
| 7 | — | — | — | — | — | *só roda fora do Brasil* |

### O achado que muda a conversa

Rodamos a fórmula do legado sobre os **385 perfis reais** e comparamos com uma conta
chapada — `ICMS = valor de compra × Cus_Icms%`, ignorando o rótulo:

> ### **370 dos 385 perfis (96,1%) produzem exatamente o mesmo número dos dois jeitos.**
> O rótulo de tributação **não muda o resultado** em 96% dos casos.

O motivo é mecânico. A fórmula de ST precisa de dois campos, e os dois estão zerados:

- `Cus_IcmsDestino` = 0 em **312 dos 317** perfis de ST;
- `Cus_MargValAgreg` (MVA) = 0 em **310 dos 317**;
- perfis de ST em que **os dois** estão preenchidos — ou seja, em que a fórmula de ST
  realmente roda: **1**. E esse único perfil se chama **`TESTE`** (código 1,
  fornecedor 1).

Com `Cus_IcmsDestino` = 0, o primeiro termo da fórmula zera e sobra
`− compra × Cus_Icms%`. O passo seguinte da procedure é
`if @vlicms < 0 set @vlicms = @vlicms * -1` — **toma o módulo** — e o que era um crédito
negativo vira custo positivo. O mesmo colapso acontece com DIFAL (os 8 perfis têm
destino 0) e com `ICMS NORMAL` (os 5 têm destino 0).

Resultado prático: **179 dos 385 perfis devolvem ICMS zero**, e os outros 206 devolvem
uma porcentagem simples sobre o valor de compra.

### E há uma armadilha a mais

O campo `Cus_IcmsDestino` **significa coisas diferentes conforme o rótulo**. Nos
caminhos de ST, DIFAL e ICMS NORMAL ele é a alíquota de destino e `Cus_Icms` é o crédito
de origem. No caminho de **rótulo vazio**, a condição de entrada testa `Cus_Icms > 0`
mas a conta usa `Cus_IcmsDestino` — então um perfil com origem preenchida e destino zero
**entra no caminho e devolve zero**. São 9 perfis nessa situação.

Duas observações menores, do mesmo bloco:

- `NÃO CALCULAR ICMS` (1 perfil) **não tem caminho na procedure**. Cai fora de todos os
  `if` e sai com zero — que por acaso é o resultado certo, mas por acidente, não por
  desenho.
- O teste `if (@Cus_TributacaoICMS = null)` nunca é verdadeiro em SQL Server com
  `ANSI_NULLS` ligado. Só a string vazia entra nesse caminho; um `NULL` de verdade sai
  com ICMS zero em silêncio.

### RESPOSTA

**4.1 — O rótulo de tributação tem significado fiscal, ou virou etiqueta?**
Dado que 96% dos perfis produzem o mesmo número independentemente do rótulo:

- [ ] **A** — É etiqueta. Na prática o campo `Cus_Icms` guarda "quanto de ICMS entra no
      custo" e a conta certa é essa mesma. O Cabinet deve reproduzir isso.
- [ ] **B** — **Está errado há anos** e o custo vem sendo calculado a menor/maior. O
      Cabinet deve implementar ST de verdade e a diferença é para corrigir.
- [ ] **C** — Está errado, mas a correção é do preço, não do histórico — o Cabinet nasce
      certo e os perfis são recadastrados na virada.

**4.2 — Tomar o módulo (`abs`) do ICMS está correto?** Hoje um crédito de ICMS
negativo vira custo positivo.
- [ ] correto, é isso mesmo  — [ ] errado; o negativo é crédito e deve reduzir o custo
- [ ] depende: ______________________________________________________________

**4.3 — A base de cálculo da ST inclui o IPI?** O legado inclui (`IPI + compra`)
antes de aplicar a MVA.
- [ ] sim, sempre  — [ ] não  — [ ] depende de: ____________________________________

**4.4 — Quais destes o Cabinet precisa calcular já na fase 1?** (marcar)
- [ ] ICMS próprio — [ ] ICMS-ST — [ ] DIFAL — [ ] FCP / FECOEP
- [ ] IPI — [ ] PIS — [ ] COFINS — [ ] ISS (serviços)
- [ ] IBS — [ ] CBS — [ ] Imposto Seletivo
- [ ] crédito presumido / redução de base

**4.5 — O regime tributário da nossa empresa é:**
- [ ] Simples Nacional (anexo: ______)  — [ ] Lucro Presumido  — [ ] Lucro Real
*E ele é o mesmo nas duas empresas do grupo (Vertz e Via HF)?* [ ] sim [ ] não

---

## Pergunta 5 — Casos de ouro

Precisamos de um conjunto pequeno de operações **com o resultado correto conferido por
você**. Eles viram teste automatizado: se alguém mudar o cálculo e o número sair
diferente, a mudança é recusada antes de chegar à produção.

**Não precisamos de muitos — precisamos dos certos.** Sete a doze casos cobrem o
essencial, desde que incluam os extremos.

### Formato de cada caso

```
CASO n — <nome curto>
  produto      : NCM ........... origem (0-8) ........ CEST ..........
  operação     : .................. CFOP ......... consumidor final: sim/não
  destino      : UF ....  contribuinte de ICMS: sim/não  pessoa: física/jurídica
  valores      : valor do item ........  desconto ........  frete ........  IPI ........
  ── resultado correto ──────────────────────────────────────────
  base ICMS ......  alíquota .....%  ICMS ..........   CST/CSOSN .......
  base ST ........  MVA .....%       ICMS-ST .......
  DIFAL ..........  FCP ..........
  IPI ............  PIS ..........   COFINS .........
  base IBS/CBS ...  IBS .........    CBS ............  cClassTrib .......
  ── total do item ..........
```

### Os casos que pedimos

| # | caso | por que este |
|---|---|---|
| 1 | Venda **dentro do estado**, para consumidor final, produto **com ST** | é o caso mais comum da casa |
| 2 | Venda **interestadual**, consumidor final **não contribuinte** | é onde o DIFAL aparece |
| 3 | Venda **interestadual**, destinatário **contribuinte** | mesma nota, tributação diferente |
| 4 | Venda de produto **importado** (origem 1 ou 2) | a alíquota interestadual é 4% |
| 5 | Venda de produto **sem ST**, tributação normal | o contraste com o caso 1 |
| 6 | Venda **isenta** ou com **redução de base** | zero legítimo ≠ "não sei calcular" |
| 7 | **Devolução** de venda | inverte crédito e débito |
| 8 | **Compra** de fornecedor de outro estado, para revenda | é a entrada que forma o custo |
| 9 | **Bonificação / brinde** | costuma ter tributação própria |
| 10 | Venda com **IBS/CBS** nas alíquotas-teste do período | valida a estrutura nova |

**Sugestão de atalho:** se for mais fácil, mande **cópias de notas fiscais reais já
emitidas e conferidas** (XML ou PDF) que cubram esses casos. Delas extraímos os números
e devolvemos a planilha preenchida para você conferir — costuma ser mais rápido do que
preencher em branco.

**5.1 — Preferência:**
- [ ] preencho a planilha em branco
- [ ] mando notas reais e vocês extraem
- [ ] tenho uma planilha de conferência própria que serve

---

## Anexo A — O que já está construído, esperando estas respostas

| peça | estado |
|---|---|
| Tabela `tax_rules` com as 5 peças da chave + vigência | **pronta**, vazia |
| Colunas de ICMS/ST/IPI/PIS/COFINS | **prontas**, vazias |
| Colunas de IBS e CBS (CST, alíquota, redução de base) | **prontas**, vazias |
| Motor de cálculo (base, alíquota, redução, arredondamento em centavos) | **pronto e testado** |
| Busca da regra por chave exata, com vigência por data | **pronta** |
| NCM (8 díg.), CEST (7 díg.) e origem (0-8) no produto | **prontos** |
| Tabela de CFOP com os 651 códigos do Ajuste SINIEF 03/24 | em revisão |
| Vocabulário de operação fiscal | **provisório** — depende da pergunta 2 |
| Coringa e precedência na busca da regra | **não existe** — depende da pergunta 3 |
| Operação/CFOP/consumidor final no documento de venda | **não existe** — depende das perguntas 1 e 2 |
| Totais de imposto na tela do pedido | **não existe** — depende de tudo acima |

**Alíquotas escritas no sistema: nenhuma.** Nem em semente, nem em valor padrão, nem em
regra de validação — de propósito, até estas respostas.

## Anexo B — O que cada resposta destrava, do nosso lado

| resposta | o que passa a ser possível |
|---|---|
| **P1** (UF de destino) | a coluna de UF no documento; o DIFAL calculado contra o estado certo |
| **P2** (operação + CFOP) | as colunas de operação, CFOP e consumidor final no documento de venda |
| **P3** (precedência) | cadastrar poucas regras genéricas em vez de uma por NCM |
| **P4** (os 7 caminhos) | decidir se o Cabinet reproduz o cálculo do legado ou o corrige |
| **P5** (casos de ouro) | travar o cálculo contra regressão; é o que permite mexer nele depois sem medo |

---

## Anexo C — Procedência das medições

Tudo neste documento é medido, não estimado. As fontes:

| medição | fonte |
|---|---|
| distribuição de `Cus_TributacaoICMS`; valores de cada perfil | dump completo da tabela `Custo` (385 linhas), `docs/legado/config/custo.csv` |
| as 7 fórmulas de ICMS | `CalcularPorProduto` e `CalcularProduto`, em `docs/legado/schema/bdprincipal-rotinas.sql` |
| contagem de linhas por tabela | `docs/legado/schema/bdprincipal-linhas.csv` (medido no banco de produção) |
| colunas de `TabelaImposto`, `NotaFiscal`, `Clientes`, `CFOP` | `docs/legado/schema/bdprincipal-colunas.csv` |
| parâmetro de país = 1 (Brasil) | `docs/legado/config/paramentros.csv`, linha única de `Paramentros` |
| colunas do Cabinet | migrações `0021`, `0026`, `0072`, `0073` deste repositório |
| situação do IBS/CBS | Ato Conjunto RFB/CGIBS nº 1/2026; notas de 01/08 e 06/08/2026 |

*(os caminhos `docs/legado/…` são do repositório `cabinet-erp-web`, onde a engenharia
reversa do Softlux está versionada.)*

A simulação que produziu "370 de 385" reimplementa o bloco de ICMS das procedures em
Python, linha a linha, e roda sobre os 385 perfis reais com uma base fixa de 1.000,00.
É reproduzível a partir do `custo.csv`.

**Limite honesto:** o dump é catálogo, contagem e o conteúdo de `Custo` e `Paramentros`.
Não temos as linhas de `TabelaImposto` (23), `RTCST` (18) nem `RTClassTrib` (11) — só a
contagem e a estrutura. **Se essas três tabelas puderem ser exportadas do Softlux, elas
respondem boa parte da pergunta 3 sozinhas.**
