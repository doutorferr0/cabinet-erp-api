/**
 * `/api/partners` — uma tabela, três telas.
 *
 * Fornecedor, Cliente e Profissional Externo são PAPÉIS do mesmo cadastro, e o
 * `role` recorta. Não é economia de rota: unificar é o padrão Party/Role, e é o
 * que permite ao mesmo CNPJ ser cliente numa venda e fornecedor numa compra sem
 * dois cadastros que divergem no dia em que o endereço muda.
 *
 * ## Os dois níveis, e o que cada código significa
 *
 * O cadastro é do GRUPO; o vínculo é da EMPRESA. Daí a tabela de recusas:
 *
 * | pedido | resposta | por quê |
 * |---|---|---|
 * | listagem sem empresa ativa | `{rows:[],total:0}` | estado legítimo, não erro |
 * | detalhe/escrita sem empresa ativa | **409** | o recurso EXIGE empresa, e o front trata como pendência de ação |
 * | id que não existe no grupo | **404** | |
 * | id que existe no grupo, sem vínculo aqui | **404** | dizer "existe, mas não é sua" abriria o cadastro da vizinha |
 * | documento já cadastrado no grupo | **409 + `existingPartnerId`** | é o que habilita "vincular ao cadastro existente" |
 * | laço na hierarquia | **400** | A→B→A não é hierarquia, é laço |
 *
 * O 404 do "sem vínculo" é a mesma decisão do servidor falso do front, e ele
 * documenta o motivo: buscar no cadastro da ORG abriria parceiro da vizinha.
 * Difere do 403 usado em empresa-sem-vínculo porque lá o `tenantId` já é público
 * (viaja em `/auth/tenants`) e aqui a existência do cadastro é justamente o que
 * não se pode confirmar.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  naoImplementado,
  pedidoInvalido,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { PedidoDeLista } from '../../core/listagem/consulta.ts'
// Uma cópia só desta pergunta. Ela nasceu na ficha do colaborador
// (`sectorId`/`jobTitleId`) e é a MESMA aqui — `catalog_lookups` é tabela da
// organização, e "este uuid é do `kind` certo?" não muda de resposta por módulo.
// Quando um terceiro recurso precisar dela, ela muda de casa para `catalogo/`;
// duplicar agora já criaria as duas fronteiras que o repo proíbe.
import { ehLookupDoKind } from '../pessoas/consulta.ts'
import {
  cadastroDoGrupo,
  fechariaLaco,
  KIND_DA_CATEGORIA,
  type LinhaDeParceiro,
  listar,
  PAPEIS,
  type Papel,
  porDocumento,
  porId,
  visivelNaEmpresa,
} from './consulta.ts'
import { atualizarContato, type CorpoDeContato, criarContato, listarContatos } from './contatos.ts'

type ContaBancaria = {
  bankNumber?: string | null
  bankName?: string | null
  branchNumber?: string | null
  accountNumber?: string | null
}

/**
 * Endereço do parceiro. Objeto no contrato e ONZE colunas no banco — a mesma
 * economia de `payoutBankInfo`: os sete campos só fazem sentido juntos, e
 * parceiro sem endereço manda o objeto inteiro em `null` em vez de sete nulos
 * que a tela teria de recombinar para descobrir que não há endereço nenhum.
 */
type Endereco = {
  zipCode?: string | null
  street?: string | null
  number?: string | null
  complement?: string | null
  district?: string | null
  city?: string | null
  state?: string | null
}

