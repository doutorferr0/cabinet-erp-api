# ADR-014 — Impressão e PDF: onde mora o template

- **Status:** PROPOSTO — decisão é do user (nível 3). Nada implementado.
- **Data:** 2026-08-23
- **Numeração:** `project-core` @decisoes chega em ADR-013 (a virada .NET, hoje superada
  pela virada Node de 17/08). `014` é o próximo livre; o hub confirma no merge.
- **Destrava:** orçamento impresso (fase 1), romaneio de entrega, etiqueta de peça e de
  fornecedor, e a cauda de relatórios do legado.

---

## 1. O que foi medido, não suposto

| Fato | Onde | Valor |
|---|---|---|
| Rotas de impressão/PDF no contrato | `contracts/openapi-v1.json`, 90 caminhos | **zero** |
| Rotas de relatório no contrato | `/api/reports/*` + `/api/crm/reports/lost-reasons` | **11, todas `application/json`** — nenhuma devolve PDF |
| Infra de impressão no front | `cabinet-erp-web/src` | **zero** — sem `window.print`, sem `@media print`, sem lib de PDF nas 26 dependências |
| Formulários de relatório no legado | `docs/legado/exe/mapa-telas.md`, 713 telas | **199** |
| Variantes só do orçamento | mesmo arquivo, prefixo `RltOrcPed*` | **20** |
| Motor do legado | `.txt` dos formulários | QuickReport (Delphi), etiqueta `Page.Columns = 4`, `PaperSize = Custom` |
| Imagem no documento | `schema/*-colunas.csv` | **caminho de arquivo** (`Pro_foto` nvarchar, `Emp_ImagemVertical` varchar), não blob. `GED` (varbinary) tem **5 linhas** — nunca foi usado |
| Chromium em disco | `~/.cache/ms-playwright` desta máquina | **389 MB** completo · **262 MB** o `headless_shell` |
| Imagem de produção | `deploy/Dockerfile` | `node:24-slim`, sem passo de build, **compartilhada com o serviço `migrate`** |
| Alvo de deploy | `deploy/README.md` | VPS único, Docker Compose, Cloudflare Tunnel |
| Dados do orçamento | `QuoteDetailDto` | documento **inteiro numa resposta só** — cabeçalho, `environments[]`, `items[]`, `serviceItems[]`, parcelas |

**Estimado, não medido** (dívida de medição, não fato): footprint de RAM do Chromium por
página renderizada · tamanho final da imagem Docker com as libs de sistema que o Chromium
exige · latência de geração por documento. Nenhum desses números existe hoje, e nenhum deles
muda a escolha do §5 — mudam o custo da fase em que a opção B entra.

## 2. Os 20 do orçamento são o achado, não os 199

Ler a lista de perto:

```
RltOrcPedCabecalho · Cabecalho2logo · Cabecalho3 · CabecalhoFoto2 · CabSemAmb
CabSemAmbFor · CabFornecedorObs · CabResumo · CabResumo2logo · Cab
Ficha · Ficha2 · FichaResumo · Ficha2Resumo · FichaAmbiente
Foto · FotoResumo · SemAmbienteFoto · Personalisado1 · Personalisado1Resumo
```

Não são 20 documentos. É **um documento com cinco eixos binários**: com/sem foto ·
com/sem agrupamento por ambiente · com/sem valor unitário · com/sem observação de
fornecedor · analítico/resumo. O legado não tinha como parametrizar, então clonou o
formulário a cada combinação pedida — e a prova está no banco: `Paramentros` tem a coluna
`Par_OrcPedDiminuirImagem`, um flag de layout por empresa. Onde deu, ele parametrizou.

**Consequência para a decisão:** o custo dominante deste trabalho não é "gerar um PDF". É
**o template ser editável e combinável sem recompilar**. Qualquer opção que faça layout em
código paga esse preço 20 vezes no primeiro documento — e o legado é a prova viva de que
paga mesmo. Foi assim que ele chegou a 199 formulários.

