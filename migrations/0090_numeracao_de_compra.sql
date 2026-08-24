-- Os dois documentos de compra ganham de onde tirar número.
--
-- A `0037` e a `0038` criaram `purchase_requests.number` e
-- `purchase_orders.number` como `varchar(30) NOT NULL` **sem fonte nenhuma**, e
-- os schemas de escrita do contrato (`PurchaseRequestWriteRequest`,
-- `PurchaseOrderWriteRequest`) **não têm campo `number`**: quem numera é o
-- servidor. Enquanto nenhum handler existia, a lacuna não tinha sintoma — o
-- primeiro `INSERT` do primeiro handler é que responderia
-- `null value in column "number" violates not-null constraint`.
--
-- **A alternativa que este arquivo existe para não escrever é `MAX(number)+1`.**
-- A `0016` já a proibiu por extenso: "o número vem do `DEFAULT nextval(...)` —
-- nunca de `MAX(number)+1`, que é como o legado dava o mesmo número a dois
-- operadores". Dois compradores montando ordem no mesmo segundo leem o mesmo
-- máximo, e o segundo `INSERT` só descobre a colisão porque HÁ índice único
-- (`uq_purchase_orders_numero`) — o sintoma vira erro 500 intermitente em vez de
-- dado errado, o que é melhor e continua sendo defeito.
--
-- `nextval` não volta atrás em ROLLBACK, e isso é de propósito: buraco na
-- numeração é o preço de dois operadores nunca receberem o mesmo número.
--
-- **Sequência é objeto do BANCO, não da empresa**, então a numeração é do grupo
-- inteiro: a empresa A tira o pedido 41 e a B, o 42. É o mesmo desenho de
-- `order_number_seq` e `quote_number_seq`, e a unicidade continua sendo por
-- empresa (`uq_purchase_requests_numero` é `(tenant_id, number)`) — o que a
-- sequência garante é que ninguém precisa coordenar nada para gerar o próximo.

CREATE SEQUENCE purchase_request_number_seq AS bigint START 1;
CREATE SEQUENCE purchase_order_number_seq AS bigint START 1;

-- **E por que NÃO há `ALTER COLUMN number SET DEFAULT` aqui.**
--
-- O desenho óbvio seria `DEFAULT nextval('...')::text`, igual ao das outras seis
-- tabelas numeradas deste repo. Ele foi escrito, aplicado e **medido — e quebra o
-- `pnpm db:pull`**: `drizzle-kit` trata o default de uma coluna TEXTUAL como
-- literal de string e emite
-- `varchar({ length: 30 }).default((nextval(\'purchase_request_number_seq')`,
-- que não compila. As outras seis escapam porque a coluna delas é `bigint`, e aí
-- o gerador embrulha em `sql\`…\`` corretamente.
--
-- O par `db:pull` + `check:schema` é obrigatório em toda migração deste repo (o
-- job `schema-tipado` refaz o pull contra um Postgres limpo), então um default
-- que não sobrevive ao pull não é uma inconveniência: é a migração deixando o CI
-- vermelho para sempre.
--
-- **O que se perde e o que NÃO se perde.** A garantia que importa é a SEQUÊNCIA,
-- não o `DEFAULT`: `src/modules/compras/rotas.ts` pede
-- `nextval('purchase_request_number_seq')::text` dentro do próprio `INSERT`, num
-- comando só, e por isso continua sem corrida e sem leitura prévia — que é tudo
-- o que a `0016` cobra. O que se perde é o número automático para quem inserir
-- por SQL cru (seed, teste, correção à mão): ali o `number` passa a ser
-- obrigatório no comando, e a falta dele reprova em voz alta com o `NOT NULL`.
GRANT USAGE ON SEQUENCE purchase_request_number_seq TO cabinet_app;
GRANT USAGE ON SEQUENCE purchase_order_number_seq TO cabinet_app;