type CorpoDeEscrita = {
  document?: string | null
  legalName?: string | null
  tradeName?: string | null
  email?: string | null
  isCustomer?: boolean | null
  isSupplier?: boolean | null
  isProfessional?: boolean | null
  code?: string | null
  paymentTerms?: string | null
  active?: boolean | null
  registration?: string | null
  payoutBankInfo?: ContaBancaria | null
  mobilePhone?: string | null
  businessPhone?: string | null
  homePhone?: string | null
  fax?: string | null
  address?: Endereco | null
  // Bloco 2: os outros dois endereços que o legado guarda, e os quatro campos
  // que descrevem o vínculo de trabalho de quem mora no comercial.
  billingAddress?: Endereco | null
  businessAddress?: Endereco | null
  businessName?: string | null
  businessRole?: string | null
  businessDocument?: string | null
  foundedOn?: string | null
  // Bloco 3: os quatro campos da aba `Principal` que descrevem a PESSOA. O RG
  // leva três (`identityDocument`/`identityIssuer`/`identityIssuerState`), como
  // no formulário do legado, e continuam campos SOLTOS — não viram objeto, ao
  // contrário do endereço: quem sabe o número do RG sem saber o órgão continua
  // sabendo, e colapsá-los para `null` junto perderia isso.
  personType?: string | null
  identityDocument?: string | null
  identityIssuer?: string | null
  identityIssuerState?: string | null
  gender?: string | null
  birthDate?: string | null
  // Os seis da fase 1. `categoryName` e `specifierName` NÃO entram: são
  // derivados do JOIN, e aceitá-los de volta abriria a porta para o nome
  // divergir do id — a mesma decisão que o contrato já tomou em `parentName`.
  stateRegistration?: string | null
  ruralProducerRegistration?: string | null
  categoryId?: string | null
  specifierId?: string | null
  notes?: string | null
  facebook?: string | null
  instagram?: string | null
  parentId?: string | null
  deliveryDays?: number | null
  minimumBillingCents?: number | null
  buyingCompanies?: unknown[]
  groupMinimums?: unknown[]
}

type CorpoDeVinculo = {
  code?: string | null
  paymentTerms?: string | null
  active?: boolean | null
}