A cauda dos 199 não é escopo desta ADR. Ela é o argumento de que a escolha precisa escalar:
recibo, duplicata, ordem de compra, ficha de produto e quadro de cargas vêm depois, e vêm
todos com o mesmo esqueleto (timbre + grade + totais + rodapé). Parte dessa cauda já
atravessou: 11 daqueles relatórios já são rota no contrato (§3) — como dado, ainda sem
nenhuma decisão de como viram papel.

## 3. A pergunta que a ADR responde

Não é "qual lib de PDF". É:

> **Quem renderiza — o browser de quem clicou, ou um Chromium do servidor — e onde mora o
> template que os dois consumiriam?**

Isso importa porque o repo tem uma regra que corta metade do espaço de solução:

> **Rota que não está no contrato não existe.** Precisa de caminho novo → propor no front.
> (`CLAUDE.md`, REGRA DA FASE)

`GET /api/quotes/{id}/print` **não existe**. Toda opção server-side começa com uma PR no
`cabinet-erp-web`, sync de contrato, codegen — e a memória registra que contrato do web é
serial: PR de contrato aberta lá deixa toda PR do api vermelha. Opção client-side começa
hoje, com o `QuoteDetailDto` que já está no cliente gerado.

**E o contrato já respondeu essa pergunta uma vez.** As 11 rotas de relatório que existem
hoje — `abc-curve`, `stock-valuation`, `stock-aging`, `quote-vs-stock`, `products-sold`,
`sales-comparison`, `salesperson-performance`, `professional-ranking`, `supplier-movement`,
`birthdays`, `lost-reasons` — devolvem **`application/json`, todas as onze**. O front, dono
do contrato, desenhou relatório como *dado do servidor, apresentação do cliente*. Rota que
devolvesse `application/pdf` seria a primeira a inverter isso, e a inversão precisa ser
decidida, não herdada por descuido.

## 4. As opções

### A — Client-side: o front imprime o que já tem

Rota de impressão no `cabinet-erp-web` (ex.: `/quotes/:id/print`), montada com o
`QuoteDetailDto` que o front já busca. Layout em CSS Paged Media (`@page`,
`break-inside: avoid`, `print-color-adjust`), Tailwind já tem a variante `print:`.
`window.print()` abre o diálogo; o usuário imprime ou salva em PDF.

**A favor**
- **Zero rota nova.** Nenhuma PR de contrato, nenhum sync, nenhuma fila serial no web.
- Zero dependência nova nos dois repos. Imagem de produção intocada.
- Template = componente React sob o mesmo design system das telas. Os cinco eixos do §2
  viram props (`comFoto`, `porAmbiente`, `comValorUnitario`, ...) — combináveis, não clonados.
- Iteração visual em segundos, não em ciclo de deploy.
- **Não passa dado nenhum a mais pelo servidor**: o documento já está no browser de quem
  tem vínculo. Nada de novo para o RLS proteger.
- **Coerente com o precedente do contrato** (§3): as 11 rotas de relatório já entregam dado
  e deixam a apresentação com o cliente. A não inventa um segundo padrão.

**Contra**
- **Fidelidade fica com o cliente.** Margem, escala ("ajustar à página"), cabeçalho/rodapé
  do browser e impressão em cor são escolhas do diálogo de impressão. Para a etiqueta em
  4 colunas com papel custom, isso é o risco real — o milímetro do legado vira sugestão.
- **Chrome não renderiza conteúdo em margin box de `@page`.** Numeração "página X de Y" e
  timbre repetido em documento de N páginas ficam entre difícil e impossível em CSS puro.
- **Não existe PDF como arquivo** sem o usuário salvar um. Anexar orçamento em e-mail,
  guardar a via emitida, gerar em lote: nada disso é possível.
- Nada de assíncrono. Um lote de 200 etiquetas é 200 cliques.

### B — Server-side: Chromium headless renderiza o MESMO HTML

O backend abre a página de impressão (a mesma do caminho A, ou um template servido daqui),
manda o Chromium imprimir e devolve `application/pdf` numa rota nova do contrato.

