/**
 * `GET /api/employees` — os colaboradores da EMPRESA ATIVA.
 *
 * Pessoa é cadastro da ORGANIZAÇÃO (`employees`, sem RLS): a mesma pessoa entra
 * uma vez e trabalha em quantas empresas do grupo precisar. O que é por empresa é
 * o VÍNCULO (`employee_company`, com RLS + FORCE), e é dele que esta listagem
 * parte — a mesma forma de parceiro, e o oposto do catálogo, que é compartilhado.
 *
 * A consequência é o que se quer: trocar a empresa ativa MUDA esta lista, sem que
 * nenhuma consulta daqui escreva `WHERE tenant_id`. Quem recorta é a política do
 * Postgres, sobre a empresa que a borda declarou na transação deste request.
 *
 * Somente leitura neste corte, como o contrato descreve: é daqui que sai o combo
 * de Consultor(a) do orçamento. O formulário de RH (≈30 campos) tem corte próprio.
 */

import type { RouteHandlerMethod } from 'fastify'
import { pedidoInvalido, TIPO } from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'

/**
 * O que esta listagem publica para ordenar.
 *
 * **`sector` e `jobTitle` ficam de fora, e não é esquecimento:** o contrato os
 * declara no `EmployeeDto`, mas **não existe coluna** para eles em `employees` —
 * nenhuma migração criou. Publicá-los aqui faria o primeiro clique de cabeçalho
 * virar erro de SQL; deixá-los fora faz o mesmo clique virar 400 com a whitelist
 * na mensagem, que é o defeito visível em vez do 500.
 *
 * `active` é expressão e não coluna crua — ver `ATIVO`.
 */
const CAMPOS: MapaDeCampos = {
  name: { coluna: 'e.name', variante: 'text' },
  active: { coluna: '(e.active AND ec.active)', variante: 'boolean' },
}

/**
 * Ativo é a conjunção dos DOIS níveis, e a escolha é do propósito da rota.
 *
 * `employees.active` é o cadastro no grupo (pessoa desligada da organização);
 * `employee_company.active` é o vínculo com ESTA empresa. `EmployeeDto` carrega
 * **um** `active` só — diferente de `PartnerDto`, que leva `active` e
 * `registrationActive` separados e por isso pode mostrar os dois.
 *
 * Tendo um campo só, ele tem de responder à pergunta que a tela faz: *esta pessoa
 * pode ser escolhida como Consultor(a) deste orçamento?* Quem saiu da organização
 * não pode, mesmo com o vínculo antigo ligado. Por isso `AND`, e não `ec.active`
 * sozinho — que ofereceria um demitido no combo.
 */
const ATIVO = '(e.active AND ec.active)'

/**
 * Onde o `q` procura. Só o nome — de propósito.
 *
 * `employees.email` seria o outro candidato, e ficou fora porque o `EmployeeDto`
 * não o devolve: buscar num campo invisível faz a lista responder a um termo que
 * a tela não mostra, e quem olha não tem como saber por que aquela linha apareceu.
 */
const BUSCA_EM = ['e.name'] as const

type Linha = {
  id: string
  name: string
  active: boolean
  total: string
}

export function rotasDePessoas(): Record<string, RouteHandlerMethod> {
  return {
    ListEmployees: async (req, reply) => {
      const consulta = req.query as PedidoDeLista
      recusarFiltroNaoPublicado(consulta)

      // O recorte é calculado ANTES de olhar a conexão, como nas outras
      // listagens: `sortBy` inválido é 400 mesmo sem empresa ativa, senão o
      // mesmo pedido errado responderia 400 numa sessão e 200 vazio na outra.
      const recorte = recortar(consulta, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
      })

      // Sem empresa ativa a leitura de LISTA é vazia, não erro — semântica do
      // contrato, e aqui ela é também mecânica: sem empresa não há vínculo, e é
      // do vínculo que a lista parte. Repare que não há conexão aberta neste
      // caminho: a borda nem chega a pegar uma.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<Linha>(
        `SELECT count(*) OVER () AS total,
                e.id, e.name, ${ATIVO} AS active
           FROM employee_company ec
           JOIN employees e ON e.id = ec.employee_id
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map(paraDto),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },
  }
}

/**
 * `filters` não é parâmetro desta operação — e recusar é melhor que servir.
 *
 * `/api/partners` e `/api/products` publicam `filters` no contrato; **este
 * caminho declara só `q`, `sortBy`, `sortDesc`, `page` e `pageSize`**. O
 * `recortar` aplicaria o filtro se ele chegasse, porque a fronteira é uma só e
 * não sabe qual recurso a chamou — então quem sabe é o recurso, aqui, do mesmo
 * jeito que `/api/partners` recusa `role` desconhecido.
 *
 * 400 e não silêncio: aceitar faria este servidor oferecer uma capacidade que o
 * contrato não descreve e que o cliente gerado não sabe pedir — e ignorar faria a
 * lista voltar inteira com a tela exibindo a condição que ninguém aplicou.
 */
function recusarFiltroNaoPublicado(consulta: PedidoDeLista): void {
  if (consulta.filters === undefined && consulta.joinOperator === undefined) return
  throw pedidoInvalido(
    '`/api/employees` não publica `filters`; o contrato declara q, sortBy, sortDesc, page e pageSize.',
    TIPO.filtroInvalido,
  )
}

function paraDto(linha: Linha): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    active: linha.active,
    // `sector` (kind `SETOR`) e `jobTitle` (kind `CARGO`) estão no contrato e
    // NÃO existem no banco: nenhuma migração criou coluna para eles. `null` é o
    // que o contrato reserva para "não informado", e é a resposta honesta
    // enquanto a coluna não nasce — inventar aqui seria pior. Vira dado de
    // verdade no corte do cadastro de colaborador, junto com o POST/PUT.
    sector: null,
    jobTitle: null,
  }
}
