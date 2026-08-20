/**
 * As PESSOAS dentro do parceiro — `partner_contacts`, da migração `0025`.
 *
 * `partners` guarda os telefones do PARCEIRO desde a `0021`. O que falta, e o
 * legado tem numa tabela à parte, são as pessoas: o comprador, a esposa que
 * decide, o arquiteto da obra — cada uma com telefone, e-mail e vínculo próprios.
 * Com uma linha só, quem opera escolhe um contato e escreve o resto na
 * observação; dois meses depois ninguém sabe para quem ligar.
 *
 * ## Por que a regra está aqui e não dentro do handler
 *
 * **O contrato ainda não publica `contacts`.** A operação de parceiro existe, mas
 * `PartnerDto`/`PartnerDetailDto` não têm o campo, e o serializador do Fastify
 * apaga em silêncio o que não está no schema: devolver a sub-lista hoje seria
 * escrever código que o servidor descarta na saída, sem erro e sem aviso. Então
 * nada aqui é chamado pelas rotas ainda — a fiação entra no commit do
 * `pnpm sync:contract` que trouxer o bloco 2 (`cabinet-erp-web#255`), e
 * `tests/parceiro-contatos.test.ts` tem um caso que fica VERMELHO nesse dia,
 * listando o que ligar.
 *
 * O mesmo caminho da escrita de lookup (#38 → #41): a regra entra antes,
 * exercitada contra Postgres de verdade; a rota entra quando o contrato existir.
 *
 * ## A camada
 *
 * Tabela da ORGANIZAÇÃO — sem `tenant_id`, sem RLS, como `partners`. Nenhuma
 * consulta daqui escreve `WHERE tenant_id`: não há o que recortar. Quem decide
 * se ESTA empresa enxerga o parceiro é `partner_tenant`, na leitura do cadastro,
 * antes de qualquer chamada a este arquivo.
 */

import type { PoolClient } from 'pg'
import { camposInvalidos, type ErroDeCampo } from '../../core/http/problema.ts'

/** O que o cliente manda por contato. Espelha as colunas da `0025`. */
export type CorpoDeContato = {
  name?: string | null
  relationship?: string | null
  mobilePhone?: string | null
  businessPhone?: string | null
  email?: string | null
  notes?: string | null
  active?: boolean | null
}

type LinhaDeContato = {
  id: string
  name: string
  relationship: string | null
  mobile_phone: string | null
  business_phone: string | null
  email: string | null
  notes: string | null
  active: boolean
}

const COLUNAS = `id, name, relationship, mobile_phone, business_phone, email, notes, active`

/**
 * Os contatos do parceiro, na ordem da tela.
 *
 * `ORDER BY sort_order, name` e não só `sort_order`: dois contatos com a mesma
 * ordem (o legado tem, porque lá a coluna nem sempre foi preenchida) voltariam na
 * ordem física, e a lista trocaria de ordem entre dois GET do mesmo parceiro. O
 * desempate por nome é arbitrário, mas é ESTÁVEL, que é o que importa.
 */
export async function contatosDe(
  cliente: PoolClient,
  parceiroId: string,
): Promise<Record<string, unknown>[]> {
  const { rows } = await cliente.query<LinhaDeContato>(
    `SELECT ${COLUNAS} FROM partner_contacts
      WHERE partner_id = $1 ORDER BY sort_order, name`,
    [parceiroId],
  )
  return rows.map(paraDto)
}

/**
 * Substitui a lista INTEIRA — apagar e regravar, como o `PUT` de orçamento faz
 * com itens e ambientes.
 *
 * Não é atalho: casar linha a linha por id ressuscitaria o contato que o operador
 * apagou na tela, porque o pedido que não menciona uma linha é justamente o
 * pedido que a apaga. `PUT` substitui o registro inteiro, e a sub-lista é parte
 * do registro.
 *
 * **O preço, e ele é declarado:** o `id` de cada contato MUDA a cada gravação.
 * Enquanto ninguém referenciar contato por id (nada referencia hoje), isso não
 * custa nada. No dia em que alguma coisa apontar para um contato — histórico de
 * ligação, e-mail enviado — este método passa a ser errado, e o commit que criar
 * essa referência é quem tem de trocá-lo por casamento por id.
 *
 * Roda dentro da transação que a borda abriu: `DELETE` seguido de `INSERT` sem
 * transação deixaria o parceiro sem contato nenhum se o segundo comando falhasse.
 */
export async function substituirContatos(
  cliente: PoolClient,
  parceiroId: string,
  corpos: CorpoDeContato[],
): Promise<Record<string, unknown>[]> {
  conferirContatos(corpos)

  await cliente.query('DELETE FROM partner_contacts WHERE partner_id = $1', [parceiroId])
  for (const [posicao, corpo] of corpos.entries()) {
    await cliente.query(
      `INSERT INTO partner_contacts
         (partner_id, name, relationship, mobile_phone, business_phone, email, notes,
          sort_order, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        parceiroId,
        (corpo.name as string).trim(),
        vazioVira(corpo.relationship),
        vazioVira(corpo.mobilePhone),
        vazioVira(corpo.businessPhone),
        vazioVira(corpo.email),
        vazioVira(corpo.notes),
        // A ordem é a POSIÇÃO no array, não um número que o cliente manda. A tela
        // ordena arrastando, e o que ela sabe é a sequência; aceitar um
        // `sortOrder` do corpo abriria a porta para dois contatos com a mesma
        // ordem — que é como o legado chegou ao desempate por nome na leitura.
        posicao,
        // Ausente é ATIVO: contato que acabou de ser digitado na tela é contato em
        // uso. O contrato ainda não declara o campo; quando declarar, é aqui que
        // a regra dele entra.
        corpo.active ?? true,
      ],
    )
  }
  return contatosDe(cliente, parceiroId)
}

/**
 * O nome é o único obrigatório, e é obrigatório por um motivo prático: contato
 * sem nome é linha que a tela mostra em branco e ninguém sabe apagar. Telefone,
 * e-mail e vínculo faltando são normais — o legado tem contato de que só se sabe
 * o nome e o celular.
 *
 * O caminho do erro leva a POSIÇÃO (`contacts.1.name`), como `variants.0.priceCents`
 * do produto: é assim que o formulário acha o controle da linha errada. Sem o
 * índice, o operador com cinco contatos recebe "informe o nome" e não sabe de qual.
 */
function conferirContatos(corpos: CorpoDeContato[]): void {
  const erros: ErroDeCampo[] = []
  for (const [posicao, corpo] of corpos.entries()) {
    if (!corpo.name?.trim()) {
      erros.push({ path: `contacts.${posicao}.name`, message: 'Informe o nome do contato.' })
    }
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/** String em branco vira `null` — o mesmo motivo do resto do módulo: `''`
 *  guardado é lixo que a tela teria de distinguir de "sem valor". */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

function paraDto(linha: LinhaDeContato): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    relationship: linha.relationship,
    mobilePhone: linha.mobile_phone,
    businessPhone: linha.business_phone,
    email: linha.email,
    notes: linha.notes,
    active: linha.active,
  }
}