**A favor**
- **Determinístico.** Mesmo PDF em qualquer máquina, qualquer browser, qualquer sistema.
  É a única opção que dá controle real de margem física — a etiqueta de 4 colunas.
- `headerTemplate`/`footerTemplate` do `printToPDF` do Chromium resolvem o que o CSS não
  resolve: timbre e "página X de Y" repetidos, com `pageNumber`/`totalPages`.
- PDF vira **arquivo**: anexável, arquivável, gerável em lote e por fila — e pg-boss já
  está previsto na stack para exatamente esse tipo de trabalho.
- Reaproveita o template do caminho A. Não é motor de layout novo, é transporte novo.

**Contra**
- **Precisa de PR no contrato do front** antes de existir. Caminho serial, custo real.
- **Muda a imagem de produção.** `node:24-slim` não tem as libs de sistema do Chromium.
  Medido nesta máquina: 389 MB o Chromium, 262 MB o `headless_shell` — e o `Dockerfile`
  é o **mesmo do serviço `migrate`**, que passaria a carregar um browser para aplicar SQL.
  Mitigação: estágio separado ou serviço próprio de renderização.
- Processo de browser num VPS único, ao lado do Postgres. Concorrência precisa de teto;
  sem ele, um lote de relatório derruba a API.
- **Duas armadilhas de isolamento, e as duas são novas neste repo:**
  1. O motor de PDF **não pode abrir conexão própria**. O dado sai da transação que já tem
     o GUC `app.current_tenant` (`src/core/tenancy/contexto.ts`); o renderizador recebe
     dado pronto, nunca uma query. Conexão à parte é a armadilha nº1 do `CLAUDE.md` com
     roupa nova.
  2. **Chromium buscando URL é uma requisição saindo do servidor.** O legado guarda foto
     como *caminho*. Template que aceite URL arbitrária transforma a rota de impressão em
     SSRF. Imagem entra embutida ou por origem em allowlist — não por `<img src>` livre.
- Impressão vira `GET`, e a borda só audita mutação (`onSend` da transação). "Quem imprimiu
  a via do cliente" não é gravado por ninguém hoje.

### C — Server-side: biblioteca de PDF programática

`pdfkit`, `pdf-lib` ou `@react-pdf/renderer` desenhando o PDF em código, sem browser.

**A favor**
- Imagem leve. Sem Chromium, sem libs de sistema, `node:24-slim` continua servindo.
- Determinístico e barato em RAM; escala melhor por processo que um browser.
- Para **etiqueta**, é onde a lib é mais forte: posicionamento absoluto em mm é o modelo
  nativo dela, e `Page.Columns = 4` do QuickReport traduz quase literalmente.

**Contra**
- **Layout em código.** É exatamente a mecânica que produziu 199 formulários no legado:
  cada variante é um arquivo, cada ajuste é um deploy. O §2 diz que esse é o custo dominante.
- **Segundo motor de layout no projeto.** Design system, fontes e tokens do front não
  atravessam; o documento impresso passa a divergir da tela por construção.
- Grade com quebra por ambiente, altura variável de linha e repetição de cabeçalho é
  trabalho manual — em HTML é `break-inside: avoid`.
- Também precisa de PR no contrato (mesmo custo do B, sem os ganhos de fidelidade de página).

## 5. Recomendação

**A agora, escrito para virar B depois. C reservado para etiqueta, se e só se a fidelidade
física reprovar em papel.**

Não é meio-termo: é a leitura de que **a escolha cara é o template, não o motor**. HTML+CSS
é o único formato que os dois motores consomem. Escrever o orçamento impresso como
componente do front destrava a fase 1 sem tocar no contrato, e produz exatamente o insumo
que o Chromium server-side consumiria — o trabalho não é jogado fora, é adiantado.

Sequência lógica (ordem, não calendário):

1. **Timbre no contrato** (§6.1) — bloqueia tudo, inclusive A.
2. **Orçamento impresso no front**, com os cinco eixos do §2 como props. Fase 1 fechada.
3. **Romaneio de entrega** no mesmo esqueleto — o legado o tem em `RltEntregaMercadoria` /
   `RltRetiradaMercadoria`, e ele é uma grade agrupada por ambiente, igual ao orçamento.
