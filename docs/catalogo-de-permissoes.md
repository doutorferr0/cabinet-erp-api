# Catálogo de permissões — de onde cada ação sai, e quem a traz

- **Status:** VIGENTE. Não é ADR: a decisão está na issue #84 (user, 2026-08-22); este arquivo é a
  LISTA canônica que ela declara e não carrega.
- **Data:** 2026-08-24 · **Dono:** issue #84, fase 4.
- **A quem serve:** quem fecha uma issue de módulo (G1…G14) e precisa abrir a linha em
  `src/core/http/classificacao.ts`. O nome da permissão sai daqui, não da cabeça de quem escreve a
  PR — senão `compras:editar` nasce como `compras:gerenciar` numa issue e `pedidos:comprar` na
  seguinte, e o catálogo vira dialeto.

## 1. O que foi medido, não suposto

| Fato | Onde | Valor |
|---|---|---|
| Opções de menu do legado | `cabinet-erp-web`, `docs/legado/config/menu-form-tabela.csv` | **287 linhas** |
| Dessas, com formulário (checkbox real) | mesma fonte, coluna `Form` preenchida | **170** |
| Agrupadores (cabeçalho de menu, sem `Form`) | mesma fonte | **117** |
| Onde o legado guardava a permissão | mesma fonte, linha 111 | `sisopcoesespecial` + `sispermissaoespecial` + `sisusuarios` |
| Onde o legado guardava o PAPEL | mesma fonte, linha 144 | `sisgrupo_usuario` — grupo de usuário, o papel montado |
| Formulários DFM no binário | `docs/legado/exe/mapa-telas.md` | **713** |
| Ações no catálogo do Cabinet | `src/core/auth/permissoes.ts` | **14** |
| Famílias com escrita no contrato | `contracts/openapi-v1.json`, 90 caminhos / 124 operações | **20** |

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

`✅` = a ação existe hoje e a família está na matriz. `falta` = a ação nasce com a issue dona, nunca
antes (§5).

| bloco do legado | folhas | ação | dona | estado |
|---|---|--:|---|---|
| Tabelas (listas de apoio, exceto financeiro) | 14 | `lookups:gerenciar` | — | ✅ |
| Tabelas > Financeiro (agências, contas, caixas, tipos de documento, modos, 2× condições) | 7 | `financeiro:configurar` | #112 | falta |
| Cadastros > profissional externo, contador | 2 | `parceiros:editar` | — | ✅ |
| Cadastros > produto relacionado, grupos relacionados, promoção, código de barras | 4 | `produtos:editar` | — | ✅ |
| Cadastros > Serviços | 1 | `servicos:editar` | #101 | `PERMISSAO_RESERVADA` |
| Cadastros > Custo, Índice de Vl. de Venda | 2 | `precos:gerenciar` | #114 (G9) | falta |
| Cadastros > Empresa, Filiais, Centro de Custo, Plano de Contas | 4 | `sistema:administrar` + `financeiro:configurar` | #112 | parcial |
| Vendas > pré-venda, conclusão, situação do pedido, NFe de pré-venda, autorização (desativada) | 5 | `orcamento:editar` / `pedidos:editar` | #164 (G13) | ✅ |
| Vendas > Ganhos Sobre Vendas (acompanhar, recalcular, fechar) | 3 | `comissao:gerenciar` | #118 (G8) | falta |
| Compras > pedido, ordem, nota de entrada, previsão, reserva, ordens externas, manifestação | 7 | `compras:editar` | #162 (G2) | `RESERVADA`, 14 ops em 501 |
| Compras > Atualizar valor de tabela | 1 | `precos:gerenciar` | #114 (G9) | falta |
| Movimentação > Estoque (consulta, lançamento, mínimo, 2× crédito) | 5 | `estoque:movimentar` | — | ✅ |
| Movimentação > Transferência para Filial | 1 | `estoque:transferir` | #115 (G12) | falta |
| Movimentação > entrega (controle, gerenciamento, fechamento, liberar separação) | 4 | `entrega:gerenciar` | #120 (G4) | falta |
| Financeiro > lançamento (a pagar, a receber, caixa, movimentos bancários) | 4 | `financeiro:lancar` | #110 (G6) | falta |
| Financeiro > baixa, duplicata, boleto, conciliação, fechamento de contas, participações, acerto | 6 | `financeiro:baixar` | #110 / #112 | falta |
| Financeiro > Fluxo de Caixa (ortodoxo, otimista) | 2 | leitura — §4 | #111 | bloqueado |
| CRM > Pós-Venda | 1 | `crm:editar` | — | ✅ |
| Controle de Acesso (usuário, grupo, permissões, troca de usuário, alterar senha) | 5 | `colaboradores:gerenciar` | — | ✅ |
| Sistema > importação e exportação | 10 | `dados:importar` / `dados:exportar` | **sem dona** | falta |
| Sistema > configuração, manutenção, backup, chave de uso, e-mail | 11 | `sistema:administrar` | — | ✅ |
| Ajuda (sobre, histórico de versões) | 2 | nenhuma | — | n/a |

**47 já têm ação · 52 esperam a issue que traz o caminho** (2 delas são consulta e caem no §4) ·
**2 não pedem permissão**.

### As ações previstas, e o que cada uma custa

Nove com dona: `financeiro:configurar` · `financeiro:lancar` · `financeiro:baixar` ·
`precos:gerenciar` · `comissao:gerenciar` · `compras:editar` · `entrega:gerenciar` ·
`estoque:transferir` · `servicos:editar`.

Duas **sem dona**: `dados:importar` e `dados:exportar`. Nenhuma issue aberta traz importação ou
exportação, e são 10 das 101 — o maior buraco do inventário sem ticket. Fica declarado aqui em vez
de virar fase: fase sem issue é lista de desejos.

`orcamento:imprimir` é citada no corpo da #84 e **não está no catálogo** porque não há caminho de
impressão no contrato. Folha no legado: Relatórios > Etiquetas (5) e a cauda de impressão. Dona:
**#163 (G10)**, travada na ADR-014 em PROPOSTO. É o exemplo de §5 funcionando.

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

## 5. A regra que impede o catálogo de crescer sozinho

**Permissão sem caminho que a exija é fantasia de catálogo.** `tests/permissoes.test.ts` reprova:
toda ação em `PERMISSOES` tem de ser exigida por alguma família em `classificacao.ts`. Por isso este
arquivo lista ações que ainda **não** estão no código, e por isso ele não é a fonte do código — é o
contrário: quando a issue dona traz o caminho, ela acrescenta a ação **com o nome que está aqui**, e
a linha correspondente da §3 vira `✅` na mesma PR.

Duas coisas que este arquivo NÃO autoriza:

1. **Acrescentar ação porque o legado tinha a tela.** A tela do legado é evidência de que a ação
   existe no negócio, não de que o Cabinet a implementou. Sem caminho, sem ação.
2. **Renomear ação já em uso.** O contrato publica as chaves em `GET /api/permissions` e o front
   grava papel com elas. Renomear é migração de dado (`org_role_permissions`), não edição de lista.
