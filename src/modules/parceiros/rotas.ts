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
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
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
} from './consulta.ts'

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

      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO partners (document, legal_name, trade_name, email,
                               is_customer, is_supplier, is_professional, registration,
                               payout_bank_number, payout_bank_name,
                               payout_branch_number, payout_account_number,
                               mobile_phone, business_phone, home_phone, fax,
                               address_zip_code, address_street, address_number,
                               address_complement, address_district, address_city,
                               address_state, state_registration, rural_producer_registration,
                               category_id, specifier_id, notes, facebook, instagram,
                               parent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                 $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)
         RETURNING id`,
        valoresDoCadastro(corpo, documento),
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
      await cliente.query(
        `UPDATE partners
            SET document = $2, legal_name = $3, trade_name = $4, email = $5,
                is_customer = $6, is_supplier = $7, is_professional = $8, registration = $9,
                payout_bank_number = $10, payout_bank_name = $11,
                payout_branch_number = $12, payout_account_number = $13,
                mobile_phone = $14, business_phone = $15, home_phone = $16, fax = $17,
                address_zip_code = $18, address_street = $19, address_number = $20,
                address_complement = $21, address_district = $22, address_city = $23,
                address_state = $24,
                state_registration = $25, rural_producer_registration = $26,
                category_id = $27, specifier_id = $28, notes = $29,
                facebook = $30, instagram = $31,
                parent_id = $32, updated_at = now()
          WHERE id = $1`,
        [id, ...valoresDoCadastro(corpo, documento)],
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

function conferirCampos(corpo: CorpoDeEscrita): void {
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

function valoresDoCadastro(corpo: CorpoDeEscrita, documento: string | null): unknown[] {
  const conta = corpo.payoutBankInfo ?? null
  // `address: null` e `address` ausente dão o mesmo resultado, e é o certo: o
  // `PUT` substitui o registro inteiro, então quem não manda endereço fica sem
  // endereço. Fazer merge aqui tornaria "apagar o endereço" impossível.
  const endereco = corpo.address ?? null
  return [
    documento,
    corpo.legalName?.trim(),
    vazioVira(corpo.tradeName),
    vazioVira(corpo.email),
    corpo.isCustomer ?? false,
    corpo.isSupplier ?? false,
    corpo.isProfessional ?? false,
    vazioVira(corpo.registration),
    vazioVira(conta?.bankNumber),
    vazioVira(conta?.bankName),
    vazioVira(conta?.branchNumber),
    vazioVira(conta?.accountNumber),
    vazioVira(corpo.mobilePhone),
    vazioVira(corpo.businessPhone),
    vazioVira(corpo.homePhone),
    vazioVira(corpo.fax),
    vazioVira(endereco?.zipCode),
    vazioVira(endereco?.street),
    vazioVira(endereco?.number),
    vazioVira(endereco?.complement),
    vazioVira(endereco?.district),
    vazioVira(endereco?.city),
    vazioVira(endereco?.state),
    vazioVira(corpo.stateRegistration),
    vazioVira(corpo.ruralProducerRegistration),
    // Os dois uuid vão com `?? null`, como `parentId`, e NÃO por `vazioVira`:
    // `''` num `uuid` seria `22P02` no driver, mas ele nunca chega aqui — o
    // `format: uuid` do contrato é aplicado de verdade e devolve 400 antes do
    // handler. Medido, não suposto (bloco 9). `vazioVira` aqui seria defesa
    // contra um caso impossível, escondendo que a fronteira é outra: o combo
    // que o operador limpou manda `null`, e `null` passa.
    corpo.categoryId ?? null,
    corpo.specifierId ?? null,
    vazioVira(corpo.notes),
    vazioVira(corpo.facebook),
    vazioVira(corpo.instagram),
    corpo.parentId ?? null,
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
 * As sete colunas de endereço viram o objeto do contrato — ou `null`.
 *
 * `null` quando as SETE são nulas, não quando falta uma: endereço parcial é caso
 * real e frequente (o legado traz muita linha só com cidade e UF). Devolver
 * `null` porque falta o complemento apagaria da tela o pouco que se sabe.
 */
function enderecoDoDto(linha: LinhaDeParceiro): Record<string, unknown> | null {
  const campos = {
    zipCode: linha.address_zip_code,
    street: linha.address_street,
    number: linha.address_number,
    complement: linha.address_complement,
    district: linha.address_district,
    city: linha.address_city,
    state: linha.address_state,
  }
  return Object.values(campos).some((valor) => valor !== null) ? campos : null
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
    address: enderecoDoDto(linha),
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