export function rotasDeParceiros(): Record<string, RouteHandlerMethod> {
  return {
    ListPartners: async (req, reply) => {
      const consulta = req.query as PedidoDeLista & { role?: string }
      const papel = papelDoPedido(consulta.role)

      // Sem empresa ativa a LEITURA de lista devolve vazio, por semântica do
      // contrato — diferente do detalhe por id, que é 409. Repare que não há
      // conexão aberta neste caminho: a borda nem chega a pegar uma.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const { linhas, total } = await listar(req.db, consulta, papel)
      return reply.send({ rows: linhas.map(paraDto), total })
    },

    GetPartner: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const linha = await porId(cliente, id)
      if (linha === null) throw naoEncontrado('Parceiro não encontrado.')
      return reply.send(paraDto(linha))
    },

    CreatePartner: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const corpo = req.body as CorpoDeEscrita
      const empresa = req.empresaAtiva as string

      conferirCampos(corpo)
      const documento = vazioVira(corpo.document)
      if (documento !== null) {
        const existente = await porDocumento(cliente, documento)
        if (existente !== null) {
          // O membro de extensão que a tela usa para oferecer o vínculo. Sem
          // ele o 409 vira beco sem saída: o operador vê "já cadastrado" e não
          // tem como chegar ao cadastro que já existe.
          throw conflito('Documento já cadastrado no grupo.', TIPO.documentoJaCadastrado, {
            existingPartnerId: existente.id,
          })
        }
      }
      await conferirPai(cliente, null, corpo.parentId ?? null)
      await conferirApoios(cliente, null, corpo)

      const cadastro = colunasDoCadastro(corpo, documento)
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO partners (${cadastro.map(([coluna]) => coluna).join(', ')})
         VALUES (${cadastro.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING id`,
        cadastro.map(([, valor]) => valor),
      )
      const id = rows[0]?.id as string
      await cliente.query(
        `INSERT INTO partner_tenant (tenant_id, partner_id, code, payment_terms, active)
         VALUES ($1,$2,$3,$4,$5)`,
        [empresa, id, vazioVira(corpo.code), vazioVira(corpo.paymentTerms), corpo.active ?? true],
      )
      return reply.code(201).send(paraDto(await exigirLinha(cliente, id)))
    },

    UpdatePartner: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDeEscrita

      if ((await porId(cliente, id)) === null) throw naoEncontrado('Parceiro não encontrado.')
      conferirCampos(corpo)
      await conferirSubstituicaoDeCompras(cliente, id)
      const documento = vazioVira(corpo.document)
      if (documento !== null) {
        const dono = await porDocumento(cliente, documento)
        if (dono !== null && dono.id !== id) {
          throw conflito('Documento já cadastrado no grupo.', TIPO.documentoJaCadastrado, {
            existingPartnerId: dono.id,
          })
        }
      }
      await conferirPai(cliente, id, corpo.parentId ?? null)
      await conferirApoios(cliente, id, corpo)

      // `PUT` substitui o registro INTEIRO: campo ausente é campo apagado, e é
      // por isso que o front devolve como veio tudo o que a tela não mostra.
      // Fazer merge aqui seria desfazer essa regra do lado de cá e transformar
      // "apagar o registro profissional" numa operação impossível.
      const cadastro = colunasDoCadastro(corpo, documento)
      await cliente.query(
        `UPDATE partners
            SET ${cadastro.map(([coluna], i) => `${coluna} = $${i + 2}`).join(', ')},
                updated_at = now()
          WHERE id = $1`,
        [id, ...cadastro.map(([, valor]) => valor)],
      )
      // Sem `WHERE tenant_id`: a política do UPDATE já recorta, e ela tem
      // `WITH CHECK` — a linha não pode nem ser movida para outra empresa.
      await cliente.query(
        `UPDATE partner_tenant
            SET code = $2, payment_terms = $3, active = $4, updated_at = now()
          WHERE partner_id = $1`,
        [id, vazioVira(corpo.code), vazioVira(corpo.paymentTerms), corpo.active ?? false],
      )
      return reply.send(paraDto(await exigirLinha(cliente, id)))
    },

    // --- a grade de contatos, sub-recurso do parceiro ------------------------
    //
    // Sub-recurso e não `contacts[]` no `PartnerDto`: o `PUT` de parceiro é
    // INTEGRAL, e coleção dentro dele faria a tela que não mostra os contatos
    // apagá-los ao gravar. A razão está escrita no contrato, e é a mesma forma
    // das variantes de produto.
    //
    // Os três passam por `visivelNaEmpresa` ANTES de tocar em `partner_contacts`:
    // a tabela é da ORGANIZAÇÃO e não tem política, então o recorte por empresa
    // é esta pergunta, não o banco.

    ListPartnerContacts: async (req, reply) => {
      const { partnerId } = req.params as { partnerId: string }
      // Sem empresa ativa, LISTA vazia — e não 409. É a semântica do contrato
      // (ele não declara 409 nesta operação, só nas duas escritas), e o motivo é
      // o de sempre: o operador recém-criado ainda não escolheu empresa, e isso
      // não é erro do cliente. Repare que a borda nem abriu conexão.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })
      if (!(await visivelNaEmpresa(req.db, partnerId))) {
        throw naoEncontrado('Parceiro não encontrado.')
      }
      const { linhas, total } = await listarContatos(req.db, partnerId, req.query as PedidoDeLista)
      return reply.send({ rows: linhas, total })
    },

    CreatePartnerContact: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { partnerId } = req.params as { partnerId: string }
      if (!(await visivelNaEmpresa(cliente, partnerId))) {
        throw naoEncontrado('Parceiro não encontrado.')
      }
      return reply
        .code(201)
        .send(await criarContato(cliente, partnerId, req.body as CorpoDeContato))
    },

    UpdatePartnerContact: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { partnerId, contactId } = req.params as { partnerId: string; contactId: string }
      if (!(await visivelNaEmpresa(cliente, partnerId))) {
        throw naoEncontrado('Parceiro não encontrado.')
      }
      const contato = await atualizarContato(
        cliente,
        partnerId,
        contactId,
        req.body as CorpoDeContato,
      )
      // `null` cobre os dois casos, e os dois são 404: o contato não existe, ou
      // existe e é de OUTRO parceiro. Distinguir confirmaria a existência de um
      // contato que este caminho não pode ver — o mesmo raciocínio do 404 de
      // parceiro sem vínculo.
      if (contato === null) throw naoEncontrado('Contato não encontrado.')
      return reply.send(contato)
    },

    LinkPartner: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = (req.body ?? {}) as CorpoDeVinculo
      const empresa = req.empresaAtiva as string

      // Aqui a pergunta é sobre o cadastro do GRUPO, não sobre o vínculo — o
      // ponto da operação é justamente vincular quem ainda não está vinculado.
      if ((await cadastroDoGrupo(cliente, id)) === null) {
        throw naoEncontrado('Parceiro não encontrado.')
      }
      // Vincular de novo REESCREVE o vínculo em vez de conflitar: o operador que
      // repete a ação quer o vínculo existindo, e é isso que ele passa a ter.
      await cliente.query(
        `INSERT INTO partner_tenant (tenant_id, partner_id, code, payment_terms, active)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, partner_id) DO UPDATE
            SET code = EXCLUDED.code, payment_terms = EXCLUDED.payment_terms,
                active = EXCLUDED.active, updated_at = now()`,
        [empresa, id, vazioVira(corpo.code), vazioVira(corpo.paymentTerms), corpo.active ?? true],
      )
      // `link` e não `create`: o `ON CONFLICT DO UPDATE` acima faz esta rota ser
      // criação NUMA vez e edição nas seguintes, e nenhum dos dois verbos
      // descreve as duas. O que ela sempre é, é vincular.
      auditar(req, { acao: 'link' })
      return reply.code(201).send(paraDto(await exigirLinha(cliente, id)))
    },
  }
}

/**
 * Detalhe e escrita EXIGEM empresa; listagem não.
 *
 * `req.db` só é `undefined` em rota de domínio quando a sessão não tem empresa
 * ativa — a borda não abre transação nesse caso. Aqui isso vira 409.
 */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

function papelDoPedido(role: string | undefined): Papel | undefined {
  if (role === undefined || role === '') return undefined
  if (!(PAPEIS as readonly string[]).includes(role)) {
    // Papel desconhecido é 400, nunca filtro ignorado: a tela de Fornecedores
    // mostraria clientes e ninguém desconfiaria de uma lista cheia.
    throw pedidoInvalido(`role inválido: ${role}.`, TIPO.papelInvalido)
  }
  return role as Papel
}

/**
 * O corpo TRAZ configuração de compras? Por VALOR, nunca por presença.
 *
 * `Object.hasOwn` disparava em `deliveryDays: null` e `buyingCompanies: []` — e
 * o contrato manda o `PUT` mandar o registro INTEIRO, então editar o nome
 * fantasia de um parceiro que nem é fornecedor mandava os quatro campos vazios e
 * levava 501, sem nada de compras ter mudado. É também o critério que
 * orçamento e pedido já usam para `serviceItems`, e duas leituras de "veio no
 * corpo" no mesmo servidor é como um `[]` passa num recurso e reprova no outro.
 */
function trazConfiguracaoDeCompras(corpo: CorpoDeEscrita): boolean {
  return (
    corpo.deliveryDays != null ||
    corpo.minimumBillingCents != null ||
    (corpo.buyingCompanies?.length ?? 0) > 0 ||
    (corpo.groupMinimums?.length ?? 0) > 0
  )
}

/**
 * O `PUT` substitui o registro INTEIRO — e o que ele não sabe substituir, não
 * pode fingir que substituiu.
 *
 * Corpo SEM configuração de compras num fornecedor que TEM configuração gravada
 * significa, pelo contrato, apagá-la ("mandar `[]` apaga o histórico"). Este
 * servidor ainda não escreve essas linhas, então responder 200 deixaria a
 * configuração intacta enquanto a tela mostraria os campos vazios que acabou de
 * mandar — a divergência só apareceria quando alguém somasse o faturamento
 * mínimo e achasse um número que a tela nega.
 *
 * Recusa em voz alta, e só para quem realmente tem o dado: parceiro sem
 * configuração nenhuma — que é todo parceiro hoje, porque nenhuma rota a grava —
 * passa direto.
 */
async function conferirSubstituicaoDeCompras(cliente: PoolClient, id: string): Promise<void> {
  const { rows } = await cliente.query<{ tem: boolean }>(
    `SELECT EXISTS (
              SELECT 1 FROM partners
               WHERE id = $1
                 AND (delivery_days IS NOT NULL OR minimum_billing_cents IS NOT NULL)
            )
            OR EXISTS (SELECT 1 FROM partner_buying_company WHERE partner_id = $1)
            OR EXISTS (SELECT 1 FROM partner_group_minimum   WHERE partner_id = $1) AS tem`,
    [id],
  )
  if (rows[0]?.tem === true) {
    throw naoImplementado('substituição da configuração de compras do fornecedor')
  }
}

function conferirCampos(corpo: CorpoDeEscrita): void {
  if (trazConfiguracaoDeCompras(corpo)) {
    throw naoImplementado('configuração de compras do fornecedor')
  }

  const erros: ErroDeCampo[] = []
  if (!corpo.legalName?.trim()) {
    erros.push({ path: 'legalName', message: 'Informe a razão social.' })
  }
  // O schema tem o `partners_papel_check`, mas deixar a violação chegar ao banco
  // devolveria 500 — o operador precisa saber QUAL campo falta, e isso é `fields`.
  if (!corpo.isCustomer && !corpo.isSupplier && !corpo.isProfessional) {
    erros.push({ path: 'isCustomer', message: 'O parceiro precisa de ao menos um papel.' })
  }
  const documento = vazioVira(corpo.document)
  if (documento !== null && !/^\d{11}$|^[0-9A-Z]{14}$/.test(documento)) {
    // Sem máscara, 11 dígitos (CPF) ou 14 posições alfanuméricas (CNPJ, regra da
    // Receita desde 31/07/2026). Quem tira a pontuação é o front, na saída.
    erros.push({ path: 'document', message: 'CPF com 11 dígitos ou CNPJ com 14 posições.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/** Vínculo pai/filho: nem em si mesmo, nem num descendente. Os dois são 400. */
async function conferirPai(
  cliente: PoolClient,
  id: string | null,
  paiId: string | null,
): Promise<void> {
  if (paiId === null) return
  if (id !== null && paiId === id) {
    throw pedidoInvalido('Um parceiro não pode ser pai de si mesmo.', TIPO.hierarquiaEmLaco)
  }
  if ((await cadastroDoGrupo(cliente, paiId)) === null) {
    throw camposInvalidos([{ path: 'parentId', message: 'O parceiro-pai não existe.' }])
  }
  if (id !== null && (await fechariaLaco(cliente, id, paiId))) {
    // O front vê um nível para baixo e nenhum para cima, então A→B→C→A escapa
    // dele por construção. Fechar aqui não é redundância — é a única checagem.
    throw pedidoInvalido(
      'Esse vínculo fecharia um laço na hierarquia de parceiros.',
      TIPO.hierarquiaEmLaco,
    )
  }
}

/**
 * Categoria e especificador são CHAVE, e chave errada tem de ser 400 com o campo
 * apontado — não 500 de violação vinda do banco.
 *
 * Nenhuma das duas checagens é redundante com a FK. A FK diz que o uuid existe em
 * `catalog_lookups`; ela não sabe distinguir uma categoria de uma MARCA, e a
 * ficha exibiria "Tramontina" como categoria do cliente. A do especificador vale
 * pelo motivo oposto: a FK RECUSARIA o uuid inexistente, mas com 500 no meio de
 * uma gravação que o operador não tem como consertar sem saber qual campo errou.
 */
async function conferirApoios(
  cliente: PoolClient,
  id: string | null,
  corpo: CorpoDeEscrita,
): Promise<void> {
  const categoria = corpo.categoryId ?? null
  const especificador = corpo.specifierId ?? null
  const erros: ErroDeCampo[] = []

  // Antes da ida ao banco: o `ck_partners_especificador_nao_e_ele_mesmo` da
  // `0023` também recusa, mas como 500. Diferente do pai, aqui NÃO há busca de
  // laço maior — A indica B e B indica A é situação real (dois profissionais que
  // se indicam), então só o auto-laço é erro.
  if (id !== null && especificador === id) {
    erros.push({
      path: 'specifierId',
      message: 'Um parceiro não pode ser o próprio especificador.',
    })
  }

  // As duas em paralelo: são idas independentes, e encadeá-las dobraria a
  // latência da escrita por nada. Mesmo padrão da ficha do colaborador.
  const [categoriaOk, especificadorOk] = await Promise.all([
    categoria === null ? true : ehLookupDoKind(cliente, categoria, KIND_DA_CATEGORIA),
    especificador === null
      ? true
      : cadastroDoGrupo(cliente, especificador).then((linha) => linha !== null),
  ])
  if (!categoriaOk) erros.push({ path: 'categoryId', message: 'Categoria não encontrada.' })
  // `cadastroDoGrupo` e não `porId`: o especificador é do CADASTRO, como o pai —
  // exigir vínculo com ESTA empresa esconderia o profissional que atende o grupo
  // inteiro e só está vinculado à loja da esquina.
  if (!especificadorOk) {
    erros.push({ path: 'specifierId', message: 'O especificador não existe.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

async function exigirLinha(cliente: PoolClient, id: string): Promise<LinhaDeParceiro> {
  const linha = await porId(cliente, id)
  if (linha === null) throw naoEncontrado('Parceiro não encontrado.')
  return linha
}

/**
 * As colunas do cadastro e o valor de cada uma, numa lista SÓ.
 *
 * Antes eram duas listas paralelas — os nomes das colunas escritos no `INSERT`,
 * os valores num array, e os `$1..$N` contados à mão em dois SQLs. Funcionava com
 * doze campos; com QUARENTA E NOVE não funciona mais: acrescentar uma coluna
 * pedia editar quatro lugares na ordem certa, e trocar duas de posição grava o
 * CEP da cobrança na rua do comercial sem erro nenhum do banco.
 *
 * Aqui coluna e valor nascem na MESMA linha, e os marcadores saem do índice. Uma
 * troca de posição passa a ser inofensiva, e um campo esquecido some das duas
 * pontas ao mesmo tempo — some do SQL e some do array, em vez de deslocar tudo.
 *
 * O nome da coluna é interpolado no SQL, e isso é seguro por construção: os
 * nomes são literais deste arquivo, nunca entrada. Os VALORES continuam ligados
 * por marcador, que é o que importa. É a mesma divisão que `src/core/listagem/`
 * já faz com a whitelist de `sortBy`.
 */
function colunasDoCadastro(
  corpo: CorpoDeEscrita,
  documento: string | null,
): Array<[string, unknown]> {
  const conta = corpo.payoutBankInfo ?? null
  return [
    ['document', documento],
    ['legal_name', corpo.legalName?.trim()],
    ['trade_name', vazioVira(corpo.tradeName)],
    ['email', vazioVira(corpo.email)],
    ['is_customer', corpo.isCustomer ?? false],
    ['is_supplier', corpo.isSupplier ?? false],
    ['is_professional', corpo.isProfessional ?? false],
    ['registration', vazioVira(corpo.registration)],
    ['payout_bank_number', vazioVira(conta?.bankNumber)],
    ['payout_bank_name', vazioVira(conta?.bankName)],
    ['payout_branch_number', vazioVira(conta?.branchNumber)],
    ['payout_account_number', vazioVira(conta?.accountNumber)],
    ['mobile_phone', vazioVira(corpo.mobilePhone)],
    ['business_phone', vazioVira(corpo.businessPhone)],
    ['home_phone', vazioVira(corpo.homePhone)],
    ['fax', vazioVira(corpo.fax)],
    // `address: null` e `address` ausente dão o mesmo resultado, e é o certo: o
    // `PUT` substitui o registro inteiro, então quem não manda endereço fica sem
    // endereço. Fazer merge aqui tornaria "apagar o endereço" impossível.
    ...colunasDeEndereco('address', corpo.address ?? null),
    ['state_registration', vazioVira(corpo.stateRegistration)],
    ['rural_producer_registration', vazioVira(corpo.ruralProducerRegistration)],
    // Os dois uuid vão com `?? null`, como `parentId`, e NÃO por `vazioVira`:
    // `''` num `uuid` seria `22P02` no driver, mas ele nunca chega aqui — o
    // `format: uuid` do contrato é aplicado de verdade e devolve 400 antes do
    // handler. Medido, não suposto (bloco 9).
    ['category_id', corpo.categoryId ?? null],
    ['specifier_id', corpo.specifierId ?? null],
    ['notes', vazioVira(corpo.notes)],
    ['facebook', vazioVira(corpo.facebook)],
    ['instagram', vazioVira(corpo.instagram)],
    // Bloco 2. Os dois endereços seguem a MESMA regra do principal — objeto
    // inteiro, ausente igual a `null` —, porque o contrato reusa `PartnerAddress`
    // nos três e diz isso na descrição de cada um.
    ...colunasDeEndereco('billing_address', corpo.billingAddress ?? null),
    ...colunasDeEndereco('business_address', corpo.businessAddress ?? null),
    ['business_name', vazioVira(corpo.businessName)],
    ['business_role', vazioVira(corpo.businessRole)],
    ['business_document', vazioVira(corpo.businessDocument)],
    // `founded_on` é `date`. `''` não chega: `format: date` do contrato recusa
    // antes do handler, como o `format: uuid` — está medido no bloco 10. O que
    // chega é data ISO ou `null`, e `null` é o campo em branco.
    ['founded_on', corpo.foundedOn ?? null],
    // Bloco 3. `person_type` vai por `vazioVira` como os outros textos, e não com
    // `?? null`: `''` é o que um `<select>` vazio manda, e o `enum` do contrato o
    // recusaria com 400 antes daqui — mas o handler não depende disso para nunca
    // gravar string vazia numa coluna que tem `CHECK` de vocabulário.
    ['person_type', vazioVira(corpo.personType)],
    ['identity_document', vazioVira(corpo.identityDocument)],
    ['identity_issuer', vazioVira(corpo.identityIssuer)],
    ['identity_issuer_state', vazioVira(corpo.identityIssuerState)],
    ['gender', vazioVira(corpo.gender)],
    // `birth_date` é `date`, como `founded_on`: `''` não chega porque
    // `format: date` do contrato recusa antes do handler. O que chega é data ISO
    // ou `null`, e `null` é o campo em branco.
    ['birth_date', corpo.birthDate ?? null],
    ['parent_id', corpo.parentId ?? null],
  ]
}

/**
 * As sete colunas de um endereço, com o prefixo que diz QUAL endereço é.
 *
 * Aqui o nome da coluna é montado, e isso é seguro pela mesma razão de cima —
 * `prefixo` é literal deste arquivo. O ganho é que as sete partes existem uma vez
 * só para os três endereços: no dia em que o contrato acrescentar um campo ao
 * `PartnerAddress`, ele entra aqui e vale para cadastro, cobrança e comercial —
 * em vez de entrar em dois dos três e ninguém notar no terceiro.
 */
function colunasDeEndereco(
  prefixo: 'address' | 'billing_address' | 'business_address',
  endereco: Endereco | null,
): Array<[string, unknown]> {
  return [
    [`${prefixo}_zip_code`, vazioVira(endereco?.zipCode)],
    [`${prefixo}_street`, vazioVira(endereco?.street)],
    [`${prefixo}_number`, vazioVira(endereco?.number)],
    [`${prefixo}_complement`, vazioVira(endereco?.complement)],
    [`${prefixo}_district`, vazioVira(endereco?.district)],
    [`${prefixo}_city`, vazioVira(endereco?.city)],
    [`${prefixo}_state`, vazioVira(endereco?.state)],
  ]
}

/**
 * String em branco vira `null`.
 *
 * O formulário manda `''` no campo que o operador limpou, e `''` guardado num
 * `document` UNIQUE faria o segundo cadastro sem documento colidir com o
 * primeiro — um 409 que não descreve nada.
 */
function vazioVira(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

/**
 * As sete partes viram o objeto do contrato — ou `null`.
 *
 * `null` quando as SETE são nulas, não quando falta uma: endereço parcial é caso
 * real e frequente (o legado traz muita linha só com cidade e UF). Devolver
 * `null` porque falta o complemento apagaria da tela o pouco que se sabe.
 *
 * Recebe o objeto pronto em vez de montá-lo a partir de um prefixo, e isso é
 * deliberado: aqui cada parte é nomeada dos DOIS lados na mesma linha
 * (`zipCode: linha.billing_address_zip_code`), então gravar o CEP da cobrança na
 * rua do comercial é visível ao ler. Montar por prefixo economizaria três blocos
 * e devolveria a troca silenciosa que o resto deste arquivo acabou de tirar.
 */
function enderecoOuNulo(partes: Record<string, string | null>): Record<string, unknown> | null {
  return Object.values(partes).some((valor) => valor !== null) ? partes : null
}

function paraDto(linha: LinhaDeParceiro): Record<string, unknown> {
  const temConta =
    linha.payout_bank_number !== null ||
    linha.payout_bank_name !== null ||
    linha.payout_branch_number !== null ||
    linha.payout_account_number !== null
  return {
    id: linha.id,
    code: linha.code,
    legalName: linha.legal_name,
    tradeName: linha.trade_name,
    document: linha.document,
    email: linha.email,
    isCustomer: linha.is_customer,
    isSupplier: linha.is_supplier,
    isProfessional: linha.is_professional,
    paymentTerms: linha.payment_terms,
    // `active` é o do VÍNCULO — a pergunta do operador é "esta empresa trabalha
    // com este fornecedor?", não "este cadastro existe no grupo?".
    active: linha.active,
    registrationActive: linha.registration_active,
    registration: linha.registration,
    // O objeto inteiro em `null` quando não há conta, e não quatro nulos que a
    // tela teria de recombinar para descobrir que não há conta nenhuma.
    payoutBankInfo: temConta
      ? {
          bankNumber: linha.payout_bank_number,
          bankName: linha.payout_bank_name,
          branchNumber: linha.payout_branch_number,
          accountNumber: linha.payout_account_number,
        }
      : null,
    mobilePhone: linha.mobile_phone,
    businessPhone: linha.business_phone,
    homePhone: linha.home_phone,
    fax: linha.fax,
    address: enderecoOuNulo({
      zipCode: linha.address_zip_code,
      street: linha.address_street,
      number: linha.address_number,
      complement: linha.address_complement,
      district: linha.address_district,
      city: linha.address_city,
      state: linha.address_state,
    }),
    // COBRANÇA e COMERCIAL: `null` quando o endereço não foi preenchido, que no
    // de cobrança é o caso COMUM — o contrato diz que `null` ali significa "é o
    // mesmo do cadastro", e repetir o principal obrigaria a tela a manter os dois
    // em sincronia.
    billingAddress: enderecoOuNulo({
      zipCode: linha.billing_address_zip_code,
      street: linha.billing_address_street,
      number: linha.billing_address_number,
      complement: linha.billing_address_complement,
      district: linha.billing_address_district,
      city: linha.billing_address_city,
      state: linha.billing_address_state,
    }),
    businessAddress: enderecoOuNulo({
      zipCode: linha.business_address_zip_code,
      street: linha.business_address_street,
      number: linha.business_address_number,
      complement: linha.business_address_complement,
      district: linha.business_address_district,
      city: linha.business_address_city,
      state: linha.business_address_state,
    }),
    // Os quatro do vínculo de trabalho andam com o endereço comercial, mas são
    // campos soltos no contrato — não entram no objeto, e por isso não colapsam
    // para `null` junto com ele: quem sabe onde a pessoa trabalha sem saber o
    // endereço continua sabendo.
    businessName: linha.business_name,
    businessRole: linha.business_role,
    businessDocument: linha.business_document,
    foundedOn: linha.founded_on,
    // Bloco 3: a pessoa. `birthDate` anda ao lado de `foundedOn` no DTO e NÃO se
    // confunde com ela — uma é o nascimento de quem está cadastrado, a outra a
    // fundação da empresa onde essa pessoa trabalha.
    personType: linha.person_type,
    identityDocument: linha.identity_document,
    identityIssuer: linha.identity_issuer,
    identityIssuerState: linha.identity_issuer_state,
    gender: linha.gender,
    birthDate: linha.birth_date,
    stateRegistration: linha.state_registration,
    ruralProducerRegistration: linha.rural_producer_registration,
    // `categoryId`+`categoryName` e `specifierId`+`specifierName` são pares que
    // nascem e morrem juntos, como `parentId`+`parentName`: o id é para escrever,
    // o nome é o que a tela lê sem uma segunda consulta.
    categoryId: linha.category_id,
    categoryName: linha.category_name,
    specifierId: linha.specifier_id,
    specifierName: linha.specifier_name,
    notes: linha.notes,
    facebook: linha.facebook,
    instagram: linha.instagram,
    parentId: linha.parent_id,
    // `parentId` e `parentName` são `null` juntos, como o contrato descreve.
    parentName: linha.parent_name,
  }
}