4. **Etiqueta em papel real.** É aqui que a decisão se prova. Reprovou na margem física →
   é o gatilho de B (ou de C só para etiqueta), não antes.
5. **B quando aparecer o primeiro requisito que A não alcança**: anexar PDF em e-mail,
   guardar a via emitida, ou gerar em lote. Aí o custo da PR de contrato e do Chromium na
   imagem tem contrapartida, e o template já existe.

**O que me faria mudar de recomendação:** se a resposta à pergunta 8.1 for "sim, o orçamento
tem de sair anexado num e-mail" já na fase 1. Aí A não é um passo em direção a B — é um
desvio, e o certo é pagar a PR de contrato de uma vez.

**Risco assumido, dito na cara:** dois modos de renderizar o mesmo documento podem divergir.
Mitigação é estrutural, não disciplinar — **um único arquivo de template**, e o servidor
trocando só o transporte. No dia em que houver duas cópias do layout, esta ADR falhou.

## 6. O que bloqueia QUALQUER opção — gaps do contrato

### 6.1 Não existe timbre. Nenhuma opção imprime sem isso.

`VinculoDeEmpresa` (`GET /auth/tenants`) tem `tenantId`, `name`, `role`, `features`. Só.
Sem CNPJ, sem endereço, sem telefone, sem logo. O legado guarda quatro colunas de imagem em
`empresa` (`imagem1`, `imagem2`, `Emp_ImagemVertical`, `Emp_ImagemTela`) porque documento
impresso é papel timbrado. **Isto é PR no `cabinet-erp-web`, e é o primeiro passo de
qualquer caminho** — inclusive do client-side, que não precisa de nada mais.

### 6.2 Impressão não deixa rastro

`audit_log` é escrito pela borda no `onSend` de mutação. `GET` de PDF não é mutação. Se
"quem imprimiu a via do cliente, e quando" for pergunta de negócio, precisa de decisão
própria — e não é decisão de biblioteca.

### 6.3 Foto é caminho, e caminho não é arquivo

`Pro_foto` é `nvarchar` no legado: aponta para um arquivo no disco de uma máquina que não
é esta. Antes de qualquer documento com foto, existe uma decisão de armazenamento de imagem
que ninguém tomou. Vale para A e para B; em B ela vem com SSRF junto (§4-B).

### 6.4 O documento precisa virar arquivo?

Se sim, A não fecha o requisito — ver §5.

## 7. Consequências

**Aceitando a recomendação:** nenhuma dependência nova em nenhum dos dois repos nesta
rodada · nenhuma mudança na imagem de produção · uma PR no contrato do front, só pelo
timbre (§6.1) · uma dívida registrada e nomeada: fidelidade de etiqueta não está provada
até sair em papel.

**Recusando e indo direto ao B:** PR de contrato para as rotas de impressão (serial, por
memória) · `deploy/Dockerfile` deixa de ser `node:24-slim` puro e o serviço `migrate` passa
a carregar browser · teto de concorrência vira requisito de operação · duas regras novas de
isolamento a escrever e testar (§4-B) · em troca, fidelidade determinística e PDF como
arquivo desde o primeiro documento.

**Recusando e indo ao C:** imagem leve preservada, mas o layout volta a morar em código —
o mecanismo que produziu os 199 formulários que este ERP está substituindo.

## 8. Perguntas que só o user responde

1. **Orçamento impresso da fase 1 precisa sair como arquivo PDF** (anexo de e-mail, via
   arquivada), ou basta sair na impressora / "salvar como PDF" do browser?
2. **Etiqueta é requisito de fase 1** ou vem depois? Ela é o caso que mais empurra para B/C.
3. Dos cinco eixos do §2, **quantos nascem agora?** Um só template "com foto, por ambiente,
   com valor" fecha a fase 1?
4. **Timbre** (§6.1): abre PR no front agora, junto desta ADR, ou entra numa rodada própria?
5. Impressão tem de deixar rastro auditável (§6.2)?
